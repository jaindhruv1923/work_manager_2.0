"""Validation, AST block extraction, and local test verification utilities."""

from __future__ import annotations

import ast
import json
import math
import os
from pathlib import Path
import py_compile
import re
import subprocess
import sys
import tempfile


SUPPORTED_EXTENSIONS = {
    ".py",
    ".js",
    ".ts",
    ".tsx",
    ".jsx",
    ".java",
    ".cpp",
    ".go",
    ".sql",
    ".ipynb",
}

IGNORED_DIRS = {
    ".github",
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    "out",
    "venv",
    ".venv",
    "env",
    "__pycache__",
    "coverage",
    ".pytest_cache",
    "vendor",
}

PLACEHOLDER_LINE_RE = re.compile(
    r"^\s*(?://|#|\*|--)\s*\.\.\.\s*(?:rest|existing|remaining|unchanged|omitted|more)\b",
    re.IGNORECASE,
)

DESTRUCTIVE_SQL_RE = re.compile(
    r"\b(?:DROP\s+DATABASE|DROP\s+SCHEMA|TRUNCATE\s+TABLE)\b",
    re.IGNORECASE,
)

JS_BLOCK_START_RE = re.compile(
    r"^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\("
    r"|^(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>\s*\{",
)


def should_ignore_path(path: str) -> bool:
    """Return True if a repository path should be excluded from maintenance."""
    posix_path = path.replace("\\", "/")
    parts = [part for part in posix_path.split("/") if part]
    if any(part in IGNORED_DIRS for part in parts[:-1]):
        return True
    if parts and parts[0] in IGNORED_DIRS:
        return True

    filename = parts[-1].lower() if parts else ""
    if filename.endswith((".min.js", ".min.css", ".bundle.js", ".d.ts")):
        return True

    suffix = Path(filename).suffix.lower()
    return suffix not in SUPPORTED_EXTENSIONS


def is_test_file(path: str) -> bool:
    """Return True if the path already represents a test file."""
    posix_path = path.replace("\\", "/").lower()
    parts = posix_path.split("/")
    filename = parts[-1] if parts else ""
    return (
        "tests" in parts[:-1]
        or "test" in parts[:-1]
        or filename.startswith("test_")
        or ".test." in filename
        or ".spec." in filename
        or filename.endswith("_test.py")
    )


def resolve_test_target(
    source_path: str,
    existing_paths: set[str],
) -> tuple[str, bool]:
    """Return (target_test_path, is_new_file) supporting both creation and expansion."""
    src = Path(source_path)
    stem = re.sub(r"[^a-zA-Z0-9_]", "_", src.stem).strip("_") or "module"
    suffix = src.suffix.lower()

    if suffix == ".py":
        candidates = [
            f"tests/test_{stem}.py",
            f"test/test_{stem}.py",
            str((src.parent / f"test_{stem}.py").as_posix()),
        ]
        default_new = f"tests/test_{stem}.py"
    elif suffix in {".ts", ".tsx"}:
        candidates = [f"tests/{stem}.test.ts", f"test/{stem}.test.ts"]
        default_new = f"tests/{stem}.test.ts"
    elif suffix in {".js", ".jsx"}:
        candidates = [f"tests/{stem}.test.js", f"test/{stem}.test.js"]
        default_new = f"tests/{stem}.test.js"
    else:
        candidates = [f"tests/test_{stem}{suffix}"]
        default_new = f"tests/test_{stem}{suffix}"

    for existing_candidate in candidates:
        if existing_candidate in existing_paths:
            return existing_candidate, False

    return default_new, True


def _extract_python_top_level_symbols(source: str) -> set[str]:
    """Return top-level function and class names parsed from Python source."""
    tree = ast.parse(source)
    return {
        node.name
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
    }


def extract_python_test_methods(source: str) -> set[str]:
    """Return all test_* function/method names inside Python test source."""
    tree = ast.parse(source)
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name.startswith("test_"):
                names.add(node.name)
    return names


def strip_notebook_magics(cell_code: str) -> str:
    """Replace leading IPython %/! magic lines with comments for AST validation."""
    cleaned_lines = []
    for line in cell_code.splitlines():
        stripped = line.lstrip()
        if stripped.startswith(("%", "!")):
            cleaned_lines.append(f"# magic: {stripped}")
        else:
            cleaned_lines.append(line)
    return "\n".join(cleaned_lines)


def _check_balanced_parens(text: str) -> bool:
    """Check balanced parentheses outside single/double quoted strings."""
    depth = 0
    in_single = False
    in_double = False
    escaped = False
    for ch in text:
        if escaped:
            escaped = False
            continue
        if ch == "\\":
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif not in_single and not in_double:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth < 0:
                    return False
    return depth == 0


def validate_generated_code(
    original_code: str,
    generated_code: str,
    target_path: str,
    is_new_file: bool = False,
    is_test_expansion: bool = False,
) -> tuple[bool, str]:
    """Validate AI-generated code or notebook/SQL output before committing."""
    if not generated_code or not generated_code.strip():
        return False, "Generated output is empty."

    if "```" in generated_code:
        return False, "Generated output contains markdown code fences."

    for line in generated_code.splitlines():
        if PLACEHOLDER_LINE_RE.match(line):
            return False, f"Detected truncation placeholder line: {line.strip()}"

    orig_lines = original_code.splitlines()
    gen_lines = generated_code.splitlines()

    if is_new_file:
        non_empty = [ln for ln in gen_lines if ln.strip()]
        if len(non_empty) < 12:
            return (
                False,
                f"Generated test file too short ({len(non_empty)} non-empty lines).",
            )
    elif is_test_expansion:
        if len(gen_lines) <= len(orig_lines):
            return False, "Test expansion did not add lines to existing test suite."
    else:
        min_lines = math.ceil(len(orig_lines) * 0.70)
        if len(gen_lines) < min_lines:
            return (
                False,
                f"Line count {len(gen_lines)} below 70% threshold ({min_lines}).",
            )
        if generated_code.strip() == original_code.strip():
            return False, "Generated code is identical to the original file."

    suffix = Path(target_path).suffix.lower()
    if suffix == ".py":
        try:
            ast.parse(generated_code)
        except SyntaxError as exc:
            return False, f"ast.parse() failed: {exc}"

        if not is_new_file and not is_test_expansion:
            try:
                orig_symbols = _extract_python_top_level_symbols(original_code)
                gen_symbols = _extract_python_top_level_symbols(generated_code)
                missing_symbols = orig_symbols - gen_symbols
                if missing_symbols:
                    return (
                        False,
                        f"Missing original top-level Python symbols: {sorted(missing_symbols)}",
                    )
            except SyntaxError:
                pass

        if is_test_expansion:
            try:
                orig_tests = extract_python_test_methods(original_code)
                gen_tests = extract_python_test_methods(generated_code)
                if not orig_tests.issubset(gen_tests):
                    return False, "Test expansion deleted existing test methods."
                if len(gen_tests) <= len(orig_tests):
                    return False, "Test expansion did not add any new test_* methods."
            except SyntaxError as exc:
                return False, f"Test expansion AST error: {exc}"

        tmp_file = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                suffix=".py",
                encoding="utf-8",
                delete=False,
            ) as handle:
                handle.write(generated_code)
                tmp_file = handle.name
            py_compile.compile(tmp_file, doraise=True)
        except py_compile.PyCompileError as exc:
            return False, f"py_compile failed: {exc}"
        finally:
            if tmp_file and os.path.exists(tmp_file):
                os.remove(tmp_file)

    elif suffix == ".json":
        try:
            json.loads(generated_code)
        except json.JSONDecodeError as exc:
            return False, f"json.loads() failed: {exc}"

    elif suffix == ".ipynb":
        try:
            nb_data = json.loads(generated_code)
        except json.JSONDecodeError as exc:
            return False, f"Notebook JSON invalid: {exc}"
        if not isinstance(nb_data, dict) or not isinstance(nb_data.get("cells"), list):
            return False, "Notebook missing valid cells array."
        for idx, cell in enumerate(nb_data["cells"]):
            if cell.get("cell_type") == "code":
                src = "".join(cell.get("source", []))
                if src.strip():
                    try:
                        ast.parse(strip_notebook_magics(src))
                    except SyntaxError as exc:
                        return False, f"Notebook cell {idx} Python syntax error: {exc}"

    elif suffix == ".sql":
        if DESTRUCTIVE_SQL_RE.search(generated_code) and not DESTRUCTIVE_SQL_RE.search(
            original_code
        ):
            return False, "Generated SQL introduced destructive DDL."
        if not _check_balanced_parens(generated_code):
            return False, "Generated SQL has unbalanced parentheses."

    elif suffix == ".js":
        tmp_js = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                suffix=".js",
                encoding="utf-8",
                delete=False,
            ) as handle:
                handle.write(generated_code)
                tmp_js = handle.name
            proc = subprocess.run(
                ["node", "--check", tmp_js],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            if proc.returncode != 0:
                err_line = (proc.stderr or proc.stdout).strip().splitlines()[:3]
                return False, f"node --check failed: {' | '.join(err_line)}"
        except FileNotFoundError:
            pass
        finally:
            if tmp_js and os.path.exists(tmp_js):
                os.remove(tmp_js)

    return True, "ok"


def extract_editable_block(
    source_code: str,
    path: str,
) -> tuple[str, int, int, str] | None:
    """Extract a cohesive function/class block from a large file (>600 lines).

    Returns (block_text, start_line_0idx, end_line_0idx_exclusive, label) or None.
    """
    lines = source_code.splitlines(keepends=True)
    suffix = Path(path).suffix.lower()

    if suffix == ".py":
        try:
            tree = ast.parse(source_code)
        except SyntaxError:
            return None

        candidates: list[tuple[int, int, str]] = []
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                if not getattr(node, "end_lineno", None):
                    continue
                span = node.end_lineno - node.lineno + 1
                if 12 <= span <= 220:
                    start_idx = node.lineno - 1
                    # Include decorator lines above definition if present
                    if getattr(node, "decorator_list", None):
                        dec_lines = [d.lineno - 1 for d in node.decorator_list]
                        start_idx = min([start_idx, *dec_lines])
                    candidates.append((start_idx, node.end_lineno, node.name))

        if not candidates:
            return None
        start_idx, end_idx, label = candidates[len(candidates) // 2]
        return "".join(lines[start_idx:end_idx]), start_idx, end_idx, label

    if suffix in {".ts", ".tsx", ".js", ".jsx"}:
        candidates = []
        idx = 0
        while idx < len(lines):
            stripped = lines[idx].lstrip()
            match = JS_BLOCK_START_RE.match(stripped)
            if match and lines[idx] == stripped:
                label = match.group(1) or match.group(2) or "block"
                brace_depth = 0
                found_open = False
                end_idx = idx
                while end_idx < len(lines) and (end_idx - idx) <= 220:
                    for ch in lines[end_idx]:
                        if ch == "{":
                            brace_depth += 1
                            found_open = True
                        elif ch == "}":
                            brace_depth -= 1
                    end_idx += 1
                    if found_open and brace_depth == 0:
                        break
                span = end_idx - idx
                if found_open and brace_depth == 0 and 12 <= span <= 220:
                    candidates.append((idx, end_idx, label))
                    idx = end_idx
                    continue
            idx += 1

        if not candidates:
            return None
        start_idx, end_idx, label = candidates[len(candidates) // 2]
        return "".join(lines[start_idx:end_idx]), start_idx, end_idx, label

    return None


def splice_edited_block(
    original_code: str,
    start_idx: int,
    end_idx: int,
    updated_block: str,
) -> str:
    """Splice an updated code block back into original_code cleanly."""
    lines = original_code.splitlines(keepends=True)
    block_text = updated_block.rstrip("\r\n") + "\n"
    return "".join(lines[:start_idx]) + block_text + "".join(lines[end_idx:])


def run_local_python_test(repo_dir: Path, test_rel_path: str) -> tuple[str, str]:
    """Run a Python test file via pytest (if installed) or unittest.

    Returns ("passed" | "failed" | "skipped", detail_message).
    """
    env = os.environ.copy()
    env["PYTHONPATH"] = str(repo_dir)

    proc = subprocess.run(
        [sys.executable, "-m", "pytest", test_rel_path, "-q"],
        cwd=str(repo_dir),
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if "No module named pytest" in proc.stderr:
        proc = subprocess.run(
            [sys.executable, "-m", "unittest", test_rel_path],
            cwd=str(repo_dir),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )

    if proc.returncode == 0:
        return "passed", "tests passed"

    combined = f"{proc.stdout}\n{proc.stderr}"
    if "ModuleNotFoundError:" in combined or "ImportError:" in combined:
        return "skipped", "missing repo dependency in runner"

    tail = "\n".join(combined.strip().splitlines()[-8:])
    return "failed", f"tests failed: {tail}"


def count_undefined_names_ruff(code: str, target_path: str) -> int | None:
    """Count F821 undefined-name errors via ruff if installed, else return None."""
    if not target_path.endswith(".py"):
        return None
    tmp_file = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            suffix=".py",
            encoding="utf-8",
            delete=False,
        ) as handle:
            handle.write(code)
            tmp_file = handle.name
        proc = subprocess.run(
            [sys.executable, "-m", "ruff", "check", "--select", "F821", "--quiet", tmp_file],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if proc.returncode == 0:
            return 0
        if "No module named ruff" in proc.stderr:
            return None
        lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
        return len(lines)
    except Exception:
        return None
    finally:
        if tmp_file and os.path.exists(tmp_file):
            os.remove(tmp_file)

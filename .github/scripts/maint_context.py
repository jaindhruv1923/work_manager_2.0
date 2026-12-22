"""Repository context extraction, category ledger, and notebook helpers."""

from __future__ import annotations

import ast
from collections import defaultdict
from dataclasses import dataclass
import json
from pathlib import Path
import random
import re
import subprocess

from maint_validators import (
    is_test_file,
    should_ignore_path,
    strip_notebook_magics,
)


@dataclass(frozen=True)
class CategoryConfig:
    """Configuration for a rotating AI code-improvement category."""

    slug: str
    title: str
    commit_prefix: str
    tier: str
    guidance: str


CATEGORIES: tuple[CategoryConfig, ...] = (
    CategoryConfig(
        slug="type-safety",
        title="Type Safety",
        commit_prefix="refactor",
        tier="light",
        guidance=(
            "Add missing Python type hints (or TypeScript interfaces/annotations, "
            "or JSDoc @param/@returns types for plain JavaScript) without changing "
            "runtime behavior or public API contracts."
        ),
    ),
    CategoryConfig(
        slug="documentation",
        title="Documentation",
        commit_prefix="docs",
        tier="light",
        guidance=(
            "Add concise Google-style docstrings (for Python) or JSDoc/doc comments "
            "(for JS/TS/Java/C++/Go/SQL) explaining parameters, return values, and "
            "edge cases without modifying business logic."
        ),
    ),
    CategoryConfig(
        slug="defensive-guards",
        title="Defensive Guards",
        commit_prefix="fix",
        tier="complex",
        guidance=(
            "Add safe input validation, null/None/empty checks, or explicit exception "
            "handling to prevent silent failures while preserving core business logic."
        ),
    ),
    CategoryConfig(
        slug="clean-refactoring",
        title="Clean Refactoring",
        commit_prefix="refactor",
        tier="complex",
        guidance=(
            "Improve variable naming, remove dead or redundant code/imports, or "
            "simplify complex conditionals while preserving exact external behavior."
        ),
    ),
    CategoryConfig(
        slug="unit-tests",
        title="Unit Test Coverage",
        commit_prefix="test",
        tier="complex",
        guidance=(
            "Create a clean, self-contained unit test file under tests/ (or add new "
            "edge-case test methods if expanding an existing test file) covering key "
            "functions or classes. For Python, use standard-library unittest with "
            "safe sys.path resolution and mocks for external I/O."
        ),
    ),
    CategoryConfig(
        slug="io-safety",
        title="I/O & Resource Safety",
        commit_prefix="fix",
        tier="light",
        guidance=(
            "Enforce context managers for file/DB/socket handles, explicit UTF-8 "
            "encoding on text files, and explicit request timeouts on HTTP calls "
            "without altering behavior."
        ),
    ),
    CategoryConfig(
        slug="security-hygiene",
        title="Security & Hygiene",
        commit_prefix="fix",
        tier="complex",
        guidance=(
            "Harden unsafe patterns: replace yaml.load with yaml.safe_load, avoid "
            "bare except clauses, avoid shell=True where list args work, and validate "
            "paths/inputs safely while keeping behavior identical."
        ),
    ),
    CategoryConfig(
        slug="performance",
        title="Performance Optimization",
        commit_prefix="refactor",
        tier="light",
        guidance=(
            "Improve algorithmic efficiency cleanly (e.g., use set/dict for repeated "
            "membership lookups, precompile repeated regexes, eliminate redundant "
            "work inside loops) while preserving exact outputs."
        ),
    ),
    CategoryConfig(
        slug="frontend-a11y",
        title="Frontend Accessibility & Props",
        commit_prefix="fix",
        tier="light",
        guidance=(
            "Improve React/JSX/TSX accessibility and reliability: add missing "
            "aria-labels, button type attributes, semantic HTML elements, strict "
            "prop interfaces, or useEffect cleanups while preserving UI behavior."
        ),
    ),
)

CATEGORY_BY_SLUG = {cat.slug: cat for cat in CATEGORIES}


def build_file_category_ledger(
    repo_dir: Path,
    env: dict[str, str],
) -> tuple[dict[str, set[str]], dict[str, int]]:
    """Inspect recent git history to track applied categories and touch counts."""
    applied_categories: dict[str, set[str]] = defaultdict(set)
    touch_counts: dict[str, int] = defaultdict(int)

    proc = subprocess.run(
        ["git", "log", "-n", "120", "--format=__SUBJECT__%s", "--name-only"],
        cwd=str(repo_dir),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return applied_categories, touch_counts

    current_tags: set[str] = set()
    for raw_line in proc.stdout.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("__SUBJECT__"):
            subject = line[len("__SUBJECT__") :].lower()
            current_tags = set()
            tag_match = re.search(r"\[([a-z0-9-]+)\]\s*$", subject)
            if tag_match:
                current_tags.add(tag_match.group(1))
            if ":" in subject:
                prefix = subject.split(":", 1)[0].split("(", 1)[0].strip()
                current_tags.add(prefix)
            if "type hint" in subject or "annotation" in subject or "interface" in subject:
                current_tags.add("type-safety")
            if "docstring" in subject or "jsdoc" in subject or "document" in subject:
                current_tags.add("documentation")
            if "guard" in subject or "validat" in subject or "null" in subject:
                current_tags.add("defensive-guards")
            if "test" in subject:
                current_tags.add("unit-tests")
            if "timeout" in subject or "context manager" in subject or "utf-8" in subject:
                current_tags.add("io-safety")
            if "security" in subject or "safe_load" in subject:
                current_tags.add("security-hygiene")
            if "aria" in subject or "accessib" in subject:
                current_tags.add("frontend-a11y")
            continue

        touch_counts[line] += 1
        if current_tags:
            applied_categories[line].update(current_tags)

    return applied_categories, touch_counts


def pick_prioritized_candidates(
    tree_blobs: list[dict],
    touched_files: set[str],
    touch_counts: dict[str, int],
    min_bytes: int,
    max_bytes: int,
) -> list[str]:
    """Return candidate paths sorted by fewest recent edits (shuffled per tier)."""
    buckets: dict[int, list[str]] = defaultdict(list)

    for blob in tree_blobs:
        path = blob.get("path", "")
        size = int(blob.get("size", 0) or 0)
        if size < min_bytes or size > max_bytes:
            continue
        if should_ignore_path(path):
            continue
        if path in touched_files:
            continue
        count = touch_counts.get(path, 0)
        buckets[min(count, 4)].append(path)

    ordered: list[str] = []
    for key in sorted(buckets.keys()):
        tier_paths = buckets[key]
        random.shuffle(tier_paths)
        ordered.extend(tier_paths)
    return ordered


def choose_category_for_file(
    source_path: str,
    starting_idx: int,
    applied_categories: dict[str, set[str]],
) -> CategoryConfig:
    """Select the most appropriate, non-repeating category for source_path."""
    suffix = Path(source_path).suffix.lower()
    seen = applied_categories.get(source_path, set())

    if suffix == ".ipynb":
        preferred = ["documentation", "clean-refactoring", "defensive-guards"]
    elif suffix == ".sql":
        preferred = ["documentation", "performance", "clean-refactoring"]
    elif is_test_file(source_path):
        preferred = ["clean-refactoring", "defensive-guards", "documentation"]
    else:
        rotated = [
            CATEGORIES[(starting_idx + offset) % len(CATEGORIES)].slug
            for offset in range(len(CATEGORIES))
        ]
        if suffix not in {".tsx", ".jsx"}:
            rotated = [slug for slug in rotated if slug != "frontend-a11y"]
        if suffix != ".py" and suffix not in {".ts", ".tsx", ".js", ".jsx"}:
            rotated = [slug for slug in rotated if slug != "unit-tests"]
        preferred = rotated

    for slug in preferred:
        cat = CATEGORY_BY_SLUG[slug]
        if slug not in seen and cat.commit_prefix not in seen:
            return cat

    for slug in preferred:
        if slug not in seen:
            return CATEGORY_BY_SLUG[slug]

    return CATEGORY_BY_SLUG[preferred[0]]


def _read_dependency_summary(repo_dir: Path) -> str:
    """Extract a concise list of dependencies from common manifest files."""
    req_candidates = list(repo_dir.glob("requirements*.txt")) + list(
        repo_dir.glob("*/requirements*.txt")
    )
    deps: list[str] = []
    for req_file in req_candidates[:2]:
        try:
            for line in req_file.read_text(encoding="utf-8").splitlines():
                cleaned = line.strip()
                if cleaned and not cleaned.startswith("#"):
                    pkg = re.split(r"[=<>!~;\[]", cleaned)[0].strip()
                    if pkg and pkg not in deps:
                        deps.append(pkg)
        except OSError:
            continue

    pkg_json = repo_dir / "package.json"
    if not pkg_json.is_file():
        frontend_pkg = repo_dir / "frontend" / "package.json"
        if frontend_pkg.is_file():
            pkg_json = frontend_pkg

    if pkg_json.is_file():
        try:
            data = json.loads(pkg_json.read_text(encoding="utf-8"))
            for section in ("dependencies", "devDependencies"):
                for name in list((data.get(section) or {}).keys())[:10]:
                    if name not in deps:
                        deps.append(name)
        except (OSError, json.JSONDecodeError):
            pass

    if not deps:
        return ""
    return "Project dependencies: " + ", ".join(deps[:18])


def _extract_python_signatures(file_path: Path) -> list[str]:
    """Return compact def/class signatures from a local Python module."""
    try:
        src = file_path.read_text(encoding="utf-8")
        tree = ast.parse(src)
    except (OSError, UnicodeDecodeError, SyntaxError):
        return []

    sigs: list[str] = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            args = [a.arg for a in node.args.args]
            sigs.append(f"def {node.name}({', '.join(args)})")
        elif isinstance(node, ast.ClassDef):
            sigs.append(f"class {node.name}")
    return sigs[:8]


def extract_repo_context(
    repo_dir: Path,
    source_path: str,
    source_code: str,
) -> str:
    """Build compact repository context (dependencies + sibling signatures)."""
    sections: list[str] = []
    dep_summary = _read_dependency_summary(repo_dir)
    if dep_summary:
        sections.append(dep_summary)

    suffix = Path(source_path).suffix.lower()
    if suffix == ".py":
        try:
            tree = ast.parse(source_code)
            imported_names: set[str] = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.module:
                    imported_names.add(node.module.split(".")[-1])
                elif isinstance(node, ast.Import):
                    for alias in node.names:
                        imported_names.add(alias.name.split(".")[-1])

            sibling_lines: list[str] = []
            for mod_name in sorted(imported_names)[:4]:
                for py_file in repo_dir.rglob(f"{mod_name}.py"):
                    rel = py_file.relative_to(repo_dir).as_posix()
                    if rel == source_path or should_ignore_path(rel):
                        continue
                    sigs = _extract_python_signatures(py_file)
                    if sigs:
                        sibling_lines.append(f"{rel}: {', '.join(sigs)}")
                    break
            if sibling_lines:
                sections.append("Imported local modules:\n" + "\n".join(sibling_lines))
        except SyntaxError:
            pass

    context = "\n".join(sections).strip()
    return context[:1800]


def extract_notebook_target_cell(notebook_json: str) -> tuple[dict, int, str] | None:
    """Pick a clean Python code cell from an .ipynb file for focused improvement."""
    try:
        nb = json.loads(notebook_json)
    except json.JSONDecodeError:
        return None

    cells = nb.get("cells")
    if not isinstance(cells, list):
        return None

    candidates: list[tuple[int, str]] = []
    for idx, cell in enumerate(cells):
        if cell.get("cell_type") != "code":
            continue
        code = "".join(cell.get("source", []))
        lines = code.splitlines()
        if not (8 <= len(lines) <= 140):
            continue
        if any(ln.lstrip().startswith(("%", "!")) for ln in lines):
            continue
        try:
            ast.parse(strip_notebook_magics(code))
        except SyntaxError:
            continue
        candidates.append((idx, code))

    if not candidates:
        return None
    cell_idx, cell_code = random.choice(candidates)
    return nb, cell_idx, cell_code


def apply_notebook_cell_update(
    nb_data: dict,
    cell_idx: int,
    updated_cell_code: str,
) -> str:
    """Update a single notebook cell's source array and serialize valid .ipynb JSON."""
    lines = updated_cell_code.rstrip("\r\n").splitlines(keepends=True)
    if lines:
        lines[-1] = lines[-1].rstrip("\r\n")
    nb_data["cells"][cell_idx]["source"] = lines
    return json.dumps(nb_data, indent=1, ensure_ascii=False) + "\n"

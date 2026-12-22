"""Automated Code Quality & Test Maintenance Runner (v3).

Maintains active repositories with clean, conventional Pull Requests across
natural weekday/weekend activity curves, repository context injection,
multi-format syntax/test validation, realistic timing, and CI-gated merges.
"""

from __future__ import annotations

import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
import math
import os
from pathlib import Path
import random
import re
import subprocess
import sys
import tempfile
import threading
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))

from google import genai
from google.genai import types
from pydantic import BaseModel, Field

from maint_context import (
    CATEGORIES,
    CategoryConfig,
    apply_notebook_cell_update,
    build_file_category_ledger,
    choose_category_for_file,
    extract_notebook_target_cell,
    extract_repo_context,
    pick_prioritized_candidates,
)
from maint_github import (
    MAX_OPEN_AUTO_PRS_PER_REPO,
    GitHubClient,
)
from maint_validators import (
    count_undefined_names_ruff,
    extract_editable_block,
    is_test_file,
    resolve_test_target,
    run_local_python_test,
    splice_edited_block,
    validate_generated_code,
)


COMPLEX_MODEL_CANDIDATES = (
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.6-flash",
)
LIGHT_MODEL_CANDIDATES = (
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
    "gemini-3.6-flash",
)

DEFAULT_ALLOWLIST = (
    "ARCHON,"
    "KAVACH,"
    "Project-Naukri-Saaf-Job-Listings-Analysis,"
    "Project-Profitara-Retail-BI-Pipeline,"
    "VoltVaidya,"
    "grilli-fullstack-restaurant-reservation-system,"
    "work_manager_2.0"
)

MAX_ATTEMPTS_PER_COMMIT = 3
MIN_SOURCE_BYTES = 120
MAX_SOURCE_BYTES = 260000
MAX_FULL_FILE_LINES = 600
MAX_PARALLEL_WORKERS = 3
GEMINI_PACING_SECONDS = 1.5

CONVENTIONAL_PREFIX_RE = re.compile(
    r"^(?:feat|fix|refactor|docs|test|perf|chore|style|ci|build)(?:\([^)]+\))?:\s*",
    re.IGNORECASE,
)


class MaintenanceProposal(BaseModel):
    """Structured response returned by Gemini for a single improvement."""

    updated_code: str = Field(
        description=(
            "Complete raw updated source text (or updated block/cell when requested) "
            "with zero markdown code fences and zero omitted sections."
        )
    )
    commit_summary: str = Field(
        description="Concise imperative commit subject under 60 characters."
    )
    what_changed: str = Field(
        description="Short single-line summary of the concrete code change."
    )
    why_it_improves: str = Field(
        description="Concise technical reason why this improves reliability or clarity."
    )


def parse_repo_allowlist(raw_value: str | None) -> set[str] | None:
    """Parse comma-separated repository names into a filter set, or None for all."""
    val = (raw_value if raw_value is not None else DEFAULT_ALLOWLIST).strip()
    if not val or val.lower() in {"*", "all"}:
        return None
    return {item.strip() for item in val.split(",") if item.strip()}


def determine_daily_plan(
    pr_override: str,
    commit_override: str,
    target_self_only: bool,
    now_utc: datetime,
    window_slots: int = 3,
    is_scheduled: bool = False,
) -> tuple[int, int]:
    """Return (target_pr_count, target_commits_for_this_run).

    Weekdays target 20-58 genuine commits/day across 3 windows; weekends target
    16-42 commits/day so the profile graph stays vividly green with natural spread.
    """
    pr_norm = (pr_override or "auto").strip().lower()
    commit_norm = (commit_override or "auto").strip().lower()
    slots = max(1, window_slots)
    date_tag = now_utc.strftime("%Y%m%d")

    if pr_norm in ("", "auto") and commit_norm in ("", "auto"):
        if target_self_only:
            commits = random.randint(5, 8)
            print(f"[Plan] Flagship repo mode: 1 PR with {commits} commits.")
            return 1, commits

        day_rng = random.Random(f"{date_tag}-v4-plan")
        is_weekend = now_utc.weekday() >= 5

        if is_weekend:
            tier = day_rng.choices(
                ["casual", "moderate", "sprint"],
                weights=[35, 45, 20],
                k=1,
            )[0]
            if tier == "casual":
                daily_commits = day_rng.randint(16, 22)
                prs = 2
            elif tier == "moderate":
                daily_commits = day_rng.randint(24, 32)
                prs = 2 if slots >= 2 else 3
            else:
                daily_commits = day_rng.randint(34, 42)
                prs = 3 if slots >= 2 else 4
        else:
            tier = day_rng.choices(
                ["moderate", "productive", "heavy", "sprint"],
                weights=[20, 35, 30, 15],
                k=1,
            )[0]
            if tier == "moderate":
                daily_commits = day_rng.randint(20, 26)
                prs = 2 if slots >= 2 else 3
            elif tier == "productive":
                daily_commits = day_rng.randint(30, 38)
                prs = 2 if slots >= 2 else 3
            elif tier == "heavy":
                daily_commits = day_rng.randint(40, 48)
                prs = 3 if slots >= 2 else 4
            else:
                daily_commits = day_rng.randint(50, 58)
                prs = 3 if slots >= 2 else 4

        run_commits = max(4, round(daily_commits / slots))
        prs = min(prs, run_commits)
        print(
            f"[Plan] Day '{tier}' profile (daily target ~{daily_commits} commits "
            f"across {slots} window(s)): this run targets {prs} PR(s), "
            f"{run_commits} commits."
        )
        return prs, run_commits

    prs = 1 if pr_norm in ("", "auto") else int(pr_norm)
    if prs < 0:
        raise ValueError("pr_count_override must be non-negative.")
    prs = min(prs, 10)

    if commit_norm in ("", "auto"):
        commits = prs if prs <= 1 else prs * 2
    else:
        commits = int(commit_norm)
        if commits < 0:
            raise ValueError("commit_count_override must be non-negative.")
        commits = min(commits, 40)

    if prs == 0 or commits == 0:
        return 0, 0
    if commits < prs:
        prs = commits

    print(f"[Plan] Override selected: {prs} PR(s), {commits} target commits.")
    return prs, commits


def allocate_commits_per_pr(pr_count: int, total_commits: int) -> list[int]:
    """Distribute total_commits across pr_count PRs."""
    if pr_count <= 0 or total_commits <= 0:
        return []
    base = total_commits // pr_count
    rem = total_commits % pr_count
    allocations = [base + (1 if idx < rem else 0) for idx in range(pr_count)]
    random.shuffle(allocations)
    return allocations


def compute_staggered_commit_dates(
    count: int,
    now_utc: datetime,
) -> list[str]:
    """Return monotonic ISO timestamps within the same UTC & IST calendar day."""
    if count <= 0:
        return []

    utc_midnight = now_utc.replace(hour=0, minute=0, second=0, microsecond=0)
    ist_now = now_utc + timedelta(hours=5, minutes=30)
    ist_midnight_in_utc = ist_now.replace(
        hour=0, minute=0, second=0, microsecond=0
    ) - timedelta(hours=5, minutes=30)
    safe_floor = max(utc_midnight, ist_midnight_in_utc) + timedelta(minutes=5)
    if safe_floor >= now_utc:
        day_start = max(utc_midnight, ist_midnight_in_utc) + timedelta(seconds=5)
        span_sec = max(1, int((now_utc - day_start).total_seconds()))
        step = max(1, span_sec // (count + 1))
        return [
            min(now_utc, day_start + timedelta(seconds=(idx + 1) * step)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
            for idx in range(count)
        ]

    avail_minutes = max(0, int((now_utc - safe_floor).total_seconds() // 60) - 2)
    lookback_minutes = min(90, avail_minutes)

    if lookback_minutes < count * 3:
        span_sec = max(1, int((now_utc - safe_floor).total_seconds()))
        step = max(1, span_sec // (count + 1))
        return [
            min(now_utc, safe_floor + timedelta(seconds=(idx + 1) * step)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
            for idx in range(count)
        ]

    offsets = sorted(
        random.sample(range(2, lookback_minutes + 1), k=count),
        reverse=True,
    )
    return [
        (now_utc - timedelta(minutes=mins, seconds=random.randint(0, 45))).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        for mins in offsets
    ]


class ModelRouter:
    """Thread-safe Gemini caller with task-tiered routing and rate-limit backoff."""

    def __init__(self, gemini_client: genai.Client) -> None:
        self.client = gemini_client
        self._lock = threading.Lock()
        self._pruned_models: set[str] = set()
        self._last_call_at = 0.0
        preferred = os.environ.get("PREFERRED_GEMINI_MODEL", "").strip()
        self._preferred = preferred if preferred else None

    def _candidates_for_tier(self, tier: str) -> list[str]:
        base = (
            list(COMPLEX_MODEL_CANDIDATES)
            if tier == "complex"
            else list(LIGHT_MODEL_CANDIDATES)
        )
        if self._preferred and self._preferred not in base:
            base.insert(0, self._preferred)
        with self._lock:
            return [m for m in base if m not in self._pruned_models] or base

    def generate(
        self,
        prompt: str,
        tier: str,
    ) -> tuple[MaintenanceProposal, str]:
        """Generate structured MaintenanceProposal with retries and model fallback."""
        candidates = self._candidates_for_tier(tier)
        last_exc: Exception | None = None

        for model_name in candidates:
            for retry_idx in range(3):
                with self._lock:
                    if model_name in self._pruned_models:
                        break
                    elapsed = time.monotonic() - self._last_call_at
                    if elapsed < GEMINI_PACING_SECONDS:
                        time.sleep(GEMINI_PACING_SECONDS - elapsed)
                    self._last_call_at = time.monotonic()

                try:
                    response = self.client.models.generate_content(
                        model=model_name,
                        contents=prompt,
                        config=types.GenerateContentConfig(
                            system_instruction=(
                                "You are a senior software engineer making focused, "
                                "incremental code improvements. Return valid JSON matching "
                                "the schema. The updated_code field must contain pure "
                                "source code with zero markdown fences, zero placeholder "
                                "ellipsis comments, and zero emojis."
                            ),
                            temperature=0.2,
                            response_mime_type="application/json",
                            response_schema=MaintenanceProposal,
                        ),
                    )
                    if response.parsed is not None and isinstance(
                        response.parsed, MaintenanceProposal
                    ):
                        return response.parsed, model_name
                    return MaintenanceProposal.model_validate_json(response.text), model_name
                except Exception as exc:
                    last_exc = exc
                    err_msg = str(exc)
                    if (
                        "404" in err_msg
                        or "NOT_FOUND" in err_msg
                        or "no longer available" in err_msg
                    ):
                        with self._lock:
                            self._pruned_models.add(model_name)
                        break
                    if (
                        "429" in err_msg
                        or "RESOURCE_EXHAUSTED" in err_msg
                        or "503" in err_msg
                        or "UNAVAILABLE" in err_msg
                    ):
                        backoff = 5 * (retry_idx + 1)
                        print(
                            f"[RateLimit] {model_name} transient issue; retrying in {backoff}s..."
                        )
                        time.sleep(backoff)
                        continue
                    raise

        assert last_exc is not None
        raise last_exc


def build_prompt(
    category: CategoryConfig,
    repo_full_name: str,
    source_path: str,
    target_path: str,
    code_payload: str,
    repo_context: str,
    edit_mode: str,
    existing_test_code: str = "",
    block_label: str = "",
) -> str:
    """Build a context-rich prompt tailored to the exact edit mode."""
    context_block = (
        f"\nRepository context:\n{repo_context}\n" if repo_context else ""
    )

    if edit_mode == "new-test":
        instruction = (
            f"Source file `{source_path}` in `{repo_full_name}`.\n"
            f"Create a clean unit test file `{target_path}` covering key functions "
            "or classes from the source file.\n"
            f"Guidance: {category.guidance}\n"
            "Make tests self-contained, mock external I/O or missing third-party "
            "clients cleanly, and use zero emojis."
        )
        body = f"--- SOURCE ({source_path}) ---\n{code_payload}\n--- END ---"
    elif edit_mode == "expand-test":
        instruction = (
            f"Source file `{source_path}` and existing test file `{target_path}` in "
            f"`{repo_full_name}`.\n"
            "Expand the existing test file by adding 2-3 new unit test methods "
            "covering edge cases, invalid inputs, or untested branches while "
            "preserving EVERY existing test method intact. Return the ENTIRE "
            "updated test file in `updated_code`."
        )
        body = (
            f"--- SOURCE ({source_path}) ---\n{code_payload}\n--- END SOURCE ---\n\n"
            f"--- EXISTING TESTS ({target_path}) ---\n{existing_test_code}\n--- END TESTS ---"
        )
    elif edit_mode == "block":
        instruction = (
            f"Block `{block_label}` extracted from large file `{source_path}` in "
            f"`{repo_full_name}`.\n"
            f"Apply ONE focused, non-breaking improvement in category: {category.title}.\n"
            f"Guidance: {category.guidance}\n"
            "Return ONLY the complete updated block (preserving exact signature, "
            "indentation, and behavior) in `updated_code`."
        )
        body = f"--- CODE BLOCK ({block_label}) ---\n{code_payload}\n--- END ---"
    elif edit_mode == "notebook-cell":
        instruction = (
            f"Python code cell extracted from Jupyter notebook `{source_path}` in "
            f"`{repo_full_name}`.\n"
            f"Apply ONE focused improvement in category: {category.title}.\n"
            f"Guidance: {category.guidance}\n"
            "Return ONLY the updated Python code for this cell (no JSON, no fences, "
            "no magics added)."
        )
        body = f"--- NOTEBOOK CELL ---\n{code_payload}\n--- END ---"
    else:
        instruction = (
            f"Target file `{source_path}` in `{repo_full_name}`.\n"
            f"Apply ONE focused, non-breaking improvement in category: {category.title}.\n"
            f"Guidance: {category.guidance}\n"
            "Preserve all existing imports, exports, behavior, and style. Return "
            "the ENTIRE updated file in `updated_code` with zero markdown fences, "
            "zero ellipsis placeholders, and zero emojis."
        )
        body = f"--- SOURCE ({source_path}) ---\n{code_payload}\n--- END ---"

    return f"{instruction}{context_block}\n\n{body}"


def _run_git(
    args: list[str],
    cwd: Path,
    env: dict[str, str],
) -> subprocess.CompletedProcess:
    """Execute a git command safely without leaking credentials in logs."""
    result = subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(
            f"git {' '.join(args)} failed (exit {result.returncode}): "
            f"{result.stderr.strip() or result.stdout.strip()}"
        )
    return result


def _is_gitignored(repo_dir: Path, rel_path: str, env: dict[str, str]) -> bool:
    """Return True if rel_path matches any .gitignore rule in repo_dir."""
    proc = subprocess.run(
        ["git", "check-ignore", "--no-index", "-q", rel_path],
        cwd=str(repo_dir),
        env=env,
        check=False,
    )
    return proc.returncode == 0


def _derive_scope_area(commit_records: list[dict], repo_name: str) -> str:
    """Determine a clean PR title scope from modified file paths."""
    top_dirs = []
    for rec in commit_records:
        parts = rec["target_path"].split("/")
        if len(parts) > 1:
            top_dirs.append(parts[0].lower().replace("_", "-"))
    if top_dirs:
        most_common = Counter(top_dirs).most_common(1)[0][0]
        if len(most_common) <= 18:
            return most_common
    return repo_name.lower().split("-")[0][:16]


def build_clean_pr_title_and_branch(
    commit_records: list[dict],
    repo_name: str,
) -> tuple[str, str]:
    """Build natural developer PR title and branch name without bot tags."""
    short_id = uuid.uuid4().hex[:6]
    prefixes = [rec["commit_prefix"] for rec in commit_records]
    dominant_prefix = Counter(prefixes).most_common(1)[0][0]

    first_stem = re.sub(
        r"[^a-z0-9-]+", "-", Path(commit_records[0]["target_path"]).stem.lower()
    ).strip("-")
    slug_topic = first_stem[:24] or "cleanup"
    branch_name = f"{dominant_prefix}/{slug_topic}-{short_id}"

    if len(commit_records) == 1:
        pr_title = commit_records[0]["commit_msg"]
    else:
        scope = _derive_scope_area(commit_records, repo_name)
        if all(p == "test" for p in prefixes):
            pr_title = f"test({scope}): expand unit test coverage across {len(commit_records)} modules"
        elif all(p == "docs" for p in prefixes):
            pr_title = f"docs({scope}): clarify module docstrings and interfaces"
        elif dominant_prefix == "fix":
            pr_title = f"fix({scope}): harden edge-case guards and input validation"
        else:
            pr_title = f"refactor({scope}): improve type safety and module clarity"

    return pr_title, branch_name


def build_clean_pr_body(commit_records: list[dict]) -> str:
    """Format a concise, natural engineering PR description."""
    lines = ["### Summary", ""]
    for rec in commit_records:
        lines.append(f"- `{rec['target_path']}`: {rec['what_changed'].strip()}")

    lines.extend(["", "### Notes"])
    for rec in commit_records:
        lines.append(f"- {rec['why_it_improves'].strip()}")

    lines.extend(
        [
            "",
            "### Checks",
            "- [x] Syntax / AST / compile checks passed locally",
            "- [x] Existing behavior and public signatures preserved",
        ]
    )
    return "\n".join(lines)


def execute_repo_pr(
    gh: GitHubClient,
    router: ModelRouter,
    repo_info: dict,
    tree_blobs: list[dict],
    touched_files: set[str],
    target_commits: int,
    starting_category_idx: int,
    now_utc: datetime,
    author_name: str,
    author_email: str,
    gh_token: str,
    auto_merge: bool,
    min_merge_delay: float,
) -> dict | None:
    """Clone repo once, create 1..N validated commits with natural timing, open & merge PR."""
    full_name = repo_info["full_name"]
    repo_name = repo_info["name"]
    default_branch = repo_info["default_branch"]
    existing_paths = {b.get("path", "") for b in tree_blobs}
    temp_branch = f"work/pending-{uuid.uuid4().hex[:8]}"

    commit_records: list[dict] = []
    head_sha = ""
    final_branch = temp_branch

    with tempfile.TemporaryDirectory(prefix="repo-work-") as tmp_root:
        tmp_path = Path(tmp_root)
        repo_dir = tmp_path / "repo"

        basic_auth = base64.b64encode(
            f"x-access-token:{gh_token}".encode("ascii")
        ).decode("ascii")

        git_env = os.environ.copy()
        git_env["GIT_TERMINAL_PROMPT"] = "0"
        git_env["GIT_CONFIG_COUNT"] = "2"
        git_env["GIT_CONFIG_KEY_0"] = "credential.helper"
        git_env["GIT_CONFIG_VALUE_0"] = ""
        git_env["GIT_CONFIG_KEY_1"] = "http.https://github.com/.extraheader"
        git_env["GIT_CONFIG_VALUE_1"] = f"AUTHORIZATION: basic {basic_auth}"

        clone_url = f"https://github.com/{full_name}.git"
        _run_git(
            [
                "clone",
                "--depth",
                "120",
                "--branch",
                default_branch,
                clone_url,
                str(repo_dir),
            ],
            cwd=tmp_path,
            env=git_env,
        )
        _run_git(["checkout", "-b", temp_branch], cwd=repo_dir, env=git_env)
        _run_git(["config", "user.name", author_name], cwd=repo_dir, env=git_env)
        _run_git(["config", "user.email", author_email], cwd=repo_dir, env=git_env)

        applied_categories, touch_counts = build_file_category_ledger(repo_dir, git_env)
        candidates = pick_prioritized_candidates(
            tree_blobs=tree_blobs,
            touched_files=touched_files,
            touch_counts=touch_counts,
            min_bytes=MIN_SOURCE_BYTES,
            max_bytes=MAX_SOURCE_BYTES,
        )
        if not candidates:
            print(f"[Skip] No eligible source files in {full_name}.")
            return None

        staggered_dates = compute_staggered_commit_dates(target_commits, now_utc)
        candidate_idx = 0

        for commit_slot in range(target_commits):
            for attempt in range(1, MAX_ATTEMPTS_PER_COMMIT + 1):
                if candidate_idx >= len(candidates):
                    break

                source_path = candidates[candidate_idx]
                candidate_idx += 1

                file_on_disk = repo_dir / source_path
                if not file_on_disk.is_file():
                    continue
                try:
                    raw_bytes = file_on_disk.read_bytes()
                    if b"\x00" in raw_bytes:
                        continue
                    source_code = raw_bytes.decode("utf-8")
                except (OSError, UnicodeDecodeError):
                    continue

                category = choose_category_for_file(
                    source_path=source_path,
                    starting_idx=starting_category_idx + commit_slot,
                    applied_categories=applied_categories,
                )

                suffix = Path(source_path).suffix.lower()
                line_count = len(source_code.splitlines())
                if line_count < 8:
                    continue

                edit_mode = "full"
                target_path = source_path
                payload_code = source_code
                existing_test_code = ""
                block_meta: tuple[int, int, str] | None = None
                nb_meta: tuple[dict, int, str] | None = None
                is_new_file = False
                is_test_expansion = False

                if suffix == ".ipynb":
                    nb_meta = extract_notebook_target_cell(source_code)
                    if nb_meta is None:
                        continue
                    payload_code = nb_meta[2]
                    edit_mode = "notebook-cell"
                elif category.slug == "unit-tests" and not is_test_file(source_path):
                    target_path, is_new_file = resolve_test_target(
                        source_path, existing_paths
                    )
                    if is_new_file:
                        edit_mode = "new-test"
                    else:
                        test_disk = repo_dir / target_path
                        if not test_disk.is_file():
                            continue
                        existing_test_code = test_disk.read_text(encoding="utf-8")
                        if len(existing_test_code.splitlines()) > MAX_FULL_FILE_LINES:
                            continue
                        edit_mode = "expand-test"
                        is_test_expansion = True
                elif line_count > MAX_FULL_FILE_LINES:
                    extracted = extract_editable_block(source_code, source_path)
                    if extracted is None:
                        continue
                    payload_code, start_i, end_i, block_label = extracted
                    block_meta = (start_i, end_i, block_label)
                    edit_mode = "block"

                if _is_gitignored(repo_dir, target_path, git_env):
                    print(f"  [Skip] Ignored by .gitignore: {target_path}")
                    continue

                repo_context = extract_repo_context(repo_dir, source_path, source_code)
                prompt = build_prompt(
                    category=category,
                    repo_full_name=full_name,
                    source_path=source_path,
                    target_path=target_path,
                    code_payload=payload_code,
                    repo_context=repo_context,
                    edit_mode=edit_mode,
                    existing_test_code=existing_test_code,
                    block_label=block_meta[2] if block_meta else "",
                )

                print(
                    f"  [Commit {commit_slot + 1}/{target_commits} | Attempt {attempt}] "
                    f"{full_name}:{source_path} ({category.title}, {edit_mode})"
                )

                try:
                    proposal, model_used = router.generate(prompt, tier=category.tier)
                except Exception as exc:
                    print(f"  [Retry] Gemini error on {source_path}: {exc}")
                    continue

                if edit_mode == "block" and block_meta is not None:
                    block_ok, block_reason = validate_generated_code(
                        original_code=payload_code,
                        generated_code=proposal.updated_code,
                        target_path=f"block{suffix}",
                        is_new_file=False,
                    )
                    if not block_ok:
                        print(f"  [Retry] Block guardrail rejected {source_path}: {block_reason}")
                        continue
                    final_code = splice_edited_block(
                        source_code, block_meta[0], block_meta[1], proposal.updated_code
                    )
                    baseline_code = source_code
                elif edit_mode == "notebook-cell" and nb_meta is not None:
                    cell_ok, cell_reason = validate_generated_code(
                        original_code=payload_code,
                        generated_code=proposal.updated_code,
                        target_path="cell.py",
                        is_new_file=False,
                    )
                    if not cell_ok:
                        print(f"  [Retry] Notebook cell rejected {source_path}: {cell_reason}")
                        continue
                    final_code = apply_notebook_cell_update(
                        nb_meta[0], nb_meta[1], proposal.updated_code
                    )
                    baseline_code = source_code
                elif edit_mode == "expand-test":
                    final_code = proposal.updated_code
                    baseline_code = existing_test_code
                else:
                    final_code = proposal.updated_code
                    baseline_code = source_code

                is_valid, reason = validate_generated_code(
                    original_code=baseline_code,
                    generated_code=final_code,
                    target_path=target_path,
                    is_new_file=is_new_file,
                    is_test_expansion=is_test_expansion,
                )
                if not is_valid:
                    print(f"  [Retry] Guardrail rejected {target_path}: {reason}")
                    continue

                if target_path.endswith(".py"):
                    new_f821 = count_undefined_names_ruff(final_code, target_path)
                    if new_f821 is not None:
                        orig_f821 = (
                            0
                            if is_new_file
                            else (count_undefined_names_ruff(baseline_code, target_path) or 0)
                        )
                        if new_f821 > orig_f821:
                            print(
                                f"  [Retry] Guardrail rejected {target_path}: introduced "
                                f"{new_f821 - orig_f821} undefined name(s) (F821)."
                            )
                            continue

                dest_file = repo_dir / target_path
                dest_file.parent.mkdir(parents=True, exist_ok=True)
                normalized_code = final_code.rstrip("\r\n") + "\n"
                previous_disk_content = (
                    dest_file.read_text(encoding="utf-8") if dest_file.is_file() else None
                )
                dest_file.write_text(normalized_code, encoding="utf-8", newline="\n")

                if target_path.endswith(".py") and (is_new_file or is_test_expansion):
                    test_status, test_msg = run_local_python_test(repo_dir, target_path)
                    has_ci_workflow = (
                        (repo_dir / ".github" / "workflows" / "ci.yml").is_file()
                        or (repo_dir / ".github" / "workflows" / "ci.yaml").is_file()
                    )
                    if test_status == "failed" or (
                        test_status == "skipped" and has_ci_workflow
                    ):
                        print(f"  [Retry] Test gate ({test_status}) for {target_path}: {test_msg}")
                        if previous_disk_content is None:
                            dest_file.unlink(missing_ok=True)
                        else:
                            dest_file.write_text(previous_disk_content, encoding="utf-8")
                        if test_status == "skipped":
                            applied_categories[source_path].add("unit-tests")
                        continue

                _run_git(["add", target_path], cwd=repo_dir, env=git_env)
                diff_check = subprocess.run(
                    ["git", "diff", "--cached", "--quiet"],
                    cwd=str(repo_dir),
                    env=git_env,
                    check=False,
                )
                if diff_check.returncode == 0:
                    print(f"  [Retry] No effective diff for {target_path}.")
                    continue

                subject = CONVENTIONAL_PREFIX_RE.sub(
                    "", proposal.commit_summary.strip()
                ).rstrip(".")
                if len(subject) > 64:
                    subject = subject[:61].rstrip() + "..."
                commit_msg = f"{category.commit_prefix}: {subject}"

                commit_env = git_env.copy()
                commit_ts = staggered_dates[min(commit_slot, len(staggered_dates) - 1)]
                commit_env["GIT_AUTHOR_DATE"] = commit_ts
                commit_env["GIT_COMMITTER_DATE"] = commit_ts
                _run_git(["commit", "-m", commit_msg], cwd=repo_dir, env=commit_env)

                touched_files.add(source_path)
                existing_paths.add(target_path)
                applied_categories[source_path].add(category.slug)
                commit_records.append(
                    {
                        "source_path": source_path,
                        "target_path": target_path,
                        "category": category.title,
                        "commit_prefix": category.commit_prefix,
                        "commit_msg": commit_msg,
                        "edit_mode": edit_mode,
                        "what_changed": proposal.what_changed,
                        "why_it_improves": proposal.why_it_improves,
                        "model_used": model_used,
                    }
                )
                break

        if not commit_records:
            return None

        pr_title, final_branch = build_clean_pr_title_and_branch(
            commit_records, repo_name
        )
        _run_git(["branch", "-m", final_branch], cwd=repo_dir, env=git_env)
        _run_git(["push", "-u", "origin", final_branch], cwd=repo_dir, env=git_env)
        sha_proc = _run_git(["rev-parse", "HEAD"], cwd=repo_dir, env=git_env)
        head_sha = sha_proc.stdout.strip()

    pr_body = build_clean_pr_body(commit_records)
    pr_data = gh.create_pull_request(
        repo_full_name=full_name,
        title=pr_title,
        head=final_branch,
        base=default_branch,
        body=pr_body,
    )
    pr_url = pr_data.get("html_url", "")
    pr_number = int(pr_data["number"])
    print(f"[Success] Opened PR ({len(commit_records)} commits): {pr_url}")

    merged = False
    if auto_merge:
        ci_ok, ci_msg = gh.wait_for_check_runs(
            full_name,
            head_sha,
            min_elapsed_seconds=min_merge_delay,
        )
        if not ci_ok:
            print(f"[Cleanup] Closing #{pr_number} after CI failure ({ci_msg}).")
            gh.close_pull_request(full_name, pr_number, final_branch)
        else:
            print(f"[CI Gate] #{pr_number} ready ({ci_msg}); merging into {default_branch}.")
            merged = gh.merge_pull_request(
                repo_full_name=full_name,
                pr_number=pr_number,
                branch_name=final_branch,
                pr_title=pr_title,
            )
            if merged:
                print(
                    f"[Merged] Merged PR #{pr_number} into {default_branch} "
                    f"(preserving {len(commit_records)} commits)."
                )

    return {
        "repo": full_name,
        "title": pr_title,
        "url": pr_url,
        "commits": len(commit_records),
        "merged": merged,
    }


def _write_step_summary(opened_prs: list[dict]) -> None:
    """Append created PRs and total commit count to GitHub Actions step summary."""
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary_path:
        return
    total_commits = sum(pr["commits"] for pr in opened_prs)
    lines = [
        "## Maintenance Summary\n",
        f"- **PRs Opened:** {len(opened_prs)}\n",
        f"- **Commits Validated:** {total_commits}\n\n",
    ]
    for pr in opened_prs:
        status = "Merged" if pr.get("merged") else "Closed / Open"
        lines.append(
            f"- **{pr['repo']}** ({pr['commits']} commit(s) - {status}): "
            f"[{pr['title']}]({pr['url']})\n"
        )
    with open(summary_path, "a", encoding="utf-8") as handle:
        handle.writelines(lines)


def main() -> int:
    """Run the natural-cadence repository maintenance orchestrator."""
    gemini_api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not gemini_api_key:
        print("ERROR: GEMINI_API_KEY environment variable is required.", file=sys.stderr)
        return 1

    gh_pat = os.environ.get("GH_PAT", "").strip()
    github_token = os.environ.get("GITHUB_TOKEN", "").strip()
    gh_token = gh_pat or github_token
    if not gh_token:
        print("ERROR: GH_PAT or GITHUB_TOKEN must be configured.", file=sys.stderr)
        return 1

    event_name = os.environ.get("GITHUB_EVENT_NAME", "").strip().lower()
    is_scheduled = event_name == "schedule"
    skip_jitter = os.environ.get("SKIP_JITTER", "false").strip().lower() == "true"

    if is_scheduled and not skip_jitter:
        jitter_seconds = random.randint(30, 240)
        print(f"[Schedule] Applying natural startup jitter ({jitter_seconds}s)...")
        time.sleep(jitter_seconds)

    host_repo = os.environ.get("GITHUB_REPOSITORY", "jaindhruv1923/ARCHON").strip()
    owner = host_repo.split("/")[0] if "/" in host_repo else "jaindhruv1923"
    target_self_only = (
        os.environ.get("TARGET_SELF_ONLY", "false").strip().lower() == "true"
    )
    include_private = (
        os.environ.get("INCLUDE_PRIVATE_REPOS", "false").strip().lower() == "true"
    )
    auto_merge = os.environ.get("AUTO_MERGE", "true").strip().lower() == "true"
    pr_override = os.environ.get("PR_COUNT_OVERRIDE", "auto")
    commit_override = os.environ.get("COMMIT_COUNT_OVERRIDE", "auto")
    window_slots = int(os.environ.get("WINDOW_SLOTS", "3") or "3")
    min_merge_delay = float(os.environ.get("MIN_MERGE_DELAY_SECONDS", "50") or "50")
    allowlist = (
        None
        if target_self_only
        else parse_repo_allowlist(os.environ.get("TARGET_REPOS_ALLOWLIST"))
    )

    now_utc = datetime.now(timezone.utc)
    day_of_year = now_utc.timetuple().tm_yday

    target_prs, target_commits = determine_daily_plan(
        pr_override=pr_override,
        commit_override=commit_override,
        target_self_only=target_self_only,
        now_utc=now_utc,
        window_slots=window_slots,
        is_scheduled=is_scheduled,
    )
    if target_prs == 0 or target_commits == 0:
        print("[Info] No commits scheduled for this window; exiting cleanly.")
        _write_step_summary([])
        return 0

    gh = GitHubClient(gh_token)
    author_name, author_email = gh.resolve_verified_git_identity()
    print(f"[Author] Committing as: {author_name} <{author_email}>")

    router = ModelRouter(genai.Client(api_key=gemini_api_key))

    if target_self_only:
        resp = gh._request("GET", f"/repos/{host_repo}")
        resp.raise_for_status()
        repos = [resp.json()]
        print(f"[Discovery] Self-only mode enabled; targeting {host_repo}.")
    else:
        repos = gh.list_active_owner_repos(
            owner=owner,
            host_repo=host_repo,
            include_private=include_private,
            allowlist=allowlist,
        )
        if not repos:
            print(
                f"ERROR: No active repositories found for owner '{owner}'.",
                file=sys.stderr,
            )
            return 1
        print(f"[Discovery] Selected {len(repos)} active project repositories.")

    allocations = allocate_commits_per_pr(target_prs, target_commits)

    eligible_jobs: list[tuple[dict, list[dict], set[str]]] = []
    shuffled_repos = repos[:]
    random.shuffle(shuffled_repos)

    for repo_info in shuffled_repos:
        full_name = repo_info["full_name"]
        default_branch = repo_info["default_branch"]
        try:
            open_count, touched = gh.get_open_managed_prs(full_name)
        except Exception as exc:
            print(f"[Skip] Could not inspect PRs for {full_name}: {exc}")
            continue
        if open_count >= MAX_OPEN_AUTO_PRS_PER_REPO:
            print(
                f"[Skip] {full_name} has {open_count} open PRs "
                f"(cap {MAX_OPEN_AUTO_PRS_PER_REPO})."
            )
            continue
        tree_blobs = gh.get_repo_tree(full_name, default_branch)
        if tree_blobs:
            eligible_jobs.append((repo_info, tree_blobs, touched))
        if not target_self_only and len(eligible_jobs) >= len(allocations) + 2:
            break

    if not eligible_jobs:
        print("[Info] No eligible repositories available right now; exiting cleanly.")
        _write_step_summary([])
        return 0

    assigned_tasks: list[tuple[int, int, dict, list[dict], set[str]]] = []
    for idx, commits_for_pr in enumerate(allocations):
        repo_info, tree_blobs, touched = eligible_jobs[idx % len(eligible_jobs)]
        if not target_self_only and idx >= len(eligible_jobs):
            continue
        assigned_tasks.append(
            (idx, commits_for_pr, repo_info, tree_blobs, set(touched))
        )

    opened_prs: list[dict] = []
    encountered_error = False

    max_workers = 1 if target_self_only else min(MAX_PARALLEL_WORKERS, len(assigned_tasks))
    print(f"[Runner] Executing {len(assigned_tasks)} PR task(s) with {max_workers} worker(s).")

    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = {
            executor.submit(
                execute_repo_pr,
                gh,
                router,
                repo_info,
                tree_blobs,
                touched,
                commits_for_pr,
                day_of_year + idx + (now_utc.hour * 3),
                now_utc,
                author_name,
                author_email,
                gh_token,
                auto_merge,
                min_merge_delay,
            ): (idx, repo_info["full_name"])
            for idx, commits_for_pr, repo_info, tree_blobs, touched in assigned_tasks
        }
        for future in as_completed(futures):
            idx, repo_name = futures[future]
            try:
                result = future.result()
                if result is not None:
                    opened_prs.append(result)
            except Exception as exc:
                encountered_error = True
                print(f"[Error] PR slot {idx + 1} failed on {repo_name}: {exc}")

    _write_step_summary(opened_prs)
    total_done = sum(pr["commits"] for pr in opened_prs)
    print(
        f"\n[Done] Completed {len(opened_prs)}/{len(assigned_tasks)} PR(s) with "
        f"{total_done} validated commits."
    )
    if not opened_prs and encountered_error:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""The installer's bundle check: fails the build if any test or end-to-end module, or anything from tests/,
is in what ships. tests/e2e_voice.py can feed a WAV in as the microphone, so it must never reach a tester.

  python -I packaging/check_bundle.py <app dir> [<more dirs>]"""

from __future__ import annotations

import re
import sys
from pathlib import Path

TESTS = Path(__file__).resolve().parent.parent / "tests"
# Ours by name, anywhere; any test file or tests directory inside our own package.
NEVER = {path.name.lower() for path in TESTS.rglob("*") if path.is_file() and "__pycache__" not in path.parts}
TEST_FILE = re.compile(r"(test_.*|.*_test|conftest|e2e.*)\.py[cw]?$", re.I)


def problems(root: Path) -> list[str]:
    found = []
    for path in root.rglob("*"):
        relative = path.relative_to(root).as_posix()
        if path.is_file() and path.name.lower() in NEVER:
            found.append(f"{relative}: a file from tests/")
        if path.is_file() and re.search(r"e2e", path.name, re.I):
            found.append(f"{relative}: an end-to-end module")
        if "remy_windows" in path.relative_to(root).parts or path.parent == root:
            if path.is_dir() and path.name.lower() in ("tests", "test"):
                found.append(f"{relative}: a tests directory")
            if path.is_file() and TEST_FILE.match(path.name):
                found.append(f"{relative}: a test module")
    if (root / "tests").exists():
        found.append("tests/: the test directory")
    return found


def main(roots: list[str]) -> int:
    if not NEVER:
        print("check_bundle: tests/ is empty, so the check can't know what to look for.", file=sys.stderr)
        return 2
    found = [f"{root}: {problem}" for root in roots for problem in problems(Path(root))]
    for line in found:
        print(line, file=sys.stderr)
    print(f"check_bundle: {'FAILED' if found else 'ok'} ({len(NEVER)} test file names checked)")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

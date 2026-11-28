"""The installer's bundle check: fails the build if any test or end-to-end module, or anything from tests/,
is in what ships. tests/e2e_voice.py can feed a WAV in as the microphone, so it must never reach a tester.

  python -I packaging/check_bundle.py <app dir> [<more dirs>]"""

from __future__ import annotations

import re
import sys
from pathlib import Path

TESTS = Path(__file__).resolve().parent.parent / "tests"
NEVER = {path.name.lower() for path in TESTS.rglob("*") if path.is_file() and "__pycache__" not in path.parts}
TEST_FILE = re.compile(r"(test_.*|.*_test|conftest|e2e(?:[_-].*)?)\.py[ciw]?$", re.I)
TEST_DIRS = {"test", "tests", "__pycache__"}


def test_artifact(path: Path) -> bool:
    if path.is_dir():
        return path.name.lower() in TEST_DIRS
    return bool(TEST_FILE.fullmatch(path.name))


def problems(root: Path) -> list[str]:
    found = []
    for path in root.rglob("*"):
        relative = path.relative_to(root).as_posix()
        if test_artifact(path) or (path.is_file() and path.name.lower() in NEVER):
            found.append(f"{relative}: a test artifact")
    return found


def main(args: list[str]) -> int:
    if args[:1] == ["--strip-wheel-tests"]:
        import shutil

        for path in sorted(Path(args[1]).rglob("*"), key=lambda path: -len(path.parts)):
            if test_artifact(path):
                if path.is_dir():
                    shutil.rmtree(path)
                else:
                    path.unlink()
        return 0
    if not NEVER or not args or not all(Path(root).is_dir() for root in args):
        print("check_bundle: expected tests/ in the source and existing bundle directories.", file=sys.stderr)
        return 2
    found = [f"{root}: {problem}" for root in args for problem in problems(Path(root))]
    for line in found:
        print(line, file=sys.stderr)
    print(f"check_bundle: {'FAILED' if found else 'ok'} ({len(NEVER)} test file names checked)")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

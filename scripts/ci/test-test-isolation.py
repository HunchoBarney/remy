"""Exercise the production guard against a disposable Git repository."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
GUARD = HERE / "check-test-isolation.py"
FIXTURES = HERE / "fixtures" / "test-isolation"


class IsolationGuardTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.git("init", "-q")
        self.baseline = self.write("scripts/ci/test-isolation-baseline.txt", "")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)

    def write(self, name, content, *, tracked=False):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        if tracked:
            self.git("add", "--", name)
        return path

    def fixture(self, name, fixture, *, tracked=True):
        return self.write(name, (FIXTURES / fixture).read_text(encoding="utf-8"), tracked=tracked)

    def run_guard(self, expected):
        result = subprocess.run(
            [sys.executable, str(GUARD), "--root", str(self.root), "--show-allowed"],
            check=False, capture_output=True, text=True, encoding="utf-8",
        )
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, expected, output)
        return output

    def test_rejects_direct_and_indirect_isolation_violations(self):
        swift = "nodes/mac/Tests/RemyTests/Bad.swift"
        ts = "brain/src/bad.spec.ts"
        python = "nodes/windows/tests/test_bad.py"
        self.fixture(swift, "bad.swift.txt")
        self.fixture(ts, "bad.ts.txt")
        self.fixture(python, "bad.py.txt")

        output = self.run_guard(1)
        expected = {
            swift: {
                1: "standard-defaults", 3: "user-home", 4: "user-home", 5: "literal-user-path",
                6: "literal-user-path", 7: "user-library", 12: "user-library", 16: "production-store",
                17: "production-store", 18: "production-store", 19: "production-store",
                20: "production-store", 21: "standard-defaults", 22: "production-store",
            },
            ts: {1: "user-home", 2: "user-home", 3: "literal-user-path", 4: "literal-user-path"},
            python: {
                1: "user-home", 2: "user-home", 3: "user-home", 4: "literal-user-path",
                5: "production-store", 6: "production-store", 7: "production-store",
            },
        }
        for name, findings in expected.items():
            for line, rule in findings.items():
                self.assertRegex(output, rf"{name}:{line}:\d+: \[{rule}\]")
        self.assertIn("3 files, 0 allowed, 25 new, 0 stale.", output)

    def test_scans_tracked_tests_and_allows_injected_state(self):
        self.fixture("nodes/mac/Tests/RemyTests/FixtureHelpers.swift", "good.swift.txt")
        self.fixture("nodes/apple/RemyKit/Tests/RemyKitTests/RelayTests.swift", "good.swift.txt")
        self.fixture("brain/src/good.test.ts", "good.ts.txt")
        self.fixture("nodes/mac/scripts/release/test-good.py", "good.py.txt")
        self.fixture("conftest.py", "good.py.txt")
        self.fixture("jarvis-keys/test/smoke.mjs", "good.ts.txt")
        self.fixture("nodes/mac/Tests/RemyTests/Untracked.swift", "bad.swift.txt", tracked=False)
        self.fixture("nodes/mac/Sources/Remy/Production.swift", "bad.swift.txt")
        self.fixture("brain/src/production.ts", "bad.ts.txt")
        self.fixture("nodes/windows/remy_windows/production.py", "bad.py.txt")
        self.fixture("scripts/ci/check-test-isolation.py", "bad.py.txt")

        self.assertIn("6 files, 0 allowed, 0 new, 0 stale.", self.run_guard(0))

    def test_baseline_only_allows_one_matching_occurrence_and_requires_a_reason(self):
        name = "nodes/mac/Tests/RemyTests/Legacy.swift"
        source = "let defaults = UserDefaults.standard"
        entry = f"standard-defaults\t{name}\t{source}\t# issue=JARA-225: test fixture entry\n"
        self.write(name, f"\n{source}\n", tracked=True)
        self.baseline.write_text(entry, encoding="utf-8")
        self.assertIn(f"{name}:2:", self.run_guard(0))

        self.write(name, f"{source}\n{source}\n")
        output = self.run_guard(1)
        self.assertIn("1 allowed, 1 new, 0 stale.", output)

        self.write(name, "// No remaining violation.\n")
        self.assertIn("0 allowed, 0 new, 1 stale.", self.run_guard(1))

        self.baseline.write_text(entry.replace("# issue=JARA-225: test fixture entry", "# no owner"), encoding="utf-8")
        self.assertIn("expected rule, path, source", self.run_guard(2))


if __name__ == "__main__":
    unittest.main()

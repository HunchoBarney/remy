from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("check-release-version.py")


class ReleaseVersionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "checkout"
        self.script = self.root / "scripts" / "ci" / SCRIPT.name
        self.script.parent.mkdir(parents=True)
        shutil.copyfile(SCRIPT, self.script)
        self.git("init", "-q")
        self.git("config", "--local", "user.name", "Release Guard Test Fixture")
        self.git("config", "--local", "user.email", "release-test@example.invalid")
        self.git("config", "--local", "commit.gpgsign", "false")
        self.git("config", "--local", "core.autocrlf", "false")
        self.git("config", "--local", "tag.gpgsign", "false")
        self.git("config", "--local", "core.hooksPath", str(Path(self.temp.name) / "no-hooks"))
        remote = Path(self.temp.name) / "origin.git"
        self.git("init", "--bare", "-q", str(remote))
        self.git("remote", "add", "origin", str(remote))
        self.mac = self.root / "nodes" / "mac"
        self.win = self.root / "nodes" / "windows"
        self.mac.mkdir(parents=True)
        self.win.mkdir(parents=True)
        self.set_version(self.mac, "0.1.3")
        self.set_version(self.win, "0.1.3")
        self.entry(self.mac, "0.1.3")
        self.entry(self.win, "0.1.3")
        self.base = self.commit()

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, encoding="utf-8").strip()

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-qm", "Release fixture")
        return self.git("rev-parse", "HEAD")

    def set_version(self, platform, value):
        if platform == self.mac:
            (platform / "Info.plist").write_bytes(plistlib.dumps({"CFBundleShortVersionString": value}))
        else:
            (platform / "pyproject.toml").write_text(
                f'[project]\nversion = "{value}"\n[tool.fixture]\nversion = "99.99.99"\n',
                encoding="utf-8",
            )

    def entry(self, platform, value):
        separator = "—" if platform == self.mac else "-"
        with (platform / "CHANGELOG.md").open("a", encoding="utf-8") as file:
            file.write(f"## {value} {separator} 2026-11-30\n\n- Fixture release notes.\n\n")

    def run_guard(self, *args, error=None):
        result = subprocess.run(
            [sys.executable, "-I", "-B", str(self.script), *args],
            cwd=self.root, capture_output=True, encoding="utf-8",
        )
        self.assertEqual(result.returncode, int(error is not None), result.stdout + result.stderr)
        if error:
            self.assertIn(error, result.stderr)

    def test_unchanged_versions_pass_even_when_tagged(self):
        self.git("tag", "mac-v0.1.3")
        self.git("tag", "win-v0.1.3")
        self.run_guard("pr", self.base)

    def test_new_versions_require_their_platforms_changelog(self):
        self.set_version(self.mac, "0.1.4")
        self.entry(self.win, "0.1.4")
        self.run_guard("pr", self.base, error="nodes/mac/CHANGELOG.md needs a release entry for 0.1.4")
        self.entry(self.mac, "0.1.4")
        self.set_version(self.win, "0.1.4")
        self.run_guard("pr", self.base)

    def test_matching_platform_tag_reserves_version(self):
        self.git("tag", "win-v0.1.4")
        self.set_version(self.mac, "0.1.4")
        self.entry(self.mac, "0.1.4")
        self.run_guard("pr", self.base)
        self.set_version(self.win, "0.1.4")
        self.entry(self.win, "0.1.4")
        self.run_guard("pr", self.base, error="win-v0.1.4 already exists")

    def test_deleting_an_earlier_entry_does_not_free_its_version(self):
        changelog = self.mac / "CHANGELOG.md"
        original = changelog.read_bytes()
        self.entry(self.mac, "0.1.4")
        self.commit()
        changelog.write_bytes(original)
        base = self.commit()
        self.set_version(self.mac, "0.1.4")
        self.entry(self.mac, "0.1.4")
        self.run_guard("pr", base, error="already records 0.1.4 in an earlier entry")

    def test_rollback_is_numerical(self):
        self.set_version(self.mac, "0.1.10")
        self.entry(self.mac, "0.1.10")
        base = self.commit()
        self.set_version(self.mac, "0.1.9")
        self.entry(self.mac, "0.1.9")
        self.run_guard("pr", base, error="0.1.9 moves backwards from 0.1.10")

    def test_release_refuses_an_origin_only_tag_at_the_same_commit(self):
        self.set_version(self.mac, "0.1.4")
        self.entry(self.mac, "0.1.4")
        self.run_guard("release", "mac", error="requires a clean Git worktree")
        self.commit()
        self.run_guard("release", "mac")
        self.git("push", "origin", "HEAD:refs/tags/mac-v0.1.4")
        self.run_guard("release", "mac", error="mac-v0.1.4 already exists")


if __name__ == "__main__":
    unittest.main()

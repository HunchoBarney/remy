import hashlib
import importlib.util
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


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
        self.remote = Path(self.temp.name) / "origin.git"
        self.git("init", "--bare", "-q", str(self.remote))
        self.git("remote", "add", "origin", str(self.remote))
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

    def set_version(self, platform, value, build="7"):
        if platform == self.mac:
            (platform / "Info.plist").write_bytes(plistlib.dumps({
                "CFBundleShortVersionString": value, "CFBundleVersion": build,
            }))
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


    def test_mac_release_builds_home_from_the_current_lock(self):
        shutil.copyfile(SCRIPT.parents[2] / "nodes/mac/Makefile", self.mac / "Makefile")
        recipes = {}
        for target in ("release", "home"):
            plan = subprocess.run(
                ["make", "-n", target, "RELEASE_COMMIT=", "VERSION=0.1.3", "BUILD=7"],
                cwd=self.mac, capture_output=True, encoding="utf-8", check=True,
            )
            (recipe,) = [line for line in plan.stdout.splitlines() if line.startswith("cd Home && ")]
            recipes[target] = recipe

        fake_npm = """
npm() {
    case "$*" in
        "ci --no-audit --no-fund")
            echo ci
            [ "$FAIL_INSTALL" = 0 ] || return 9
            mkdir -p node_modules && cp package-lock.json node_modules/fixture
            ;;
        "run build")
            echo build
            mkdir -p dist && cp node_modules/fixture dist/asset
            ;;
        *) return 99 ;;
    esac
}
"""
        for target, installed, fail_install, calls, asset in (
            ("release", "A", False, ["ci", "build"], "B"),
            ("release", "B", False, ["ci", "build"], "B"),
            ("release", None, False, ["ci", "build"], "B"),
            ("release", "A", True, ["ci"], None),
            ("home", "A", False, ["build"], "A"),
            ("home", None, False, ["ci", "build"], "B"),
        ):
            with self.subTest(target=target, installed=installed, fail_install=fail_install):
                with tempfile.TemporaryDirectory(dir=self.mac) as directory:
                    work = Path(directory)
                    home = work / "Home"
                    home.mkdir()
                    (home / "package-lock.json").write_text("B", encoding="ascii")
                    if installed is not None:
                        (home / "node_modules").mkdir()
                        (home / "node_modules" / "fixture").write_text(installed, encoding="ascii")
                    result = subprocess.run(
                        ["sh", "-c", fake_npm + f"FAIL_INSTALL={int(fail_install)}\n" + recipes[target]],
                        cwd=work, capture_output=True, encoding="utf-8",
                    )
                    self.assertEqual(result.returncode, 9 if fail_install else 0, result.stderr)
                    output = home / "dist" / "asset"
                    actual = output.read_text(encoding="ascii") if output.exists() else None
                    self.assertEqual(actual, asset)
                    self.assertEqual(result.stdout.splitlines(), calls)


    def publish_fixture(self, dated=True):
        self.set_version(self.mac, "0.1.4", build="8")
        if dated:
            self.entry(self.mac, "0.1.4")
        commit = self.commit()
        bundle = plistlib.loads((self.mac / "Info.plist").read_bytes())
        bundle.update(RemyReleaseChannel="beta", RemyBuildCommit=commit)
        self.app_plist = self.root.parent / "Mounted-Info.plist"
        self.app_plist.write_bytes(plistlib.dumps(bundle, fmt=plistlib.FMT_BINARY))
        self.dmg = self.root.parent / "Remy-0.1.4.dmg"
        self.dmg.write_bytes(b"Fixture DMG bytes")
        return commit, bundle

    def tag_publish_fixture(self, commit, version="0.1.4"):
        tag = f"mac-v{version}"
        digest = hashlib.sha256(self.dmg.read_bytes()).hexdigest()
        self.git("tag", "-a", tag, commit, "-m", f"DMG SHA-256: {digest}")
        self.git("push", "origin", f"refs/tags/{tag}")
        self.git("tag", "-d", tag)

    def publish(self, error=None):
        self.run_guard("publish", "mac", str(self.app_plist), str(self.dmg), error=error)

    def test_publish_accepts_only_the_bytes_of_the_origin_release(self):
        commit, _ = self.publish_fixture()
        self.tag_publish_fixture(commit)
        self.publish()
        self.dmg.write_bytes(b"Different DMG bytes at the same path")
        self.publish(error="DMG SHA-256 must match")

    def test_publish_requires_one_digest_in_the_tag(self):
        commit, _ = self.publish_fixture()
        digest = hashlib.sha256(self.dmg.read_bytes()).hexdigest()
        self.git("tag", "-a", "mac-v0.1.4", commit, "-m", f"DMG SHA-256: {digest}", "-m", f"DMG SHA-256: {digest}")
        self.git("push", "origin", "refs/tags/mac-v0.1.4")
        self.publish(error="must match the single digest")

    def raw_tag(self, commit, message):
        header = (
            f"object {commit}\ntype commit\ntag mac-v0.1.4\n"
            "tagger Release Guard Test Fixture <release-test@example.invalid> 1796036600 +0000\n\n"
        )
        return subprocess.check_output(
            ["git", "hash-object", "-w", "-t", "tag", "--stdin"], cwd=self.root,
            input=header.encode("ascii") + message,
        ).decode("ascii").strip()

    def test_publish_requires_canonical_raw_digest_bytes(self):
        commit, _ = self.publish_fixture()
        digest = hashlib.sha256(self.dmg.read_bytes()).hexdigest().encode("ascii")
        line = b"DMG SHA-256: " + digest
        for message in (
            line + b"\r\n", line + b" \n", line + b"\t\n", line,
            b"DMG SHA-256: " + digest.upper() + b"\n",
            b"note: " + line + b"\n",
            line + b"\ndmg sha-256: " + digest + b"\n",
        ):
            with self.subTest(message=message):
                oid = self.raw_tag(commit, message)
                self.git("push", "origin", f"{oid}:refs/fixtures/{oid}")
                self.git("--git-dir", str(self.remote), "update-ref", "refs/tags/mac-v0.1.4", oid)
                self.publish(error="must match the single digest")

    def test_publish_ignores_local_tag_replacement_objects(self):
        commit, _ = self.publish_fixture()
        line = f"DMG SHA-256: {hashlib.sha256(self.dmg.read_bytes()).hexdigest()}\n".encode("ascii")
        genuine = self.raw_tag(commit, b"Origin tag without an artifact digest\n")
        substitute = self.raw_tag(commit, line)
        self.git("push", "origin", f"{genuine}:refs/tags/mac-v0.1.4")
        self.git("replace", genuine, substitute)
        self.assertIn(line.decode("ascii").strip(), self.git("cat-file", "tag", genuine))
        self.publish(error="must match the single digest")

    def test_publish_rejects_tag_movement_even_with_the_old_object_cached(self):
        commit, _ = self.publish_fixture()
        line = f"DMG SHA-256: {hashlib.sha256(self.dmg.read_bytes()).hexdigest()}\n".encode("ascii")
        original = self.raw_tag(commit, line)
        replacement = self.raw_tag(commit, b"Different annotation\n\n" + line)
        for oid in (original, replacement):
            self.git("push", "origin", f"{oid}:refs/fixtures/{oid}")
        spec = importlib.util.spec_from_file_location("fixture_guard", self.script)
        guard = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(guard)
        git_bytes = guard.git_bytes
        for command in ("fetch", "cat-file"):
            with self.subTest(command=command):
                ref = "refs/tags/mac-v0.1.4"
                self.git("--git-dir", str(self.remote), "update-ref", ref, original)

                def move_ref(*args):
                    if args[0] == command:
                        self.git("--git-dir", str(self.remote), "update-ref", ref, replacement)
                    return git_bytes(*args)

                with patch.object(guard, "git_bytes", side_effect=move_ref):
                    with self.assertRaisesRegex(ValueError, "tag moved during verification"):
                        guard.check_publish_mac(self.app_plist, self.dmg)
                self.assertEqual(self.git("for-each-ref", "refs/remy/publish-check"), "")
                self.assertEqual(self.git("cat-file", "-t", original), "tag")

    def test_publish_refuses_dev_and_unstamped_apps_even_if_renamed(self):
        _, bundle = self.publish_fixture()
        for channel in ("dev", None):
            with self.subTest(channel=channel):
                if channel is None:
                    del bundle["RemyReleaseChannel"]
                else:
                    bundle["RemyReleaseChannel"] = channel
                self.app_plist.write_bytes(plistlib.dumps(bundle))
                self.publish(error="not a beta release build")

    def test_publish_refuses_a_short_build_commit(self):
        _, bundle = self.publish_fixture()
        bundle["RemyBuildCommit"] = "1234567"
        self.app_plist.write_bytes(plistlib.dumps(bundle))
        self.publish(error="missing its full build commit")

    def test_publish_refuses_a_tag_found_only_locally(self):
        commit, _ = self.publish_fixture()
        self.git("tag", "-a", "mac-v0.1.4", commit, "-m", "Local fixture tag")
        self.publish(error="requires an annotated mac-v0.1.4 tag on origin")

    def test_publish_refuses_a_lightweight_origin_tag(self):
        self.publish_fixture()
        self.git("push", "origin", "HEAD:refs/tags/mac-v0.1.4")
        self.publish(error="requires an annotated mac-v0.1.4 tag on origin")

    def test_publish_refuses_an_origin_tag_at_another_commit(self):
        self.publish_fixture()
        self.tag_publish_fixture(self.base)
        self.publish(error="tag does not point to the app's build commit")

    def test_publish_refuses_wrong_version_or_build_at_the_tag(self):
        commit, bundle = self.publish_fixture()
        self.tag_publish_fixture(commit)
        bundle["CFBundleVersion"] = "9"
        self.app_plist.write_bytes(plistlib.dumps(bundle))
        self.publish(error="version and build must match")
        bundle.update(CFBundleVersion="8", CFBundleShortVersionString="0.1.5")
        self.app_plist.write_bytes(plistlib.dumps(bundle))
        self.tag_publish_fixture(commit, version="0.1.5")
        self.publish(error="version and build must match")

    def test_publish_requires_the_dated_entry_at_the_tagged_commit(self):
        commit, _ = self.publish_fixture(dated=False)
        self.entry(self.mac, "0.1.4")
        self.commit()
        self.tag_publish_fixture(commit)
        self.publish(error="must contain exactly one dated nodes/mac/CHANGELOG.md entry")


if __name__ == "__main__":
    unittest.main()

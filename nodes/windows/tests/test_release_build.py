import os
import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.fixture
def release_repo(tmp_path):
    if not all(shutil.which(tool) for tool in ("git", "uv", "powershell.exe")):
        pytest.skip("requires Git, uv, and Windows PowerShell")
    root = tmp_path / "checkout"
    packaging = root / "nodes" / "windows" / "packaging"
    packaging.mkdir(parents=True)
    script = packaging / "build.ps1"
    shutil.copyfile(Path(__file__).resolve().parents[1] / "packaging" / script.name, script)
    (packaging.parent / "pyproject.toml").write_text('[project]\nversion = "0.1.4"\n', encoding="ascii")
    guard = root / "scripts" / "ci" / "check-release-version.py"
    guard.parent.mkdir(parents=True)
    shutil.copyfile(Path(__file__).resolve().parents[3] / "scripts" / "ci" / guard.name, guard)
    remote = tmp_path / "origin.git"

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=root, text=True, stderr=subprocess.STDOUT).strip()

    git("init", "-q")
    git("init", "--bare", "-q", str(remote))
    git("remote", "add", "origin", str(remote))
    git("config", "--local", "user.name", "Release Guard Test Fixture")
    git("config", "--local", "user.email", "release-test@example.invalid")
    git("config", "--local", "commit.gpgsign", "false")
    git("config", "--local", "tag.gpgsign", "false")
    git("config", "--local", "core.hooksPath", str(tmp_path / "no-hooks"))
    git("add", ".")
    git("commit", "-qm", "Fixture without release notes")
    previous = git("rev-parse", "HEAD")
    changelog = packaging.parent / "CHANGELOG.md"
    changelog.write_text("## 0.1.4 - 2026-11-30\n\n- A release note.\n", encoding="ascii")
    git("add", ".")
    git("commit", "-qm", "Fixture with release notes")

    def build(channel="beta", *, profile=None):
        env = {k: v for k, v in os.environ.items() if k.upper() != "REMY_SIGNING_PROFILE"}
        if profile is not None:
            env["REMY_SIGNING_PROFILE"] = profile
        result = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
             str(script), "-Channel", channel, "-Iscc", str(tmp_path / "missing-iscc.exe")],
            capture_output=True, text=True, errors="replace", env=env, timeout=30,
        )
        assert result.returncode != 0
        return result.stdout + result.stderr

    return git, previous, changelog, build


def test_dev_has_its_own_destination_and_ignores_release_signing(release_repo):
    _git, _previous, _changelog, build = release_repo
    dev = build("DEV", profile="unused-fixture-profile")
    assert "ISCC.exe isn't at" in dev
    assert r"dist\dev\RemyDevSetup-0.1.4.exe" in dev
    assert "unsigned dev build (signing is beta-only)" in dev
    assert r"dist\RemySetup-0.1.4.exe" in build()


def test_release_checks_run_before_packaging_but_dev_allows_a_dirty_tree(release_repo):
    git, previous, changelog, build = release_repo
    assert "ISCC.exe isn't at" in build()
    changelog.write_text("## 0.1.40 - 2026-11-30\n\nRelease notes for a different version.\n", encoding="ascii")
    assert "requires a clean Git worktree" in build()
    assert "ISCC.exe isn't at" in build("dev")
    git("add", ".")
    git("commit", "-qm", "Fixture with the wrong version heading")
    assert "CHANGELOG.md needs a release entry for 0.1.4" in build()
    git("checkout", "--detach", previous)
    assert "CHANGELOG.md needs a release entry for 0.1.4" in build()


@pytest.mark.parametrize("remote_only", [False, True])
def test_version_tags_reserve_a_version_even_at_the_release_commit(release_repo, remote_only):
    git, _previous, changelog, build = release_repo
    tag = "win-v0.1.4"
    git("tag", "-a", tag, "-m", "Remy for Windows 0.1.4")
    if remote_only:
        git("push", "origin", f"refs/tags/{tag}")
        git("tag", "-d", tag)
    assert f"{tag} already exists" in build()

    (changelog.parent / "README.md").write_text("Another build.\n", encoding="ascii")
    assert "requires a clean Git worktree" in build()
    git("add", ".")
    git("commit", "-qm", "Fixture with different build inputs")
    assert f"{tag} already exists" in build()

import argparse
from collections import Counter
import hashlib
from pathlib import Path
import plistlib
import re
import subprocess
import sys
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[2]
VERSION = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
HEADING = re.compile(rf"^## ({VERSION}) [-–—] [0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}[ \t]*$", re.M)
PLATFORMS = {
    "mac": ("nodes/mac/Info.plist", "nodes/mac/CHANGELOG.md"),
    "win": ("nodes/windows/pyproject.toml", "nodes/windows/CHANGELOG.md"),
}


def git_bytes(*args):
    result = subprocess.run(["git", "--no-replace-objects", *args], cwd=ROOT, capture_output=True)
    if result.returncode:
        raise ValueError(f"git {args[0]} failed: {result.stderr.decode('utf-8', errors='replace').strip()}")
    return result.stdout


def git(*args):
    return git_bytes(*args).decode("utf-8").replace("\r\n", "\n").replace("\r", "\n").strip()


def version(platform, data):
    if platform == "mac":
        value = plistlib.loads(data.encode("utf-8") if isinstance(data, str) else data).get("CFBundleShortVersionString")
    else:
        project = re.search(r"^[ \t]*\[project\][ \t]*(?:#.*)?$", data, re.M)
        section = re.split(r"^[ \t]*\[", data[project.end():], maxsplit=1, flags=re.M)[0] if project else ""
        match = re.search(rf"""^[ \t]*version[ \t]*=[ \t]*(["'])({VERSION})\1[ \t]*(?:\#.*)?$""", section, re.M)
        value = match[2] if match else None
    if not isinstance(value, str) or not re.fullmatch(VERSION, value):
        raise ValueError(f"{PLATFORMS[platform][0]} needs a version in X.Y.Z format.")
    return value


def historical_entries(ref, path):
    commits = git("log", "--full-history", "--format=%H", "--diff-filter=AMR", ref, "--", path)
    return {
        value
        for commit in commits.splitlines()
        for value in HEADING.findall(git("show", f"{commit}:{path}"))
    }


def check(platform, base):
    manifest, changelog = PLATFORMS[platform]
    current = version(platform, (ROOT / manifest).read_text(encoding="utf-8"))
    if base:
        previous = version(platform, git("show", f"{base}:{manifest}"))
        if current == previous:
            return

    path = ROOT / changelog
    entries = Counter(HEADING.findall(path.read_text(encoding="utf-8"))) if path.is_file() else Counter()
    history = historical_entries(base or "HEAD", changelog)
    tag_prefix = f"{platform}-v"
    tags = set(git("tag", "--list", f"{tag_prefix}*").splitlines())
    if not base:
        remote_tags = git("ls-remote", "--tags", "--refs", "origin", f"refs/tags/{tag_prefix}*")
        tags.update(line.split("\t")[1].removeprefix("refs/tags/") for line in remote_tags.splitlines())

    tag = f"{tag_prefix}{current}"
    if tag in tags:
        raise ValueError(f"{tag} already exists. Use a new {platform} version.")
    if entries[current] > 1 or (base and current in history):
        raise ValueError(f"{changelog} already records {current} in an earlier entry. Use a new version.")
    if entries[current] != 1:
        raise ValueError(f"{changelog} needs a release entry for {current}: ## {current} - YYYY-MM-DD.")

    prior_versions = (history | (set(entries) if not base else {previous})) - {current}
    prior_versions.update(
        tag.removeprefix(tag_prefix) for tag in tags
        if re.fullmatch(VERSION, tag.removeprefix(tag_prefix))
    )
    newest = max((tuple(map(int, value.split("."))) for value in prior_versions), default=None)
    if newest is not None and tuple(map(int, current.split("."))) <= newest:
        raise ValueError(f"{platform} version {current} moves backwards from {'.'.join(map(str, newest))}.")
    return current


def remote_tag(ref, peeled):
    rows = git("ls-remote", "--tags", "origin", ref, peeled).splitlines()
    return {name: oid for oid, name in (line.split("\t") for line in rows)}


def check_publish_mac(app_plist, dmg):
    plist_bytes = app_plist.read_bytes()
    bundle = plistlib.loads(plist_bytes)
    if bundle.get("RemyReleaseChannel") != "beta":
        raise ValueError("The Mac app is not a beta release build.")
    commit = bundle.get("RemyBuildCommit")
    if not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("The Mac app is missing its full build commit.")
    current = version("mac", plist_bytes)

    tag = f"mac-v{current}"
    ref = f"refs/tags/{tag}"
    peeled = ref + "^{}"
    remote = remote_tag(ref, peeled)
    if ref not in remote or peeled not in remote:
        raise ValueError(f"Publish requires an annotated {tag} tag on origin.")
    if remote[peeled] != commit:
        raise ValueError(f"Origin's {tag} tag does not point to the app's build commit.")

    snapshot = f"refs/remy/publish-check/{uuid4().hex}"
    try:
        git("fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "origin", f"{ref}:{snapshot}")
        if (git("rev-parse", "--verify", snapshot) != remote[ref]
                or git("rev-parse", "--verify", f"{snapshot}^{{commit}}") != commit):
            raise ValueError(f"Origin's {tag} tag moved during verification.")
        annotation = git_bytes("cat-file", "tag", remote[ref])
    finally:
        git("update-ref", "-d", snapshot)
    header, _, message = annotation.partition(b"\n\n")
    if header.split(b"\n")[:3] != [f"object {commit}".encode("ascii"), b"type commit", f"tag {tag}".encode("ascii")]:
        raise ValueError(f"{tag} must directly annotate the app's build commit.")

    manifest, changelog = PLATFORMS["mac"]
    tagged_plist = git("show", f"{commit}:{manifest}")
    build = bundle.get("CFBundleVersion")
    if (not isinstance(build, str) or not re.fullmatch(r"[1-9][0-9]*", build)
            or version("mac", tagged_plist) != current
            or plistlib.loads(tagged_plist.encode("utf-8")).get("CFBundleVersion") != build):
        raise ValueError(f"The app's version and build must match {manifest} at {tag}.")
    if HEADING.findall(git("show", f"{commit}:{changelog}")).count(current) != 1:
        raise ValueError(f"{tag} must contain exactly one dated {changelog} entry for {current}.")

    records = re.findall(rb"^[^\n]*DMG[ \t]+SHA-256[ \t]*:[^\n]*(?:\n|$)", message, re.M | re.I)
    digest = hashlib.sha256()
    with dmg.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(chunk)
    if records != [f"DMG SHA-256: {digest.hexdigest()}\n".encode("ascii")]:
        raise ValueError(f"The DMG SHA-256 must match the single digest in the {tag} annotation.")
    if remote_tag(ref, peeled) != remote:
        raise ValueError(f"Origin's {tag} tag moved during verification.")
    return current


def main():
    parser = argparse.ArgumentParser(description="Check Remy's platform release versions.")
    commands = parser.add_subparsers(dest="mode", required=True)
    pr = commands.add_parser("pr", help="Compare this checkout with the PR base commit")
    pr.add_argument("base")
    release = commands.add_parser("release", help="Check a clean checkout before building for testers")
    release.add_argument("platform", choices=PLATFORMS)
    publish = commands.add_parser("publish", help="Check a Mac update against its annotated origin tag")
    publish.add_argument("platform", choices=("mac",))
    publish.add_argument("app_plist", type=Path)
    publish.add_argument("dmg", type=Path)
    args = parser.parse_args()
    try:
        if args.mode == "pr":
            base = git("rev-parse", "--verify", "--end-of-options", f"{args.base}^{{commit}}")
            for platform in PLATFORMS:
                if current := check(platform, base):
                    print(f"{platform}: {current} has a matching changelog entry and is unused.")
        elif args.mode == "publish":
            print(check_publish_mac(args.app_plist, args.dmg))
        else:
            if git("status", "--porcelain", "--untracked-files=all"):
                raise ValueError("A release build requires a clean Git worktree. Commit the release inputs first.")
            print(check(args.platform, None))
    except (ValueError, OSError, plistlib.InvalidFileException) as error:
        print(f"Release version check: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

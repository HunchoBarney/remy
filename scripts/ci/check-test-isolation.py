"""Reject known ways tests can use a real user's paths or preferences."""

import argparse
from bisect import bisect_right
from collections import Counter
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
from typing import NamedTuple


BASELINE = Path("scripts/ci/test-isolation-baseline.txt")
TEST_DIRS = {"test", "tests", "__tests__", "spec", "specs", "e2e"}
TEST_NAME = re.compile(r"(?:^|[._-])(?:tests?|spec|e2e)(?:[._-]|$)", re.IGNORECASE)
PYTHON_TEST_NAME = re.compile(r"^(?:tests?|spec|e2e)(?:[._-]|$)|[._-](?:tests?|spec|e2e)$", re.IGNORECASE)
JS_EXTENSIONS = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}

QUOTED = r'(?:"""[\s\S]*?"""|"(?:\\[\s\S]|[^"\\\r\n])*")'
SINGLE_QUOTED = r"(?:'''[\s\S]*?'''|'(?:\\[\s\S]|[^'\\\r\n])*')"
TEMPLATE = r"\x60(?:\\[\s\S]|[^\x60\\])*\x60"
COMMENTS = {"swift": r"//[^\n]*|/\*", "ts": r"//[^\n]*|/\*", "py": r"#[^\n]*"}
LEXER = {
    "swift": re.compile(rf"(?P<comment>{COMMENTS['swift']})|(?P<string>\#*{QUOTED}\#*)"),
    "ts": re.compile(rf"(?P<comment>{COMMENTS['ts']})|(?P<string>{QUOTED}|{SINGLE_QUOTED}|{TEMPLATE})"),
    "py": re.compile(rf"(?P<comment>{COMMENTS['py']})|(?P<string>{QUOTED}|{SINGLE_QUOTED})"),
}
PATH_LITERAL = re.compile(
    r"""~/|(?<![\w/])/(?:Users|home)/|\b[a-z]:[/\\]+Users[/\\]+(?=[^/\\>\r\n"'\x60]+(?:[/\\"'\x60]|$))""",
    re.IGNORECASE,
)
DELIMITER = re.compile(r"[(){}\[\]]")
BLOCK_COMMENT = re.compile(r"/\*|\*/")

SWIFT_DIRECT = {
    "standard-defaults": r"\bUserDefaults\s*\.\s*standard\b|\bUserDefaults\s*\(\s*(?:suiteName\s*:\s*nil\s*)?\)|"
                         r"\bUserDefaults\s*[?!]?\s*=\s*\.\s*standard\b|\bdefaults\s*:\s*\.\s*standard\b",
    "user-home": r"\b(?:homeDirectoryForCurrentUser|NSHomeDirectory(?:ForUser)?)\b|"
                 r"\bURL\s*\.\s*homeDirectory\b|\bhomeDirectory\s*\(\s*forUser\s*:",
    "user-library": r"\bURL\s*\.\s*(?:libraryDirectory|applicationSupportDirectory)\b",
    "production-store": r"\b(?:RequestLog\s*\.\s*shared|Diagnostics\s*\.\s*directory|"
                        r"CuaPolicy\s*\.\s*(?:supportDirectory|policyFile|publishStateFile|readPolicyState|"
                        r"writePolicyFile|grantAlways|revokeAlways|scopedGrantAllows|scopedGrants))\b|"
                        r"\bDiagnostics\s*\(",
}
SWIFT_CALL = re.compile(
    r"\.\s*(?P<member>urls?)\s*\(|"
    r"\b(?P<function>NSSearchPathForDirectoriesInDomains|RequestLog|Eyes|Onboarding|ListenForWake|"
    r"HomeEventKit|NextEventItem|SignOutIntent|TVLink|CrashReportUploader|RemyBuddy)\s*\("
)
SWIFT_LIBRARY = re.compile(r"\.\s*(?:libraryDirectory|applicationSupportDirectory)\b")
SWIFT_USER_DOMAIN = re.compile(r"\.\s*userDomainMask\b")
PYTHON_STORE = re.compile(
    r"\blogs\s*\.\s*(?P<log>setup|log_dir)\s*\(|"
    r"\bmodel\s*\.\s*(?P<model>verify|fetch|model_dir)\s*\(|"
    r"\b(?P<function>load_model|run_node)\s*\("
)
PYTHON_HOME = re.compile(r"\b(?:Path\s*\.\s*home|(?:os\s*\.\s*path\s*\.\s*)?expanduser)\s*\(")
TS_HOME = re.compile(r"\b(?:homedir|userInfo)\s*\(")
HOME_ENV_NAME = r"(?:HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|XDG_CONFIG_HOME|XDG_DATA_HOME)"
HOME_ENV_VALUE = rf"""["']{HOME_ENV_NAME}["']"""
ENV_ACCESS = {
    "swift": re.compile(rf"\bProcessInfo\s*\.\s*processInfo\s*\.\s*environment\s*\[\s*{HOME_ENV_VALUE}"),
    "ts": re.compile(rf"\bprocess\s*\.\s*env\s*(?:\.\s*{HOME_ENV_NAME}\b|\[\s*{HOME_ENV_VALUE})"),
    "py": re.compile(rf"\bos\s*\.\s*(?:getenv\s*\(\s*|environ\s*(?:\[\s*|\.\s*get\s*\(\s*)){HOME_ENV_VALUE}"),
}
HINTS = {
    "standard-defaults": "inject a unique UserDefaults suite",
    "user-home": "inject a temporary directory instead of resolving the user's home",
    "user-library": "inject a temporary directory instead of looking up the user's Library",
    "literal-user-path": "use a temporary directory, or document an inert fixture",
    "production-store": "inject a private store or temporary path",
}


class Finding(NamedTuple):
    line: int
    column: int
    rule: str
    source: str


def test_language(path):
    directories = {part.lower() for part in path.parts[:-1]}
    in_tests = bool(directories & TEST_DIRS)
    if path.suffix == ".swift" and (in_tests or path.stem.lower().endswith(("test", "tests"))):
        return "swift"
    if path.suffix in JS_EXTENSIONS and (in_tests or TEST_NAME.search(path.stem)):
        return "ts"
    if path.suffix == ".py" and (in_tests or path.name.lower() == "conftest.py" or PYTHON_TEST_NAME.search(path.stem)):
        return "py"
    return None


def blank(text):
    return re.sub(r"[^\n]", " ", text)


def source_views(source, language):
    code = []
    uncommented = []
    literals = []
    offset = 0
    while match := LEXER[language].search(source, offset):
        start, end = match.span()
        code.append(source[offset:start])
        uncommented.append(source[offset:start])
        if match.lastgroup == "comment":
            if match[0] == "/*":
                depth = 1
                for marker in BLOCK_COMMENT.finditer(source, end):
                    if marker[0] == "*/":
                        depth -= 1
                    elif language == "swift":
                        depth += 1
                    if depth == 0:
                        end = marker.end()
                        break
                else:
                    end = len(source)
            uncommented.append(blank(source[start:end]))
        else:
            uncommented.append(source[start:end])
            literals.append((start, source[start:end]))
        code.append(blank(source[start:end]))
        offset = end
    code.append(source[offset:])
    uncommented.append(source[offset:])
    return "".join(code), "".join(uncommented), literals


def call_arguments(code, start):
    depth = 1
    top_level = []
    offset = start
    for marker in DELIMITER.finditer(code, start):
        if depth == 1:
            top_level.append(code[offset:marker.start()])
            top_level.append(marker[0] if marker[0] != ")" else "")
        depth += 1 if marker[0] in "({[" else -1
        if depth == 0:
            return marker.start(), "".join(top_level)
        if depth == 1:
            top_level.append(marker[0])
            offset = marker.end()
    return start, ""


def find_violations(source, language):
    code, uncommented, literals = source_views(source, language)
    matches = []
    for start, literal in literals:
        matches.extend((start + match.start(), "literal-user-path") for match in PATH_LITERAL.finditer(literal))
    matches.extend((m.start(), "user-home") for m in ENV_ACCESS[language].finditer(uncommented) if code[m.start()].strip())
    if language == "swift":
        for rule, pattern in SWIFT_DIRECT.items():
            matches.extend((m.start(), rule) for m in re.finditer(pattern, code))
        for match in SWIFT_CALL.finditer(code):
            name = match["member"] or match["function"]
            start = match.end()
            end, top_level = call_arguments(code, start)
            if name in {"url", "urls", "NSSearchPathForDirectoriesInDomains"}:
                if SWIFT_LIBRARY.search(code, start, end) and SWIFT_USER_DOMAIN.search(code, start, end):
                    matches.append((match.start(), "user-library"))
            else:
                label = {"RequestLog": "directory", "Eyes": "file"}.get(name, "defaults")
                if not re.search(rf"(?:^|,)\s*{label}\s*:", top_level):
                    rule = "production-store" if label != "defaults" else "standard-defaults"
                    matches.append((match.start(), rule))
    elif language == "py":
        matches.extend((m.start(), "user-home") for m in PYTHON_HOME.finditer(code))
        for match in PYTHON_STORE.finditer(code):
            _, args = call_arguments(code, match.end())
            if match["log"] == "setup":
                unsafe = not re.search(r"(?:^|,)\s*to_file\s*=\s*False\s*(?:,|$)", args)
            elif match["function"] == "run_node":
                unsafe = bool(re.search(r"(?:^|,)\s*voice\s*=\s*True\s*(?:,|$)", args))
            elif match["log"] == "log_dir" or match["model"] == "model_dir":
                unsafe = True
            else:
                unsafe = not args.strip() or bool(re.match(r"\s*(?:directory\s*=\s*)?None\b|\s*download\s*=", args))
            if unsafe:
                matches.append((match.start(), "production-store"))
    else:
        matches.extend((m.start(), "user-home") for m in TS_HOME.finditer(code))

    lines = source.splitlines()
    starts = [0, *(m.end() for m in re.finditer("\n", source))]
    for offset, rule in sorted(matches):
        line = bisect_right(starts, offset)
        yield Finding(line, offset - starts[line - 1] + 1, rule, lines[line - 1].strip())


def read_baseline(path):
    entries = {}
    for line, text in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not text.strip() or text.startswith("#"):
            continue
        fields = text.split("\t", 3)
        if len(fields) != 4 or fields[0] not in HINTS or not re.fullmatch(
            r"# (?:issue=[A-Z]+-\d+|owner=\S+): \S.*", fields[3]
        ) or not fields[1] or not fields[2]:
            raise ValueError(f"{BASELINE}:{line}: expected rule, path, source, and # issue=ID: reason or # owner=TEAM: reason")
        rule, file, source, reason = fields
        entries.setdefault((rule, file, source), []).append(reason[2:])
    return entries


def check(root, show_allowed):
    baseline = read_baseline(root / BASELINE)
    tracked = subprocess.run(
        ["git", "ls-files", "--cached", "-z"], cwd=root, check=True, capture_output=True
    ).stdout.decode("utf-8").split("\0")
    consumed = Counter()
    files = failures = 0
    for name in sorted(set(tracked)):
        path = PurePosixPath(name)
        if not (language := test_language(path)):
            continue
        try:
            source = (root / path).read_text(encoding="utf-8")
        except FileNotFoundError:
            continue
        files += 1
        for line, column, rule, sample in find_violations(source, language):
            key = rule, name, sample
            reasons = baseline.get(key, ())
            index = consumed[key]
            location = f"{name}:{line}:{column}: [{rule}]"
            if index < len(reasons):
                consumed[key] += 1
                if show_allowed:
                    print(f"{location} allowed ({reasons[index]})")
            else:
                print(f"{location} {HINTS[rule]}")
                failures += 1
    stale = sum(len(reasons) - consumed[key] for key, reasons in baseline.items())
    if stale:
        for (rule, name, sample), reasons in baseline.items():
            if consumed[rule, name, sample] < len(reasons):
                print(f"{BASELINE}: remove stale [{rule}] entry for {name}: {sample}")
    print(f"Test isolation: {files} files, {consumed.total()} allowed, {failures} new, {stale} stale.")
    return int(bool(failures or stale))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--show-allowed", action="store_true", help="print each baselined occurrence and its reason")
    args = parser.parse_args()
    try:
        return check(args.root.resolve(), args.show_allowed)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"Test isolation check could not run: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

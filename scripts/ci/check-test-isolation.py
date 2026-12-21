"""Reject known ways tests can use a real user's paths or preferences."""

import argparse
import ast
from bisect import bisect_right
from collections import Counter
from io import StringIO
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tokenize
from typing import NamedTuple


BASELINE = Path("scripts/ci/test-isolation-baseline.txt")
TEST_DIRS = {"test", "tests", "__tests__", "spec", "specs", "e2e"}
TEST_NAME = re.compile(r"(?:^|[._-])(?:tests?|spec|e2e)(?:[._-]|$)", re.IGNORECASE)
PYTHON_TEST_NAME = re.compile(r"^(?:tests?|spec|e2e)(?:[._-]|$)|[._-](?:tests?|spec|e2e)$", re.IGNORECASE)
JS_EXTENSIONS = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}

C_TOKENS = {
    "swift": re.compile(r'//[^\n]*|/\*|#*(?:"""|")|[(){}\[\]]'),
    "ts": re.compile(r"""//[^\n]*|/\*|["'\x60]|[(){}\[\]]"""),
}
PATH_LITERAL = re.compile(
    r"""~/|(?<![\w/])/(?:Users|home)/|\b[a-z]:[/\\]+Users[/\\]+(?=[^/\\>\r\n"'\x60]+(?:[/\\"'\x60]|$))""",
    re.IGNORECASE,
)
DELIMITER = re.compile(r"[(){}\[\]]")
CLOSE = {"(": ")", "[": "]", "{": "}"}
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


def source_views(source, language, starts):
    code = list(source)
    uncommented = list(source)
    literals = []

    def hide(start, end, *, literal=False, opening=False, comment=False):
        if start == end:
            return
        text = source[start:end]
        hidden = blank(text)
        code[start:end] = hidden
        if opening:
            code[start] = "@"
        if literal:
            literals.append((start, text))
        if comment:
            uncommented[start:end] = hidden

    def scan_code(offset, closing=None, depth=0):
        if depth > 64:
            raise ValueError("more than 64 nested string interpolations")
        brackets = [closing] if closing else []
        while match := C_TOKENS[language].search(source, offset):
            token = match[0]
            start, offset = match.span()
            if token == "/*":
                level = 1
                for marker in BLOCK_COMMENT.finditer(source, offset):
                    if marker[0] == "*/":
                        level -= 1
                    elif language == "swift":
                        level += 1
                    if level == 0:
                        offset = marker.end()
                        break
                else:
                    offset = len(source)
                hide(start, offset, comment=True)
            elif token.startswith("//"):
                hide(start, offset, comment=True)
            elif token[-1] in "\"'\x60":
                offset = scan_string(token, start, offset, depth)
            elif closing:
                if token in CLOSE:
                    brackets.append(CLOSE[token])
                elif token == brackets[-1]:
                    brackets.pop()
                    if not brackets:
                        return offset
        return len(source)

    def scan_string(opener, start, offset, depth):
        quote = opener.lstrip("#")
        hashes = opener[:-len(quote)]
        closer = quote + hashes
        escape = "\\" + hashes
        interpolation = escape + "(" if language == "swift" else "${" if quote == "\x60" else None
        markers = [closer, escape]
        if interpolation:
            markers.insert(0, interpolation)
        if quote not in {'"""', "\x60"}:
            markers.append("\n")
        pattern = re.compile("|".join(map(re.escape, markers)))
        segment = start
        while marker := pattern.search(source, offset):
            offset = marker.end()
            if marker[0] == closer or marker[0] == "\n":
                hide(segment, offset, literal=True, opening=segment == start)
                return offset
            if marker[0] == escape:
                offset += 1
            else:
                hide(segment, offset - 1, literal=True, opening=segment == start)
                segment = offset = scan_code(offset, CLOSE[marker[0][-1]], depth + 1)
        hide(segment, len(source), literal=True, opening=segment == start)
        return len(source)

    if language == "py":
        for token in tokenize.generate_tokens(StringIO(source).readline):
            kind = token.type
            if kind in {tokenize.COMMENT, tokenize.STRING, tokenize.FSTRING_START, tokenize.FSTRING_MIDDLE, tokenize.FSTRING_END}:
                row, column = token.start
                end_row, end_column = token.end
                hide(
                    starts[row - 1] + column, starts[end_row - 1] + end_column,
                    literal=kind in {tokenize.STRING, tokenize.FSTRING_MIDDLE},
                    opening=kind in {tokenize.STRING, tokenize.FSTRING_START},
                    comment=kind == tokenize.COMMENT,
                )
    else:
        scan_code(0)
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


def explicit_path(value):
    return value is not None and (not isinstance(value, ast.Constant) or bool(value.value))


def python_stores(source, lines, starts):
    for node in ast.walk(ast.parse(source)):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else ""
        base = func.value if isinstance(func, ast.Attribute) else None
        module = base.id if isinstance(base, ast.Name) else base.attr if isinstance(base, ast.Attribute) else ""
        keywords = {arg.arg: arg.value for arg in node.keywords}
        if module == "logs" and name in {"setup", "log_dir"}:
            to_file = keywords.get("to_file")
            stream_only = isinstance(to_file, ast.Constant) and to_file.value is False
            unsafe = name == "log_dir" or not (stream_only or explicit_path(keywords.get("directory")))
        elif name == "run_node":
            voice = keywords.get("voice")
            unsafe = (isinstance(voice, ast.Constant) and voice.value is True
                      and not explicit_path(keywords.get("model_directory")))
        elif (module == "model" and name in {"verify", "fetch", "model_dir"}) or name == "load_model":
            directory = keywords.get("directory")
            if directory is None and node.args and not isinstance(node.args[0], ast.Starred):
                directory = node.args[0]
            unsafe = name == "model_dir" or not explicit_path(directory)
        else:
            continue
        if unsafe:
            row = func.lineno - 1
            column = len(lines[row].encode("utf-8")[:func.col_offset].decode("utf-8"))
            yield starts[row] + column, "production-store"


def find_violations(source, language):
    lines = source.split("\n")
    starts = [0, *(m.end() for m in re.finditer("\n", source))]
    code, uncommented, literals = source_views(source, language, starts)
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
                labels = {
                    "RequestLog": (("directory", "production-store"),),
                    "Eyes": (("file", "production-store"), ("defaults", "standard-defaults")),
                }.get(name, (("defaults", "standard-defaults"),))
                for label, rule in labels:
                    if not re.search(rf"(?:^|,)\s*{label}\s*:", top_level):
                        matches.append((match.start(), rule))
    elif language == "py":
        matches.extend((m.start(), "user-home") for m in PYTHON_HOME.finditer(code))
        matches.extend(python_stores(source, lines, starts))
    else:
        matches.extend((m.start(), "user-home") for m in TS_HOME.finditer(code))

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
        if path.parts[:1] == ("vendor",) or not (language := test_language(path)):
            continue
        try:
            source = (root / path).read_text(encoding="utf-8")
        except FileNotFoundError:
            continue
        files += 1
        try:
            findings = list(find_violations(source, language))
        except (SyntaxError, tokenize.TokenError, ValueError) as error:
            raise ValueError(f"{name}: {error}") from error
        for line, column, rule, sample in findings:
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
    if sys.version_info < (3, 12):
        print("Test isolation requires Python 3.12 or newer.", file=sys.stderr)
        return 2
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

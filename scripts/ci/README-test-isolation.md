# Test isolation guard

From the repository root with Python 3.12 or newer, run:

```sh
python scripts/ci/check-test-isolation.py --show-allowed
python scripts/ci/test-test-isolation.py
```

The guard reads the working copies of Git-tracked Swift, JavaScript/TypeScript and Python
sources in `test`, `tests`, `__tests__`, `spec`, `specs` and `e2e` directories.
It also checks Swift filenames ending in `Test` or `Tests`; JavaScript/TypeScript filenames
with a `test`, `tests`, `spec` or `e2e` component separated by `.`, `_` or `-`;
and `conftest.py` or Python filenames with one of those components at the start
or end. Add a new test to Git before running the check locally.
Third-party sources vendored verbatim under `vendor/` are skipped: their tests
belong to the upstream project, and Remy changes them only through a reviewed
patch series.

Use a unique preferences suite and temporary directory, and inject them into
production helpers. When a path-shaped value is only fixture data, add an
allowance to `test-isolation-baseline.txt` with the exact rule, repo-relative
file and trimmed source line, followed by `# issue=ID: reason` or
`# owner=TEAM: reason`. Each entry permits one occurrence, even if its line
number moves. Remove allowances that no longer match. No file-wide or inline
exemptions are supported.

The scanner knows common APIs and a few production stores. Python uses its
standard-library tokenizer and AST. Swift and JavaScript use a bounded scanner
that reads code inside string interpolations but skips comments and inert
text; it is not a full parser. The check does not resolve aliases, follow calls
across files, or prove what a test can write at runtime.
Mac PR #305 handles the indirect BrainLink request log at its sink by using a
temporary folder in a test process. The static guard still flags direct
references to `RequestLog.shared` and use of its implicit directory.

**Runtime follow-up (not implemented here):** Have the Swift test launcher
set `HOME` and `TMPDIR` to a fresh directory before starting the test process.
Run a Foundation probe first and abort unless home and user Library lookups
resolve there. If standard preferences still use the signed-in account,
run the suite as a separate, disposable macOS test user. A temporary
`HOME` alone is not a Foundation preferences sandbox.

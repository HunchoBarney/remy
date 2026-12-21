# Remy patches to vendored T3 Code

`vendor/t3code` is upstream [pingdotgg/t3code](https://github.com/pingdotgg/t3code) at the tag in `vendor/t3code/UPSTREAM.md`, cut to the server's workspace closure, plus the patch series in `vendor/t3code-patches`, applied in file-name order. Nothing else in `vendor/t3code` may differ from upstream; CI (`code-server / vendor-check`) rebuilds the tree from the tag and the series and fails on any difference.

## Moving to a new upstream stable tag

```sh
node vendor/scripts/sync-t3code.mjs --tag vX.Y.Z
```

The script fetches the tag, cuts the same subset, and rebases the series from the old upstream commit onto the new one with git's three-way merge. It then rewrites `vendor/t3code` and the refreshed patch files. If a patch conflicts, it stops and leaves the rebase in a temporary directory to resolve. Only stable `vX.Y.Z` tags are accepted unless `--allow-prerelease` is passed.

To change a patch: make the change in a sync work tree (or in `vendor/t3code`), export it with `git format-patch --zero-commit --no-signature --no-stat`, put it in `vendor/t3code-patches` under the next number, describe it below, and run `--check`.

## Series

None yet. U1 vendors upstream as-is; the compliance patches (U2) are listed here as they land.

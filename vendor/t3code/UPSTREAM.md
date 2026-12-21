# Vendored upstream: T3 Code server

- Project: [pingdotgg/t3code](https://github.com/pingdotgg/t3code), MIT License, Copyright (c) 2026 T3 Tools Inc. See [LICENSE](LICENSE).
- Tag: `v0.1.17`
- Commit: `7d83e0cad934e53da313b1e4e410695d9706669d`
- Synced by `vendor/scripts/sync-t3code.mjs`; Remy's changes are the patch series in `vendor/t3code-patches`, described in `vendor/REMY-PATCHES.md`.

This directory is an unofficial, modified copy of part of the T3 Code source. Remy is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. T3 names and logos are T3 Tools' trademarks (see [TRADEMARK.md](TRADEMARK.md)); Remy does not use them as its branding.

Do not edit files here by hand: change or add a patch in `vendor/t3code-patches` and run the sync script.

## Included paths

Everything else in the upstream repository (the web, desktop and mobile apps, marketing, assets, the relay infrastructure and most scripts) is left out, as are `*.pem` test fixtures (a self-signed localhost key and certificate for T3's peer-pairing tests), which Remy's .gitignore keeps out of the repository.

- `.gitattributes`
- `.gitignore`
- `.pnpmfile.cjs`
- `LICENSE`
- `TRADEMARK.md`
- `apps/server`
- `infra/task-cache`
- `oxlint-plugin-t3code`
- `package.json`
- `packages/audio-cpp`
- `packages/contracts`
- `packages/effect-acp`
- `packages/effect-codex-app-server`
- `packages/issue-tracker-jira`
- `packages/issue-tracker-linear`
- `packages/provider-acp`
- `packages/provider-acp-registry`
- `packages/provider-core`
- `packages/provider-cursor`
- `packages/provider-fx`
- `packages/provider-kiro`
- `packages/provider-muse`
- `packages/provider-opencode`
- `packages/provider-pi`
- `packages/provider-testing`
- `packages/secret-provider-core`
- `packages/secret-provider-definitions`
- `packages/secret-provider-onepassword`
- `packages/shared`
- `packages/source-control-azure-devops`
- `packages/source-control-bitbucket`
- `packages/source-control-core`
- `packages/source-control-cursor-origin`
- `packages/source-control-definitions`
- `packages/source-control-forgejo`
- `packages/source-control-gitcafe`
- `packages/source-control-github`
- `packages/source-control-gitlab`
- `packages/source-control-tanstack-source`
- `packages/source-control-testing`
- `packages/ssh`
- `packages/tailscale`
- `patches`
- `pnpm-lock.yaml`
- `pnpm-workspace.yaml`
- `scripts/lib`
- `scripts/package.json`
- `tsconfig.base.json`
- `tsconfig.effect.json`
- `vite.config.ts`

## Patch series

None.

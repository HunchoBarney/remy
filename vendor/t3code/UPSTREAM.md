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

- `0001-Run-under-Remy-s-built-in-policy-Codex-only-approval.patch`
- `0002-Codex-managed-Sign-in-with-ChatGPT-only-in-a-private.patch`
- `0003-Claude-no-agent-SDK-driver-or-runner-SDK-not-bundled.patch`
- `0004-Telemetry-analytics-is-a-no-op-that-records-and-send.patch`
- `0005-Cloud-relay-no-build-time-relay-URL-or-cloud-public-.patch`
- `0006-Model-manifest-use-only-the-bundled-manifest-never-f.patch`
- `0007-Remote-open-targets-none-so-the-helper-never-probes-.patch`
- `0008-Brand-name-the-helper-Remy-to-OpenAI-MCP-peers-the-s.patch`
- `0009-Codex-sandbox-an-approval-required-run-s-remySandbox.patch`
- `0010-Entry-hidden-remy-adapter-runs-the-adapter-beside-th.patch`
- `0011-Tests-the-helper-always-runs-under-Remy-s-built-in-p.patch`
- `0012-Tests-Codex-never-resolves-to-the-person-s-own-.code.patch`
- `0013-Codex-permissions-refuse-every-turn-time-permission-.patch`
- `0014-Sign-in-URL-no-login_hint-or-id_token_hint-so-no-ide.patch`
- `0015-Entry-the-shipped-helper-runs-the-adapter-by-default.patch`
- `0016-Memory-the-helper-keeps-a-1-MiB-young-generation-ins.patch`
- `0017-Codex-commands-the-agent-s-own-PATH-comes-from-REMY_.patch`
- `0018-Agent-tools-a-task-can-use-only-the-T3-tools-Remy-s-.patch`
- `0019-Child-sandbox-a-run-started-by-a-task-keeps-the-task.patch`
- `0020-Sign-in-page-say-to-go-back-to-Remy-with-no-link-to-.patch`
- `0021-Fixed-PATH-T3-keeps-the-PATH-Remy-started-it-with.patch`
- `0022-Codex-plugins-off-so-Codex-never-updates-them-with-G.patch`
- `0023-Answers-live-mode-passes-on-what-Codex-writes-as-it-.patch`
- `0024-Codex-a-message-it-never-took-counts-as-dropped-not-r.patch`

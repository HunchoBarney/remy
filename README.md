# Remy

A personal agent across your devices.

[Jarvis Keys](jarvis-keys/README.md) is the Cloudflare Worker that handles hosted AI credentials, usage limits, and billing. It lives beside the brain, which calls it through a Cloudflare service binding.

CI only tests the Worker. For an approved production deploy, run `corepack pnpm run deploy` from `jarvis-keys/` on `main`, authenticated to the existing Cloudflare account. Keep the existing Worker and its bindings and secrets; do not create a replacement Worker.

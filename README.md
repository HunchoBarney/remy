# Remy

A personal agent across your devices.

[Jarvis Keys](jarvis-keys/README.md) is the Cloudflare Worker that handles hosted AI credentials, usage limits, and billing. It lives beside the brain, which calls it through a Cloudflare service binding.

This import restores CI only. Do not deploy the Worker from this repository’s `main`. Until a separate production cutover is reviewed and approved, any approved production deploy must use the explicitly approved billing-free source tree and the existing deploy runbook.

// Beside voice.test.mjs rather than inside it, so the two passes can run at the same time.
process.env.REMY_RIG_RECEIPTS = "on"
await import("./voice.test.mjs")

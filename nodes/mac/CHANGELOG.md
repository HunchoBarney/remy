# Remy for Mac changelog

## 0.1.3 — 2026-11-30

### What's new

- Home now has one continuous dither background. You can turn it off in Settings. (#267)
- Slack catch-up shows messages that need a reply or action. Web answers can show where they came from. (#281, #265)

### What's fixed

- Home no longer shows seams between panes. (#267)
- Remy can reopen a silent wake microphone and now measures response time from your last word. (#293)
- When the connection drops, Remy keeps track of requests and can retry starting voice once. The brain can do common Mac window actions in fewer steps when it recognizes the new app. (#286, #287, #295, #298)

### Known limits

- Wake recovery on AirPods still needs a check on a real Mac. Faster voice startup stays off until the follow-up fix is included. (#293, #296, #299)
- New server-backed features only appear once their brain updates are live. The new text-message consent behavior is not in this version. (#294, #297)

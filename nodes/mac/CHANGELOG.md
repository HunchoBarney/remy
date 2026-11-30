# Remy for Mac changelog

## 0.1.4 — 2026-11-30

### What's new

- Incoming mail can offer useful next steps, such as checking official travel rules, opening a bill, or preparing a reminder. Nothing is sent or paid automatically. (#261)
- If an app signs you out mid-request, Remy can offer **Finish it** after you sign back in. It only resumes when you choose it. (#283)
- Open an errand task to see a short answer with sources and a suggested next step. If the lookup fails, Remy offers a retry instead of keeping an empty answer. (#288, #307)

### What's fixed

- Home uses less GPU while idle. The approval border stops moving after two laps, and resting characters no longer redraw every frame. (#289)
- Fixed a timing bug that could start voice early while Remy was set to handle the request on your Mac. Early voice start is still off. (#299)
- Mac tests no longer write to your Remy request log. (#305)

### Known limits

- New mail, sign-in recovery, and errand actions need the matching server updates. An errand can still come back without an answer when Remy cannot verify a source. (#261, #283, #288, #307)
- Hands-free recovery on AirPods still needs a live check. (#293)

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

# Remy for Mac changelog

## 0.1.7 — 2026-11-30

### What's new

- When you ask Remy to type into a focused field in a web or Electron app, it checks that the full text appeared. If it can't verify the edit, it says so instead of telling you to “check the Mac.” It doesn't submit the text or try the same edit twice. (#328, #329; KAR-423)
- Ask Remy to open its own Home, Settings, or Chat. It checks that the requested view is visible before saying it opened. If it can't verify the view, it points you to the keyboard shortcut. (#330; KAR-424)
- **Retry** on a Gmail card that failed to load reloads just that email. A disconnected mailbox doesn't show Retry. (#334; KAR-364)
- Counts physical trackpad, mouse and keyboard touches during hands-free use, locally, with no content. Accuracy check pending. (#336; KAR-433)

### Known limits

- Verified typing and opening Remy's own views need the matching brain updates. Both still need an end-to-end check in the signed Mac app. (#328, #329, #330)
- After room noise, Remy may briefly restart the microphone; a wake said during that restart can be missed. (KAR-429)
- We haven't yet checked how often you'll be asked in normal use, whether minimize confirms the result in an Electron app, or a real Messages send from a signed build. (#297, KAR-417)
- In a multi-step request, Remy doesn't yet recheck every button after earlier steps change the screen. Review sensitive actions in the app. (#297, KAR-397)
- Unclear or delayed voice transcripts can still affect which confirmation is recognized. A Messages send can fail if the app refuses the selected chat and Remy can't read the message field. “Type this” can still miss if focus changes at the last moment. (#297, KAR-397)
- Moving an existing calendar event or closing a Todoist or Asana task can still ask for approval. Some login fields and iPhone chats can also ask for an extra confirmation or a tap. Use the app's own controls for purchases and account changes on iPhone and TV. (#294, #297, KAR-397)
- Review attachments before sending in Mail. Remy doesn't yet recheck the contents of attachments that keep the same name, and it can't always recheck the sender and attachments. (#297, KAR-397)

## 0.1.6 — 2026-11-30

### What's new

- Adds diagnostics for when the wake word doesn't confirm. Remy logs what reached the wake checker without saving audio. This doesn't change when Remy wakes. (#325, KAR-395)

### Known limits

- “Hey Remy” can still fail to wake Remy. Open Home to type a request or use **Talk to Remy** for that turn. (KAR-395)
- We haven't yet checked how often you'll be asked in normal use, whether minimize confirms the result in an Electron app, or a real Messages send from this signed build. (#297, KAR-417)
- In a multi-step request, Remy doesn't yet recheck every button after earlier steps change the screen. Review sensitive actions in the app. (#297, KAR-397)
- Unclear or delayed voice transcripts can still affect which confirmation is recognized. A Messages send can fail if the app refuses the selected chat and Remy can't read the message field. “Type this” can still miss if focus changes at the last moment. (#297, KAR-397)
- Moving an existing calendar event or closing a Todoist or Asana task can still ask for approval. Some login fields and iPhone chats can also ask for an extra confirmation or a tap. Use the app's own controls for purchases and account changes on iPhone and TV. (#294, #297, KAR-397)
- Review attachments before sending in Mail. Remy doesn't yet recheck the contents of attachments that keep the same name, and it can't always recheck the sender and attachments. (#297, KAR-397)

## 0.1.5 — 2026-11-30

### What's new

- When sending a text or email needs your approval, Remy asks once for that action and can take one spoken yes. Actions that need a tap still need a tap. (#294, #297)
- “Minimize” goes to the intended window, and “type this” goes to the field you're using. (#294, #297)

### What's fixed

- If a send or another write times out, Remy reports that it couldn't confirm the result and doesn't retry it. Check the app before trying again. (#294, #297)

### Known limits

- We haven't yet checked how often you'll be asked in normal use, whether minimize confirms the result in an Electron app, or a real Messages send from this signed build. (#297, KAR-417)
- In a multi-step request, Remy doesn't yet recheck every button after earlier steps change the screen. Review sensitive actions in the app. (#297, KAR-397)
- Unclear or delayed voice transcripts can still affect which confirmation is recognized. A Messages send can fail if the app refuses the selected chat and Remy can't read the message field. “Type this” can still miss if focus changes at the last moment. (#297, KAR-397)
- Moving an existing calendar event or closing a Todoist or Asana task can still ask for approval. Some login fields and iPhone chats can also ask for an extra confirmation or a tap. Use the app's own controls for purchases and account changes on iPhone and TV. (#294, #297, KAR-397)
- Review attachments before sending in Mail. Remy doesn't yet recheck the contents of attachments that keep the same name, and it can't always recheck the sender and attachments. (#297, KAR-397)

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

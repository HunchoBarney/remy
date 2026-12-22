# Remy for Mac changelog

## 0.2.1 — 2026-12-21

Remy for Mac 0.2.1 fixes what got in the way in 0.2.0 and brings talking back as a button. It needs the Brain from the same release.

### What's new

- **A typed yes** approves only the card you're looking at. If another card has taken its place, or Remy can't tell which one you mean, nothing runs and it asks for a tap. Forgetting something waits on a card too. (#495)
- **Code** gives a coding task only the tools Remy has approved, and Stop everything stops coding tasks as well. Choosing a folder Code can't use now says why, a declined ChatGPT sign-in can be started again, and Code says when a task could only read. (#488, #520, #560, #565, #586)
- **Talk to Remy** from the microphone in the chat box. It closes on a second press, after 20 seconds of quiet, or when you close the window. Nothing is approved by voice. (#495)
- **Home** lists your newest mail, with what needs an answer first. New mail shows within about a minute while you use Remy, and Home looks less often when you don't. Sections fill in as each app answers and keep their last good read when one fails. (#493, #508, #537, #547, #556, #559, #573, #576, #580)
- **Mail**: Gmail from a person opens with a reply box, and answered mail leaves the list. (#559)
- **Chat** shows each step with a Stop, draws lists and links, and names tools in plain words. A missing app can be connected under the answer. Requests past the limit wait their turn. (#541, #544, #549, #558, #582, #588, #595)
- **Connections**: a dropped connection no longer loses an answer, Remy reconnects as soon as the Mac wakes or is back online, and failed app connections say what to do. (#497, #557; KAR-544, KAR-558)

### Known limits

- Answers appear all at once. Showing them as they are written needs a jarvis-keys update. (#549)
- Code can read a project but not change it, and bots can't use connected apps.
- Hands-free voice, “Hey Remy” and Mac control stay off.
- Echo, interruption by ear and time to first sound were not measured on a Mac before this build.
- The Inbox doesn't say when mail couldn't be checked. Home does.
- This build isn't notarized. macOS asks you to confirm before opening a downloaded copy the first time.

## 0.2.0 — 2026-12-21

Remy for Mac 0.2.0 is the first App v2 build: Remy opens as one app window for your day, your notes and your code. Hands-free voice and Mac control are off in this build.

### What's new

- Remy opens in one normal app window with a Dock icon. Hands-free listening and controlling your Mac stay off, so nothing acts on your screen unless you ask in the window. (#444; KAR-556)
- **Home** opens where you left it and refreshes in place. Its Stream puts decisions waiting on you, your work and follow-ups in one line under the day strip. A slow or failed section shows **Retry** without blanking the rest. (#404, #431, #436, #450, #471, #473; KAR-521, KAR-525, KAR-541)
- **Chat** keeps your reading position, and Ask Remy suggestions stay drafts until you send them. (#439)
- **Notes & Memory**: write local Markdown notes in Remy, kept on this Mac beside the Memory graph of what Remy knows about you. (#446; KAR-557)
- **Calendar** separates today from browsing other days. When you type an event in plain words, Remy shows exactly what it will add before adding it. (#441, #447, #411; KAR-552)
- **Lists**: approvals, tasks without a date and search results stay reachable, and an Add that finishes after its timeout is counted once. (#442, #451; KAR-541, KAR-550)
- **Bots and Contacts**: start a bot from a template for work you want done, see follow-ups that are still waiting for a reply, and keep the people you work with in Contacts. (#448, #460, #467; KAR-558)
- **Connections**: Remy checks each app connection really works, shows reads it missed, and lets you remove one account at a time. First run has an Email step that scans Gmail and lets you pick what to watch. Mail shows useful updates and replies it isn't sure about for you to review. (#388, #435, #445, #449; KAR-439, KAR-544, KAR-376)
- **Code**: open a folder in Code and Remy works on its own copy of it, so you review its changes before they reach your files. Connect ChatGPT in the Engine menu to run Codex through the helper bundled inside Remy. Its questions can only be declined, and the helper starts only when Code opens or work needs it, and exits by itself when idle. You can also run your own Claude Code in a terminal inside Code. Quit and sign-out wait for Code to confirm it stopped. (#443, #453, #455, #456, #457, #458, #461, #462, #464, #470, #472, #475, #476, #477, #478, #480, #481; KAR-555)
- **Lighter in the background**: Home's motion pauses when its window is hidden, behind other windows or in the background, its background dither draws at 8 fps and rests after 30 s without input, and idle animations no longer wake the page. The helper for Code uses less memory. (#463, #465, #466, #468, #469, #474, #479, #481; JARA-397)

### Known limits

- Hands-free voice, “Hey Remy” and Mac control are off in this build and weren't the focus of its checks.
- Bot schedules are off: bots run when you start them, not at a daily time.
- WHOOP isn't connected in the app; its setup guide is for a personal, offline example only. (#418)
- **Open in Claude** is off until a run's attribution to you can be verified. (#477)
- Codex needs a ChatGPT sign-in, and Claude Code needs your own Claude Code installed.
- This build isn't notarized. macOS asks you to confirm before opening it the first time.

## 0.1.8 — 2026-12-13

### What's new

- “Go back” now checks that the original tab shows the previous page and that Forward points to the page you left. A new title or a different tab isn’t enough. If the shortcut might have gone through, Remy won’t press Back again. (#369, #425; KAR-496)
- Remy says an action is done only when a fresh read of what you asked about shows the result. Otherwise it tells you what it sees instead and doesn't repeat the action. “Show Home” opens Remy's own Home, not Apple's Home app. (#351, #381; KAR-435, KAR-424)
- “Scroll to the bottom” and “Scroll to the top” now check that the same pane reached the requested edge. Movement alone doesn’t count. If the scroll bar is briefly unreadable, Remy checks again without scrolling twice. When following the focused pane, it stops checking if focus leaves, even if it returns. (#423; KAR-435)
- Typing hands-free into web and Electron message boxes, such as Slack, Chrome pages and Capy, now lands the text and says done only after reading it back. If two tries leave a field unchanged, Remy doesn't type into that field again in the same request. (#374, #392; KAR-423)
- Remy stays signed in when the Keychain doesn't answer right away, for example just after the Mac wakes. App connections stay connected unless the provider ended them. A Keychain item that is there but can't be read no longer signs you out, and an unfinished sign-in that never worked isn't shown as a lost connection. (#378, #394; KAR-419)
- In Home, one press sends one action. Stop and Undo say so only after they're confirmed, Devices shows why a run is stuck, and runs that were cut off say why. Every failure you can reach names its cause and the fix, and a broken app connection shows once, as one card at the top of Home. (#383; KAR-501) Overlapping meetings in the day timeline sit side by side, up to three across, with the rest behind a **+N** you can open. (#382, #390, #397; KAR-502)
- When you keep talking after Remy starts acting, it waits for the rest of your sentence and sends the whole request once. Ending the session before then sends nothing. (#353; KAR-449)
- Remy waits for you to finish before sending what you said. Short commands keep today's timing. Dictation, or a request you keep adding to, waits for about 2 seconds of quiet, so a pause or a spoken correction no longer splits one request in two. A pause longer than 2 seconds still starts a new request, and saying Stop during the wait sends nothing. (#370; KAR-449)
- Home searches for TVs for up to 12 seconds. If the search finishes early with one TV, pairing starts once. If time runs out, you can still choose a TV already listed, even if it’s the only one. Remy ignores late results and replies from earlier attempts. If a code expires, Home offers **Try again** instead of starting another pairing. The time limit is for finding TVs, not connecting to them. (#368, #427; KAR-476)
- Accepting an Ask Remy request no longer clears a newer edit you typed in the meantime. (#366; KAR-449)
- When the Brain asks you a spoken question, such as which item to delete or which person to text, the Mac says it and only counts your answer if you give it after the question is spoken. This stays off until the Brain turns on clarification replies. (#375; KAR-449)
- After you connect your email, Home shows one line while Remy looks through your last 14 days of mail, with how many it has read and found. Home's lists no longer stop at a hidden limit. (#379; KAR-432)
- **Next up** in Home shows when to leave for your next in-person event, using Apple Maps and your Mac's approximate location only if Location is already allowed, and names who's in a meeting that starts soon. **To do** always shows the next three tasks. (#385; KAR-507)
- “Hey Remy” keeps listening while Remy checks a possible wake word and while it restarts the microphone, so a wake said in those moments isn't lost. If the microphone or wake engine fails to restart, Remy keeps **Listen** on and retries by itself instead of waiting for you to touch the Mac. (#377; KAR-505, KAR-429)
- When a Mac command is still running 1.2 seconds after you stop talking, or Live isn't connected yet, Remy plays a soft “Tink” once so you know it heard you. Turn it off with `defaults write com.karanvirkang.remy voice.quickAck -bool false`. (#384; KAR-506)
- Behind the `voice.earlyLive` setting, which is off by default, Remy can start Live when you pause on words the Mac won't run itself, so Live is ready sooner. It hands over only if the Mac doesn't handle the request, and it closes unused otherwise. (#396; KAR-506)
- A request made while Remy is reconnecting no longer waits out the full reconnect delay, and Home then reads **Retrying now…** instead of counting down the old delay. Remy logs each voice turn's timing from your last word, locally and without your words. (#384, #402; KAR-506, KAR-501)
- The local Mac pairing test now requires the Brain to confirm request receipts. This doesn’t turn receipts on for the normal Mac app. (#372; KAR-475)
- When several Remy agents work at once, each waits its turn at the keyboard and mouse instead of being refused. When the Mac receives Stop for a task, it skips that task’s queued step and waits for any step already underway to finish. (#380; KAR-197)
- Before Remy deletes something, it reads the one item the delete acts on, names it in the question, and holds your yes to that exact item. If it can't tell which single item that is, for example because several are selected, it's a list or folder, or you named a different one, it doesn't delete and asks you which one. (#389; KAR-455)
- Opening something by voice, such as “Open Issues”, ends as soon as Remy has checked the click landed, and Remy reads your memory and open windows at the same time. In local replay tests, these requests answered about a second sooner. This is a Brain change and takes effect when the Brain is deployed. (#405; KAR-523)
- You can text by voice in Messages again. Say “Text Harbor saying …”, answer Remy's spoken question, and Remy sends once. It says “Sent.” only after it reads exactly that new message back from Messages' own history. Otherwise it says it couldn't confirm the send and doesn't retry. Remy needs Full Disk Access to read Messages, and without it Remy tells you and doesn't send. (#371; KAR-479)
- When something important lands, such as a trip, a bill due within 48 hours or an invitation you haven't answered, Remy shows a notification even if Home was never opened. **Open** shows that item in Home. For items the Brain marks as worth saying, Remy can also say one short line out loud on the Mac, at most 3 a day, and only when you're idle, the screen is unlocked, no other app is using the microphone, Focus is off and it's not between 10 pm and 8 am. Ask “What should I know?” to hear the top items. Remy asks for notification permission the first time it has something to show. **Settings → When something important lands** has Notify me, Say it out loud and Quiet at night. (#386; KAR-500)
- The Brain now logs each request's timing without its content, so its speed can be measured after the 0.1.8 deploy. This is a Brain change. (#408; KAR-523)
- “Clean up my Gmail” now scans your whole inbox in seconds and asks one grouped question that names the biggest senders and what it leaves alone: mail from people, starred and important mail, and the rest of Primary. A yes archives the clutter (it never deletes), and Undo works from the run card or from Activity. Home offers the cleanup at most once a week when there are at least 100 such emails. This is a Brain and Home change. (#400; KAR-200, KAR-328)
- When request receipts are on, a spoken request can go to the Brain together with its receipt in one step instead of waiting for a round trip first. This applies to voice requests only; typed requests and spoken clarification answers still reserve first. It stays dormant in this build, because receipts are off by default and the Brain must also agree to it. (#401; KAR-512)
- Travel, event, appointment and bill emails now show as typed cards in Home. A trip becomes one card covering its flights, hotel, car and confirmations. **Add N items** puts the checked steps on your calendar and in Reminders in one go, skips anything that's already there, and reads each new item back before saying it was added. Undo takes back exactly what the card added, for 24 hours. (#393; KAR-376, KAR-319)
- With the Brain update, stopping a pending send by its original task closes that approval, including after a reconnect. Stop can’t recall an already dispatched message. (#414; KAR-531)
- With the matching Brain update, “Stop the table, not the desk” stops the table task and leaves the desk task running. A clear “no” to a pending send closes that question even when all task slots are full. You need a new request to send it. (#417; KAR-534)
- If Stop and “yes” overlap, the updated Brain keeps Stop tied to the original send until it hands the message off. If you stop a send to one person on a shared message, Remy holds back that whole message rather than changing the recipient list. Separately approved sends stay independent. (#428; KAR-537)
- If a spoken “yes” isn’t tied to a specific question, your Mac no longer saves it to send or repeat when it reconnects. (#415; KAR-532)
- For spoken approvals handled by the Brain, “yes” applies only to the one question open on this Mac when you started answering. If the question changes, expires or belongs to another device, the answer doesn’t carry over. This doesn’t change the Mac’s own Messages confirmation. (#416; KAR-532)
- Stop now catches a task whose first action is already waiting on your Mac but hasn’t started yet, whether you stop one task or all of them. (#420; KAR-535)
- When Remy sends several actions to a background window, clicks and key presses written in shorthand no longer ask to use the foreground. An app can refuse the action instead of taking focus. (#422; KAR-535)
- Asking for a specific window no longer lets one Remy task use an app another task is using. If a later step or check names only a window title without identifying the app, Remy can refuse the sequence before it ties up the app. (#424; KAR-535)
- If a sequence needs a fresh look at a button, your Mac stops it before the first step. With the matching Brain update, Remy can handle some of these requests one click at a time, checking the exact button in the original window before each click. If Remy asks about a click, your “yes” approves only that step, not the rest of the sequence. (#426; KAR-397)
- If typing into a background window fails, Remy no longer replaces your clipboard and presses Command-V to try again. If it can’t verify an edit, it stops rather than risk typing twice. (#421; KAR-536)
- Fixes a timing problem in the app-connection tests that failed on slower Macs. (#373; KAR-499)
- Fixes a build failure with Xcode 26.3. (#395)
- Fixes voice-timing tests that failed when the Mac was busy. (#406, #407; KAR-471)
- Updates `cross-spawn` and `image-size` in the Home and disk image build tools. (#360, #364; KAR-486)
- Checks scratch-form results independently and limits observation to the test windows. (#359, #367; KAR-434)
- Moves the pupil detection test off the main thread and makes the notification and Messages tests less sensitive to time zones and load. (#399, #410)

### Known limits

- None of these changes has been checked yet in the signed app with the real microphone.
- TV setup has been tested with simulated devices, not a live Insignia Fire TV. (#427; KAR-476)
- Until the matching Brain update is live, a spoken Stop can target the wrong task when names overlap. If Stop and an approval overlap, check the sending app before trying again. A message already handed off may still go out. (#380, #414, #417, #428)
- Retrying an unapproved click on a busy Mac could itself take action. If Stop could apply and Remy can’t tell what the click would do, it says “I didn’t retry the action. I couldn’t confirm what it would do.” A late “yes” won’t retry it. This confirms neither success nor cancellation. (#428; KAR-537)
- If Stop could apply to the next send and Remy can’t verify its recipient, it holds back that send and any steps that depend on it. Name the recipient or group in a new request. An earlier “yes” won’t approve it. (#428; KAR-537)
- With request receipts enabled, Remy can reject a valid new approval for a Messages send after a Mail send. Receipts are off by default. (KAR-539)
- Stop can’t recall input once Remy has sent it to the Mac’s input driver. Typing in the frontmost app can still use your clipboard. We haven’t yet verified on a live Mac that you can use the trackpad and copy text uninterrupted while Remy works in another window. (#420, #421, #422, #424; KAR-535, KAR-536)
- The new approval check needs both Mac 0.1.8 and the updated Brain. Until your Mac connects to that Brain, it refuses spoken approvals it can’t verify. Ordinary voice requests still work. Older Macs keep their previous behavior. This doesn’t change approvals handled locally in Messages. (#416; KAR-532)
- In Messages, a yes said just before Remy's question reaches the Mac can still count as approval. This happens when Live delivers that yes a few seconds late and a short sound (up to about 1.5 s) follows the question. A real Messages send hasn't been checked yet. (#371; KAR-479)
- Remy reads Focus from a system file that needs Full Disk Access. Without it, Remy never speaks a heads-up, though notifications still follow Focus. Alerts and spoken items also need the 0.1.8 Brain deploy. (#386; KAR-500)
- **Move & Open** from a quarantined, unnotarized download after **Open Anyway** hasn't been checked end to end. (KAR-343)
- If an app doesn’t share its history, Back may work without confirmation. Check the page instead of repeating the command. (#425; KAR-496)
- A multi-step request can stop unfinished if Remy can’t identify the next button. Until the matching Brain update is live, an older Brain can say “done” after the Mac declined the sequence. Check the result in the app rather than repeating a click that may have worked. (#297, #426; KAR-397)
- Moving an existing calendar event or closing a Todoist or Asana task can still ask for approval. Some login fields and iPhone chats can also ask for an extra confirmation or a tap. Use the app's own controls for purchases and account changes on iPhone and TV. (#294, #297, KAR-397)
- Review attachments before sending in Mail. Remy doesn't yet recheck the contents of attachments that keep the same name, and it can't always recheck the sender and attachments. (#297, KAR-397)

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

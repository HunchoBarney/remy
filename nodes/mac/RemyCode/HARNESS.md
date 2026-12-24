# The coding harness, Swift side

Off for everyone. `defaults write <bundle id> code.harness -bool true` turns it on for one Mac; the host reads it when Code attaches. Off, the helper starts as before and `CodeSessions` runs unchanged. The contract is [HARNESS.md](../CodeServer/HARNESS.md).

- `HarnessSessions` is the actor behind the page: tasks, children, messages, questions, changes, tests, pull requests and terminals. `HarnessActions` holds the page's commands, `HarnessStops` everything about stopping, `HarnessStarts` what he sent and the helper hasn't answered, and `HarnessGitHub` the GitHub connection.
- `HarnessClient` has one typed call per request and decodes every event. A reply it can't read fails that request as unconfirmed; news it can't read is dropped.
- `HarnessStore` keeps `harness.json` beside the old `sessions.json`: folders, modes and task ids. Titles and conversations stay with the helper and are read back from it. His words are there only from the moment he sends them until they are safe with the helper, or while they wait for him because it refused them. The file is readable only by him.
- `HarnessSnapshot` is what the page sees, sent whole on `refresh` and otherwise as only what changed.

**Repeats.** Each action has one command id. If the link breaks or goes quiet before a reply, the request runs once more on the next helper with the same id. After an error, which means nothing happened, a new try gets a new id. A message to a task is asked for until there is a clear answer (`insist`): a helper that said nothing may have it, so it goes on showing as waiting or starting, where he can take it back or stop it. A new task that two helpers said nothing about ends as not confirmed. The page never gives up on a request by itself: only Swift knows whether it was done. Taking back a waiting message has no id: when the repeat gets a no, the first one may have taken it back, or the message ran meanwhile. A list without it proves neither, so he is told that it isn't confirmed, and the message no longer shows as waiting.

**Restarts.** A new helper opens every saved project and lists its tasks, and that list decides what is running. A list that was cut off (`more`) is followed by one for each project, and a task missing from a project's cut-off list counts as neither ended nor deleted. If a helper dies with tasks running, up to three new ones are started; an idle exit starts none until there is a need.

Until the first list is in, a task that was at work when Remy closed shows as starting, not as stopped, and doesn't count as at work.

**What he sent just before Remy closed.** A new task or message is saved before it is sent (`HarnessStore.Start`). A message is dropped once the helper has answered, a new task once it has its folder or is over, since a helper that ends before that may undo it. The next launch shows it at once and, once there is a helper, sends it again with the same command id, so the helper answers with the task it has instead of making a second one. The list names the command that made each task (`commandId`), which ties one to his even when its answer was lost. If the task in an answer isn't in the helper's complete list, it is over, maybe because he stopped it, and he is asked to start it again. Nothing he sent ever gets a new command id by itself. Nothing is sent before Code is opened, since that is what starts the helper.

These aren't sent. His words stay in the task with the reason until he goes on or forgets it, and nothing tries again by itself:

- What the helper refused, or whose project is gone, also when Remy was open then. A message that would have waited goes back to the text box instead. In a task the helper doesn't know any more (`stale`) nothing is kept.
- A new task whose folder is another project now. The project is saved with it (`projectId`) and compared before every send. A task the helper already has from then is followed instead.
- What he sent more than 6 days ago, since the helper surely knows a command again for 7 days only.

If it can't be saved, it isn't sent, and he is told. Whether another ChatGPT account is connected by now isn't checked: the helper reports a label for the plan, not who it is.

**What he stopped before it was answered.** The helper may have it, and would go on with it after a restart. So Stop, Stop everything, forgetting the task and taking a message back save its command as revoked before anything is asked, and `turn.revoke` has the helper stop it, or refuse it should it still come. That includes messages into the turn he stops. A command is dropped from the file only once the helper said yes, and until then the Stop isn't confirmed. A new helper gets all of them right after `hello`, before it lists its tasks and before anything saved is sent, because it goes on with what was left once it has answered that list. One that doesn't answer is ended. With no helper running, Stop on a task and Stop everything say yes as soon as that is saved. A helper that says it can't confirm them has still noted them all, so Code goes on; Stop everything says no, and the next Stop or the next helper asks again.

**The file has to agree.** What is over counts here at once, also when `harness.json` can't be written. But the next launch sends again what the file has. So a Stop, forgetting and taking back aren't confirmed while the file still has something of the task that is over by now (`wouldRepeat`). Saving is tried again every 2 seconds, and a Stop that waited only for that then settles by itself. For a refusal there is another way: each start that may be sent has an empty file in `unsent/`, which goes with the refusal, as deleting works on a full disk too. A start without it is shown and not sent.

**His words.** The engine's conversation has a message only once its turn began, and never when he stopped it before. So `Live.said` keeps what he said in the turn at hand, and a conversation read back gets it added when it isn't there (`unread`). An earlier turn may have said the very same, so only what was said since the turn before ended counts. When he stops a task before the agent had his words, and messages wait behind it, the helper keeps the task for those. His words then stay in `harness.json`, only to be shown (`keepShown`), until he goes on or forgets the task. So does its card, also once the helper has dropped the task because nothing waits behind it any more.

**Projects.** A project is its repository, so branches, `gh pr create` and subfolders never make another one. `sessions.json` is only ever read: its projects move over, one per repository, and its private-copy tasks open and compare but can't be continued or forgotten.

**GitHub.** `GitHubTokens` is what the app implements with the Brain. A token goes from it to the helper and is not kept, saved or logged here; it must name the host and repository that were asked for. Signing out of GitHub makes the helper forget every token.

When GitHub never confirmed a sign-out and Remy can't check it, `github.unconfirmed` is true, and the page can offer "I removed it on GitHub" (`gitHubRemoved`). It sends back the `unconfirmedId` of the warning on screen, which goes to the Brain unchanged, so a warning that took its place meanwhile stays. Nothing else sends that.

**Merging.** `merge` names the pull request (`number` and `url`), base and commit he said yes to. If any of them changed, or none is shown, nothing is merged and the page gets what it is now. Comments belong to the pull request they were read for: another one clears them, and news on the same one reads them again.

`GitHubRelay` is that connection over the Brain's socket. The Mac offers `github.v1` only with the harness on, and asks nothing until the Brain lists `github.app`. `BrainLink` hands it every GitHub frame before anything else, so none reaches the page.

**The window.** Closing Home detaches the page and tasks go on; the next window for the same account shows them. While any task or test run is at work, `CodingTasksItem` shows it in the menu bar, with a way to stop it. Quit, sign-out and removal stop everything first, as before.

**A message put back.** When the helper couldn't begin with a message, or crashed before the agent had it, `turn.waits` names the turn it has now. Its words leave the conversation and show as waiting at once (`putBack`), so he doesn't type them again.

**Stop.** Stop on a task ends its turn and the agents that turn started (`turn.stop`), and holds what is queued behind it. An agent has no Stop or message box of its own. `stopAll`, for Stop everything and the menu bar, ends every task with its queue and children (`thread.stop`) and any test run. Until a helper has listed the tasks since launch, only it knows what waits behind them, so with any task there `stopAll` starts it and reads that list first. Without the list it says no. What waits in projects off the list, or behind the newest 1,000 tasks, isn't shown here, so the helper ends that itself with `runner.stop`, and its no makes Stop everything say no. With no helper running, the next one hears it before anything else. A project can't be removed while a message to it has no answer yet, as it would run there unseen.

One rule settles every Stop (`HarnessStops`). Each turn, waiting message, agent's run and test run takes the next number of one count as it begins, and so does each Stop. A Stop writes down what is there when he presses it. Before it asks, and before it believes an answer, it looks whether that is still what the task does and whether a later Stop has taken over; if not, it leaves the newer work and the newer result alone. The number never goes back.

A request whose answer never came, because the helper took too long or ended, is sent once more (`act`). With a command id that is safe. Stopping a turn has none, and neither has watching a pull request. These look again before every send, once there is a helper to send to. When something new began, or he chose again, nothing is sent; for a Stop, the helper's `thread.list` then says what is left of what he pressed it for.

What deletes something is never sent twice (`takeAway`): removing a task's folder, with or without `discard`, and forgetting a task. When its answer is lost, `thread.list` for all projects says whether the folder or the task is gone. If so it is done. If not, or if nobody can say, he is told that it isn't confirmed and the task stays as it is.

Only a yes from the helper, or the helper's own end, confirms a Stop: a turn can end while agents it started still work. Until then the task counts as at work in the menu bar and for Stop everything, and after a no it shows "Stop not confirmed." unless something newer runs. `stopAll` is true only when nothing at all is left at work.

**Approvals.** A command that leaves the sandbox asks once, in the page. `HarnessSessions` has no way to open a panel of its own; the older mode still asks in one.

**Size.** Six streaming tasks of 100 steps are a 586 KB snapshot. Sent whole 25 times a second that is over 14 MB; as updates it is about 27 KB (`sixStreamingTasksOfAHundredStepsSendOnlyWhatIsNew`). The eight conversations opened last stay in memory.

**Tests.** `swift test` needs no helper: an in-memory one plays the contract, and one test talks to a real child process. With `nodes/mac/CodeServer` built, `REMY_REAL_HELPER="$(node Tests/real-helper.mjs)" swift test --no-parallel --filter RealHelper` runs the same client against the real helper and T3, with a stand-in for Codex. That takes about ten minutes; side by side they time out. Several close Remy at different moments after it sent something, killed or quit, and one stops the task before the helper is back. One of them takes a pull request from commit to merge with `Tests/github-stand-in.mjs` as GitHub. CI has no built helper beside Swift, so these run by hand.

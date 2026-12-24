# T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) runs your coding agents in threads. Memoir works in all of them, and links your notes to the threads they came from.

## Set up

Run `memoir setup`, then restart T3 Code. There is nothing to add in T3 Code: it starts Claude Code, Codex, Grok Build or Antigravity, and they load Memoir from their own settings.

## Use it

1. In any thread, ask: `Save a Memoir handoff for this project.`
2. Start a thread with another agent and ask: `Pick up where I left off, using my Memoir handoff.`

The note keeps the id of the thread it was saved in, as `t3_thread`. The next agent gets the short handoff first. If it needs more, it can open the full thread with T3 Code's own `t3_thread_read` tool. Memoir never copies or reads your threads.

Threads that run in their own git worktree share the project's notes with the main checkout.

## From the Memoir page

Home shows two buttons on your latest handoff when T3 Code is set up on this computer:

- **Continue in T3 Code** opens a new draft that picks up the handoff. T3 Code never sends it for you.
- **Open thread** opens the thread the handoff was saved in. It shows only for notes saved from T3 Code with Memoir 0.5.0 or newer.

If you moved T3 Code's data folder, set `T3CODE_HOME` before you start `memoir ui`.

## Agents outside T3 Code

An agent in your own terminal can read your T3 Code threads too, through T3 Code's connection for other apps. In T3 Code, open the command palette and choose **Use T3 Code in another app (MCP)**. **Read only** is enough to open threads.

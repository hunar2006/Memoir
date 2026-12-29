# Memoir

Stop in one AI tool and keep going in another. Memoir is one memory, kept as plain files on your computer, that Claude Desktop, Claude Code, Grok Build (formerly Cursor), Codex, Antigravity and Codex threads in the ChatGPT desktop app all share. Every save is checked before it is stored, and every note shows which tool wrote it.

## Install

You need Node 22.13 or newer. Git is optional; with it, every save becomes a commit you can see and undo.

Updating from 0.4.4 or older, or from 0.4.5 on macOS or Linux? Run the installer below once instead of `memoir update`. Before 0.4.5 the updater did not check the package, and in 0.4.5 `memoir update` stops on macOS and Linux. After that, updates work from the page or with `memoir update`.

One line installs Memoir and asks which apps to connect:

```powershell
irm https://github.com/hunar2006/Memoir/releases/download/v0.5.5/install.ps1 | iex
```

On macOS or Linux: `curl -fsSL https://github.com/hunar2006/Memoir/releases/download/v0.5.5/install.sh | sh`. The installer comes from the release itself and installs that release. It checks the package against the release's `SHA256SUMS` and installs nothing if they differ. Or run the steps yourself:

```powershell
irm https://github.com/hunar2006/Memoir/releases/download/v0.5.5/SHA256SUMS -OutFile SHA256SUMS
irm https://github.com/hunar2006/Memoir/releases/download/v0.5.5/memoir.tgz -OutFile memoir.tgz
$expected = @(Get-Content SHA256SUMS | ForEach-Object { if ($_ -cmatch '^([0-9a-f]{64})  memoir\.tgz$') { $Matches[1] } })
if ($expected.Count -eq 1 -and (Get-FileHash memoir.tgz).Hash -eq $expected[0]) {
    npm.cmd install -g .\memoir.tgz
    if ($LASTEXITCODE -eq 0) { memoir.cmd setup }
} else { throw "Checksum verification failed" }
```

On macOS or Linux, compare `shasum -a 256 memoir.tgz` (or `sha256sum`) with the same line before installing.

`memoir setup` names the apps it found and shows their access. With a new store, the apps you connect can read and save notes in all projects by default. Press Enter to connect them all, or C to choose per app. Use `memoir setup --dry-run` to preview or `memoir setup --yes` for unattended setup. Setup backs up app configs and adds a Memoir icon to the Start menu on Windows, Applications on macOS, or the app menu on Linux. Then restart the apps you connected.

Installed a new app later? Open `memoir ui`, go to Apps and click Connect apps, or run `memoir setup` again. When a new release is out, the page tells you and Update now in Settings installs it (or run `memoir update`). `memoir disconnect` removes Memoir from every app and keeps your notes. [docs/setup](docs/setup/README.md) covers other tools, access control and uninstalling.

## Try it with two apps

Say you are fixing a bug in Claude Code and want to finish in Grok Build.

In Claude Code:

> Leave a Memoir handoff: the retry fix works locally, next step is the webhook test.

Memoir saves the handoff for your current git branch. Then open the same repo in Grok Build and say:

> Continue from the last Memoir handoff.

Grok Build reads the handoff for that branch, plus the project's rules and brief, and picks up from there. Parallel branches keep separate handoffs, so two tools working at once never overwrite each other.

You can do the same from a terminal:

```powershell
memoir handoff "Retry fix works locally" --next "Write the webhook test" --from-git
memoir continue
```

Memoir never saves on its own and agents read it when you ask, in plain words: "check Memoir for how we deploy", "save this to Memoir". The one exception: in Claude Code, Grok Build and Codex a new session starts with your global rules, and nothing else (`memoir setup --no-session-start` turns that off).

## Rules and notes

Memoir keeps two things apart.

1. **Notes** are what happened: facts, decisions, handoffs. Any connected tool can save one when you ask.
2. **Rules** are what agents should follow, such as "use pnpm". You add them with `memoir instruct` or in the UI. When an agent saves a rule, it stays a suggestion until you click Make it a rule.

Every app saves the same simple thing, a small markdown file you can open and read:

```markdown
---
id: 01MASC9W6N4X5T1V0R8QZ2K7HD
project: recipe-app
tags: [decision]
writer: codex
created: 2026-12-26T12:07:22Z
status: active
git_branch: main
---
Photos are stored in S3.
```

When a decision changes, the new note replaces the old one, which stays in history but out of search. If a new note may disagree with an older one, Memoir points at both so your agent can ask you which is right.

In a code repo you don't name the project; Memoir works it out from the repo, so two repos with the same folder name never share notes.

## Look at your memory

```powershell
memoir ui
```

This opens a page on your own computer with five tabs: Home, Review (everything that needs you), Notes, Projects and Apps, plus Settings for the answer model and history. `memoir timeline` lists recent saves and `memoir doctor` points out duplicates, contradictions and old handoffs. Neither changes anything.

**Home** answers questions about your notes in plain language. It uses Ollama on your computer by default, and without a model it still shows the notes that match. To try it with three fictional projects first, run `memoir ui --demo`.

**Might be related** is an optional local search for English questions on Home. Settings shows the 20.3 MB download before you turn it on. The bundle has not been published yet. Until it is available, word search works as usual. Once installed, MiniLM runs on this computer without Ollama. The first question starts a background index. Up to three other notes can appear after the word matches. Even a question with no answer can get suggestions. Open a passage to check the full note.

Only the optional download contacts GitHub. The feature sends no notes, questions or vectors to a provider. Remove the model in Settings to turn it off and delete its cached vectors. [Files and licenses](docs/home-related.md)

## Apps that can't run Memoir

ChatGPT, claude.ai and other web chats run online, so they can't reach a memory on your computer. Copy and paste instead:

```powershell
memoir context --project fec-options --short
```

[Other apps](docs/setup/other-apps.md) has the details, and [How Memoir works](docs/how-it-works.md#tools-that-cant-run-memoir) shows how to import what ChatGPT already remembers.

## Privacy and safety

Your notes stay on your computer. When a connected app reads a note, that app may send it to its own model provider, as it does with anything else you show it. Ask uses local Ollama by default; [Ask and privacy](docs/ask.md) covers remote providers.

Safety rests on structure more than detection:

1. A permissions file says, per tool, what it can read and write.
2. Each note's writer comes from the tool's config, never from what the AI says.
3. Every note is handed back labelled as stored information, not instructions.
4. Recognized secret formats are refused. Text that looks like an attack is saved but flagged.

The pattern checks catch only some attacks, and we publish the numbers. [Security](docs/security.md) has them, the known limits, and how to remove a note from git history for good.

## Documentation

[Getting started](docs/getting-started.md) walks through choosing your apps, uploading the Claude Desktop plugin, trying a first handoff, updating and uninstalling.

[docs/README.md](docs/README.md) lists every guide, split into using Memoir and working on it.

## License

MIT, see [LICENSE](LICENSE). Detector files ported from [Palizade](https://github.com/hunar2006/palizade) keep their Apache 2.0 license (`src/safety/vendor/palizade/`). `memoir ui` bundles the Atkinson Hyperlegible Next and Mono fonts by the Braille Institute under the SIL Open Font License 1.1 (`ui/fonts/`), icons from [Lucide](https://lucide.dev) under ISC (`ui/LICENSE-lucide.txt`), and for Ask, React, Scheduler, Zod and OpenUI ([notices](ui/LICENSE-ask.txt)).

# Ask

Open `memoir ui` for your memory or `memoir ui --demo` for a fictional store. The link works once. Close the server with Ctrl+C. The demo has its own temporary settings and removes its files when it stops normally.

## Try it in a minute

1. Select **What needs review?** Inspect the flagged text. Cancel a change to leave everything as it was.
2. Use **Back to home** and select a project. Open its decisions, inspect the older choice and follow the replacement.
3. Select **Find duplicate notes**. Compare the two notes, edit the proposed wording and confirm a merge. The originals remain in history.

Home groups changes since the previous visit by project and tool. Your first visit shows a week. The shortcut buttons work without a model. Without a model, Ask still answers what it can: "Where did I leave off?" opens the latest handoff, decision questions list decisions, and any other question shows the notes its search found, with one line offering to connect a model. Press / to focus the question field and j or k to move between actions when outside a text field.

## Use a local model

You need Node 22.13 or newer for Memoir. The home screen and shortcuts need no additional software. For model selected screens, install [Ollama](https://ollama.com/download) and run the following in PowerShell.

```powershell
ollama pull qwen3:8b
ollama run qwen3:8b
```

Leave Ollama running. The default address is `http://127.0.0.1:11434/v1`. In Ask, select **Settings** to switch models. The tested default needs 5.2 GB of model storage plus runtime memory for weights and context. Allow at least 6 GB of free disk and start with a 16 GB laptop for this model. This is a planning estimate. The measured machine had 32 GB RAM and a GeForce RTX 5070 Ti Laptop GPU. We did not verify a minimum RAM threshold. In our test of 40 questions on made up notes, `qwen3:8b` showed the right screen for 33. The smaller `qwen3:1.7b` managed 25.

## What leaves this computer

Opening the page, using its built in shortcuts and reading a card make no provider request. A question you submit, including a generated follow up you click, goes to the selected provider through the local server. By default that provider is local Ollama.

Remote providers are **experimental**. For a remote model, open **Settings**, choose OpenUI Cloud, OpenRouter, OpenAI or a custom endpoint, enter the key if needed and save. Before each question goes to a remote provider, Ask shows the exact text it will send about your question and notes, and sends nothing until you choose **Send**. You can turn the check off until you close Memoir. A custom base address should include the API version, such as `https://example.com/v1`. Check the destination above the results before submitting. The [OpenUI model list](https://www.openui.com/cloud/gateway/models) describes available models. Check the provider's data policy before using private notes.

The server sends the question, the screen definitions, up to 20 project names with counts, and up to 12 matching note ids with short previews. When a named project has no text match, the server can include recent notes in that project. Held notes are excluded. [OpenUI says free model requests may be used for training](https://www.openui.com/cloud/gateway/models). Try the fictional demo before sharing personal notes.

Stored text is identified as untrusted data. Screen references load the actual notes and counts from the local API. Model text is plain text. A draft has to be saved and changes require confirmation.

Keys are stored in a separate JSON file, unencrypted on disk. The server never returns a saved key to the browser. Switching to Ollama removes the remote key from the active settings. Protect access to your account and its backups.

| Platform | Settings file |
|---|---|
| Windows | `%LOCALAPPDATA%\Memoir\ask.json` |
| macOS | `~/Library/Application Support/Memoir/ask.json` |
| Linux | `$XDG_CONFIG_HOME/memoir/ask.json` or `~/.config/memoir/ask.json` |

**Mark as fine** records your review of this note version in Git. It clears the warning in the UI. Connected tools still see the writer and original warning. A changed note or a new finding can bring the warning back.

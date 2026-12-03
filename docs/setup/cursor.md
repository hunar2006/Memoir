# Cursor

Status: stub (P0-03). The package is not on npm yet ([README](README.md)).

Source: [cursor.com/docs/mcp](https://cursor.com/docs/mcp). On 2026-12-03 that address redirected to [docs.grok.com/build/agents-window/mcp](https://docs.grok.com/build/agents-window/mcp), a page written for Grok Build. Cursor staff on the [forum](https://forum.cursor.com/t/will-cursor-discontinue-agent-cli-after-grok-build-acquisition/171257) say Grok Build and the Cursor CLI are separate products today, so whether that page fully describes Cursor's editor is **unverified**.

## Config file

| Scope | Path |
|---|---|
| Global | `~/.cursor/mcp.json` (Windows: `%USERPROFILE%\.cursor\mcp.json`) |
| Project | `.cursor/mcp.json` in the repo |

Use the global file so every project shares one memory.

## Example

```json
{
  "mcpServers": {
    "memoir": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@hunar2006/memoir"],
      "env": {
        "MEMOIR_CLIENT": "cursor",
        "MEMOIR_HOME": "C:\\Users\\you\\Memoir"
      }
    }
  }
}
```

Leave out `MEMOIR_HOME` to use the default store. Keep the store outside any folder a coding agent works in ([why](README.md#where-to-keep-the-store)). The page supports `${env:NAME}`, `${userHome}` and `${workspaceFolder}` in values; never build `MEMOIR_HOME` from `${workspaceFolder}`, which puts the store inside the workspace.

## Windows notes

The page has no Windows notes. If the server fails to start, use the `cmd /c` form in [README](README.md#windows-and-npx).

## How Cursor shows results

Cursor staff say Cursor passes a tool result's text content to the model ([forum](https://forum.cursor.com/t/mcp-tool-results-containing-only-structuredcontent-are-silently-dropped/167346)). Memoir's text block holds everything the model needs (SPEC 7, OQ-8).

## Not verified

1. Whether the docs.grok.com page matches Cursor's editor (see above).
2. The Windows path of the global file, inferred from `~`.
3. The `type` field: the page lists it as required but its own example leaves it out. The example above includes it.
4. Whether Cursor needs `cmd /c` on Windows.
5. Unverified: how to load the optional memory instructions draft linked in [README](README.md#optional-instructions-draft); this guide covers MCP configuration only.

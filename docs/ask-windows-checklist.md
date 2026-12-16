# Memoir 0.4.0 on Windows

Allow five minutes on a machine with Git and a built release candidate. Everything below runs against the temporary demo. You can skip the model check if Ollama is unavailable. You do not need to run setup or change your normal provider.

## First minute

Open PowerShell in the built checkout.

```powershell
node dist/cli/main.js --version
node dist/cli/main.js ui --demo
```

Expect `0.4.0`, a one time loopback link and **Fictional demo** on Home. Review, Notes, Projects, Apps and Settings should still be available. Look for Lantern, Orchard and Paperboat, a project digest and a flagged item.

## Second minute

Choose **Decisions in lantern**. Check the earlier decision is crossed out. Follow **Open replacement**, then go home. Open Lantern and inspect the latest handoff. Use Tab, j and k to reach an action.

## Third minute

Inspect the flagged note. Its text should stay inside a note frame. Choose **Mark as fine**, check the warning and cancel. The flag should remain. Confirm a second time and check the warning disappears. Look for the review in Activity.

## Fourth minute

Choose **Find duplicate notes** and open both full texts. Choose **Merge**, edit the result down to one note and confirm. The pair should disappear. Compare the totals in Review and Memories. Narrow the window and check that cards stack and tabs remain accessible.

## Fifth minute

Open Settings and choose OpenUI Cloud. Check the destination notice and the sharing details. Press Escape without saving. With local Ollama running, ask "Show me past decisions on Paperboat". Otherwise, ask "What changed this week?" and check the local result and copy buttons. End with Ctrl+C in PowerShell.

## Release gate

Verify all four Windows and Ubuntu jobs and the rules check on the final commit. Review the [model results](ask-results/README.md) and [release notes](../CHANGELOG.md). Version 0.3.0 was merged and remains unpublished. Obtain Hunar's explicit approval before pushing a tag or publishing a release. Publishing on GitHub starts the release workflow that attaches the installable archives.

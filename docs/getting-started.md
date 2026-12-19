# Getting started with Memoir

## Install and choose your apps

1. Follow the [README install instructions](../README.md#install) for Windows, macOS or Linux. If the installer leaves setup for later, run `memoir setup` in a terminal. Run `memoir setup --dry-run` to preview the changes.
2. Read the app list and access summary. On a new store, selected apps can read and save notes in all projects by default. When a connected app reads a note, it may send the note to its model provider.
3. Press **Enter** to connect the listed apps, **C** to choose per app or **Q** to cancel. Use `memoir setup --yes` for unattended setup only when you explicitly intend to approve the detected connections. The installers require an explicit opt-in for unattended setup. If the installer had no terminal to collect your consent, run `memoir setup` yourself afterward.
4. Fully quit and reopen the selected apps. For an existing store, setup keeps the current permissions. If a new app shows **Needs your OK**, check its access in **Review** and choose **Allow** if you want to grant it.

Open Memoir from the shortcut or run `memoir ui`. See [Controlling access](setup/README.md#controlling-access) to limit an app to particular projects.

## Upload the Claude Desktop plugin

If you selected Claude Desktop, setup generates `memoir.plugin`. It bundles the Memoir skill and the configuration Claude uses to start the local Memoir server, including the install and store paths for this computer.

1. Use the file path printed by setup. On the **Apps** page in Memoir, **Save plugin to Downloads** can generate the file again.
2. In Claude Desktop, open **Settings → Plugins → Add → Upload plugin**, then select `memoir.plugin`. Depending on your Claude version, you may find **Plugins** in the sidebar or under **Customize**. [Claude plugin help](https://support.claude.com/en/articles/13837440-use-plugins-in-claude)
3. Fully quit and reopen Claude Desktop. Look for Memoir under **Plugins** as a local MCP server. Use a session that can access local MCP servers. If Claude asks you to link the session to this computer, do so before trying the handoff.

See [Claude Desktop setup](setup/claude-desktop.md) for older versions and troubleshooting.

## Try your first handoff

Start in a project you can open in both apps. For a Git repo, use the same repo and branch in both so the second app can find the handoff for that branch. Setup and **Home** show the same two prompts.

1. Send this prompt in the first app.

   > Save a Memoir handoff for this project: what we did, what we decided and what comes next.

2. Send this prompt in the second app, or in a new chat in the first if you connected one app.

   > Pick up where I left off, using my Memoir handoff for this project.

The first app should report that it saved a handoff. Check that the next chat picks up the same next step. In Memoir, **Home** shows the latest eligible handoff. Use **Copy for another app** if the other app cannot connect directly.

## Check for updates and reopen Memoir

Still on v0.4.4? Use the [versioned v0.4.5 installer](../README.md#install) for this upgrade. The older updater does not verify the package checksum.

1. In Memoir, open **Settings** and click **Check now** to check for a new release.
2. If one is available, click **Update now**. Wait for Memoir to report that the update finished.
3. When you see **Reopen Memoir**, close the old page and open Memoir from its shortcut or run `memoir ui` again. If the update asks you to upload the Claude plugin again, [upload the regenerated file](#upload-the-claude-desktop-plugin). Fully quit and reopen the connected apps so they use the new version.

In a terminal, `memoir update --check` just checks and `memoir update` installs the update. To pause automatic checks, use the switch in **Settings**.

## Disconnect or uninstall

1. Run `memoir disconnect --dry-run` to preview the changes, then run `memoir disconnect`. This removes Memoir's app connections and leaves the store in place. You can stop here if you want to keep the Memoir command and your notes.
2. If you uploaded the Claude Desktop plugin on Windows, macOS or Linux, open **Plugins** in Claude, select **Memoir** and remove it there. The downloaded `memoir.plugin` file and Claude's installed copy are separate. Fully quit and reopen Claude afterward. See [Remove Memoir from Claude Desktop](setup/claude-desktop.md#remove).
3. If you also want to delete your notes, first run `memoir status` and record the store path. The default is `%USERPROFILE%\Memoir` on Windows and `~/Memoir` on macOS and Linux. If you set `MEMOIR_HOME`, use that location.
4. To remove the installed package on Windows, macOS or Linux, run `npm uninstall -g @hunar2006/memoir` after disconnecting.
5. **Optional: delete your notes.** Uninstalling leaves them in place. Only if you want to erase them, confirm the recorded folder contains only your Memoir store and back it up before deleting it. This also removes the store's Git history.

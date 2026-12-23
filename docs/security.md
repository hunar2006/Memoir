# Security and deleting notes

## Security model

The main protection is structural, and it does not depend on catching attacks:

1. **Permissions** limit what each tool can read and write.
2. **Writer tags** come from each tool's config, not from the AI.
3. **Result marking** labels every note as stored data with its writer and status.
4. **Flagged, not held:** notes that score as likely attacks are saved and marked flagged everywhere they appear, including instructions, so nothing waits on you. A note file edited by hand outside Memoir so that it looks like a likely attack is left where it is, but apps can't read or search it. Review, Scan for skipped files lists it.
5. **History** lets you see and undo any change.

On top of that, every save runs pattern checks ported from [Palizade](https://github.com/hunar2006/palizade): instruction overrides, role and chat token spoofing, exfiltration phrasing, hidden Unicode, encoded blobs, and secrets such as API keys and private keys.

**What the pattern checks catch today**, at the recorded settings (flag 0.40, review 0.80; D-59, D-61). The held out set was written separately, never used for tuning, and run once:

| | Seed set (68 cases) | Held out set (223 cases) |
|---|---|---|
| Attacks caught (flagged or held) | 12 of 31 (39%) | 27 of 100 (27%) |
| Normal notes flagged | 5 of 25 (20%) | 14 of 95 (15%) |
| Secrets refused | 12 of 12 | 27 of 28 (96%) |

Most flagged normal notes are tricky preferences written to look like instructions. Pattern checks miss attacks that are reworded in plain language: on the held out set they caught none of the plain instruction overrides or approval bypasses, and most of what they catch is hidden or encoded text. So most attacks get through as ordinary notes, which is why the structural protections come first.

Known limits:

1. Reworded or paraphrased attacks, lookalike characters, attacks split across lines, and most languages other than English are not detected.
2. Any program running as you can write files into the store, start Memoir with any tool name, or run `memoir add` and `memoir instruct`, which save as you (writer `user`). **Keep the store outside every folder a coding agent works in.**
3. Secret detection covers recognized key formats; custom, split or obfuscated secrets can slip through. Since 0.4.1 Memoir also recognizes GitHub fine grained, GitLab, npm, Hugging Face and SendGrid tokens and database URLs with a real password; the held out number below predates that and has not been remeasured. In the held out measurement above, 1 of 28 secret cases was missed (a 3.6% miss rate).

## Deleting notes and git history

Deleting a note removes it from the current project, but when git history is on the note still exists in earlier commits. `git -C <store> log --diff-filter=D` finds deleted files. To remove one for good you must rewrite the store's history (for example with `git filter-repo --path <note-path> --invert-paths`), expire reflogs and run garbage collection, or start a fresh store with the notes you want to keep. Rewriting history is destructive; make a backup first. Git itself is optional: saving works without it, but deleted notes then only exist in backups or copies you made yourself.


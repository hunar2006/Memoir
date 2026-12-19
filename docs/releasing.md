# Releasing

Memoir ships as a package attached to each GitHub release, not on npm (D-67). Users install a release with the installer attached to it:

```powershell
irm https://github.com/hunar2006/Memoir/releases/download/v<version>/install.ps1 | iex
```

## Each release

1. In a PR: bump `version` in `package.json` and add a section to [CHANGELOG.md](../CHANGELOG.md). Merge it.
2. On GitHub, go to Releases > Draft a new release. Create the tag `v<version>` on `main`, paste the changelog section as the notes, and publish.
3. The [release workflow](../.github/workflows/release.yml) runs typecheck, lint and the full suite, checks the tag matches `package.json`, builds the package, and attaches it to the release as `memoir.tgz` (plus a versioned copy). It also attaches `install.ps1` and `install.sh` with the version filled in, and `SHA256SUMS` listing all of them. The installers and `memoir update` install nothing unless `memoir.tgz` matches `SHA256SUMS`.
4. Check: download `SHA256SUMS` and `memoir.tgz` from the release, confirm `(Get-FileHash memoir.tgz).Hash` matches, then in a new terminal run the release's install command above and `memoir setup --dry-run`. When the version changes, update the `v<version>` links in README.md and docs/setup/README.md in the version bump PR.

If the workflow fails, fix the cause in a PR, delete the release and its tag, and publish again on the new commit.

No tokens or secrets are needed; the workflow uses the repository's own token to upload.

## Building memoir.exe (single executable)

`scripts/build-sea.mjs` packs Memoir into one file with Node's built-in [single executable application](https://nodejs.org/api/single-executable-applications.html) support, so a user can run `memoir.exe` without installing Node. It is optional and not part of the release workflow yet.

It needs Node 22.13 or newer, a fresh `pnpm build`, and two local dev dependencies that are not in the lockfile: `esbuild` (bundles `dist/cli/main.js` into one file) and `postject` (writes the bundle into the executable). The script never downloads anything; adding those two packages needs Hunar's OK and a DECISIONS.md entry first.

Check the prerequisites without building:

```powershell
pnpm build
node scripts/build-sea.mjs --check
```

Each line reads `ok` or `MISS` with the fix. When every line is `ok`, build and try it:

```powershell
node scripts/build-sea.mjs
.\dist\sea\memoir.exe --version
.\dist\sea\memoir.exe setup --dry-run
```

`--out <path>` writes somewhere other than `dist\sea\memoir.exe` (`dist/sea/memoir` on Linux and macOS).

What the script does:

1. Bundles `dist/cli/main.js` into one ESM file with esbuild.
2. Writes `sea-config.json` with `useCodeCache: true` and `disableExperimentalSEAWarning: true`, and embeds the bundle, `package.json`, `skill/memoir/SKILL.md` and every file under `ui/` as SEA assets.
3. Runs `node --experimental-sea-config`, copies `node.exe` to the output path, removes its signature (`signtool remove /s` when signtool is installed; `codesign --remove-signature` on macOS), and injects the blob with postject.

On first run, `memoir.exe` extracts its assets once to `%LOCALAPPDATA%\memoir\sea\<hash>\` (`~/.cache/memoir/sea/<hash>/` elsewhere) and runs from there, because the code finds `ui/`, the skill and `package.json` next to itself. A new build gets a new hash folder. `memoir setup` run from `memoir.exe` points each tool at `memoir.exe` itself.

The output is unsigned. Sign it before attaching it to a release, or Windows SmartScreen will warn users.

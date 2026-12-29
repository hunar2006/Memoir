# Releasing

Memoir ships as a package attached to each versioned GitHub release, not on npm (D-67). Users install a release with the installer attached to it:

```powershell
irm https://github.com/hunar2006/Memoir/releases/download/v<version>/install.ps1 | iex
```

## Each application release

1. In a PR: bump `version` in `package.json` and add a section to [CHANGELOG.md](../CHANGELOG.md). Merge it.
2. On GitHub, go to Releases > Draft a new release. Create the tag `v<version>` on `main`, paste the changelog section as the notes, and publish.
3. The [release workflow](../.github/workflows/release.yml) runs typecheck, lint and the full suite, checks the tag matches `package.json`, builds the package, and attaches it to the release as `memoir.tgz` (plus a versioned copy). It also attaches `install.ps1` and `install.sh` with the version filled in, and `SHA256SUMS` listing all of them. The installers and `memoir update` install nothing unless `memoir.tgz` matches `SHA256SUMS`.
4. Check: download `SHA256SUMS` and `memoir.tgz` from the release, confirm `(Get-FileHash memoir.tgz).Hash` matches, then in a new terminal run the release's install command above and `memoir setup --dry-run`. When the version changes, update the `v<version>` links in README.md and docs/setup/README.md in the version bump PR.

If the workflow fails, fix the cause in a PR, delete the release and its tag, and publish again on the new commit.

No tokens or secrets are needed; the workflow uses the repository's own token to upload.

## Optional Home model

The package job runs only for tags starting with `v`. The [Home model](home-related.md) requires separate publication approval. If approved, attach `home-minilm-v1.gz` to the `home-minilm-v1` tag as a **prerelease** and explicitly disable **Set as the latest release**. Keep it a prerelease and never mark it latest. The installers and `memoir update` rely on `releases/latest` pointing to the application.

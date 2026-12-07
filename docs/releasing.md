# Releasing

Memoir ships as a package attached to each GitHub release, not on npm (D-67). Users install the newest one with:

```powershell
npm install -g https://github.com/hunar2006/Memoir/releases/latest/download/memoir.tgz
```

## Each release

1. In a PR: bump `version` in `package.json` and add a section to [CHANGELOG.md](../CHANGELOG.md). Merge it.
2. Push the tag `v<version>` on the merged commit (`git tag v<version> <commit>` then `git push origin v<version>`). The workflow creates the release, with the `## <version>` changelog section as its notes. Or, on GitHub, go to Releases > Draft a new release, create the tag on `main`, paste the changelog section and publish.
3. The [release workflow](../.github/workflows/release.yml) runs typecheck, lint and the full suite, checks the tag matches `package.json`, builds the package, and attaches it to the release as `memoir.tgz` (plus a versioned copy). The `latest` link above then serves it.
4. Check: in an empty folder, run the install command above and `memoir setup --dry-run`.

If the workflow fails, fix the cause in a PR, delete the release and its tag, and publish again on the new commit.

No tokens or secrets are needed; the workflow uses the repository's own token to upload.

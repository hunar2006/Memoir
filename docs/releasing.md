# Releasing

Releases publish to npm from GitHub Actions ([release.yml](../.github/workflows/release.yml)) when a version tag is pushed (D-66).

## One time

Add an npm automation token as the repository secret `NPM_TOKEN`: npmjs.com > Access Tokens > Generate New Token (Automation), then GitHub > Settings > Secrets and variables > Actions > New repository secret.

## Each release

1. In a PR: bump `version` in `package.json` and add a section to [CHANGELOG.md](../CHANGELOG.md). Merge it.
2. Tag the merge commit and push the tag:

   ```powershell
   git tag v0.1.0
   git push origin v0.1.0
   ```

3. The workflow runs typecheck, lint and the full suite, checks the tag matches `package.json`, and publishes with provenance. If it fails at the publish step because the token was missing, add the secret and re-run the job.
4. Check: `npm view @hunar2006/memoir version`, then a clean `npx -y @hunar2006/memoir init --client test` in an empty folder.

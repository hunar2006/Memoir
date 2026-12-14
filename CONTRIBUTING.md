# Contributing

Bug reports and pull requests are welcome. By contributing you agree your work is licensed under the MIT License.

## Get it running

You need Node 22.13 or newer and pnpm.

```powershell
git clone https://github.com/hunar2006/Memoir.git
cd Memoir
pnpm install
pnpm build
node dist/cli/main.js ui --demo
```

The demo uses temporary files, so it never touches your real store.

## Before you open a pull request

```powershell
pnpm typecheck
pnpm lint
pnpm test
```

The full test suite takes a few minutes. For a quick check, run one file: `pnpm vitest run tests/ui/page.test.ts`.

1. Branch names look like `fix/short-slug` or `feat/short-slug`.
2. [SPEC.md](SPEC.md) is the source of truth for behavior, schemas and error codes. If your change alters behavior, update the spec in the same pull request.
3. Everything must work on Windows. Use Node's `path` APIs, not hand built separators.
4. Never commit a real memory store, a personal data export or a real secret.

## AI agents

Memoir is mostly built by AI coding agents with one human owner. If you are an agent, read [AGENTS.md](AGENTS.md) first: it has the hard rules. Never edit the evaluation set unless you are the Supervisor ([docs/evals/README.md](docs/evals/README.md)).

[docs/README.md](docs/README.md) lists every other guide.

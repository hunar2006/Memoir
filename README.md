# Memoir

A local, open source memory server that lets all of a person's AI tools share one memory, safely. It runs as an MCP server over stdio on your own machine, keeps memories as plain markdown files in a folder you own, checks every save for secrets and prompt injection before storing it, and records each save in git with the name of the tool that wrote it.

**Status:** pre alpha, in development. Nothing here is ready to install yet. It will be published on npm as `@hunar2006/memoir` (not the unrelated `memoir-mcp`).

- Spec: [SPEC.md](SPEC.md)
- Build plan: [TASKS.md](TASKS.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md)

## License

MIT, see [LICENSE](LICENSE). Files ported from [Palizade](https://github.com/hunar2006/palizade) may stay under Apache 2.0 until that is settled (see [DECISIONS.md](DECISIONS.md)).

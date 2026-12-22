# CodeLoops contributor instructions

This is CodeLoops, a Bun + Effect TypeScript monorepo: an append-only NDJSON session
registry with a REST API, OpenAPI spec, generated client, and CLI. Follow
[AGENTS.md](../AGENTS.md) for issue tracking, code standards, and verification. Use
[development](../docs/DEVELOPMENT.md) for the code map and checks.

Use `bd` for issues and `--json` for programmatic commands. Include the current
`.beads/issues.jsonl` with related changes. Publish commits or PRs only when requested.

Run `bun run check` for code changes. After changing `packages/api`, run
`bun run gen` and commit the regenerated spec and client.

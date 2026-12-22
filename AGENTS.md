# Work on CodeLoops

CodeLoops is the session layer for AI agents: an append-only NDJSON session
registry with a REST API, an OpenAPI spec, a generated client, and a CLI. Read
[development](docs/DEVELOPMENT.md) for commands and the code map, and
[architecture](docs/ARCHITECTURE.md) before changing storage, scoping, or the API.

## Track work with beads

Use `bd` for all issue tracking. Do not create markdown task lists or use another
tracker. Use `--json` for programmatic commands and `bd COMMAND --help` to check
available flags.

```sh
bd ready --json
bd show ISSUE_ID --json
bd update ISSUE_ID --status in_progress --json
bd create "Found bug" -t bug -p 1 --deps discovered-from:ISSUE_ID --json
bd close ISSUE_ID --reason "Completed and verified" --json
```

Claim ready work before changing it. Link discovered work to its source issue.
Priorities run from 0 (critical) to 4 (backlog); 2 is the default.

Beads auto-exports changes to `.beads/issues.jsonl` and imports newer snapshots.
In multiple worktrees, use the designated canonical database. If a handoff warns
that worktree snapshots are stale, run `bd --no-auto-import ... --json` in the
canonical checkout. Do not import an older snapshot over current issue state.
Include the current canonical JSONL with the related commit; never commit the
SQLite database. Commit, push, or open a PR only when the user requests it.

## Agent skills

### Issue tracker

Use Beads (`bd`) for all issues. External PRs are not a triage surface.
See [issue tracker](docs/agents/issue-tracker.md).

### Triage labels

Use the five default triage roles as Beads labels.
See [triage labels](docs/agents/triage-labels.md).

### Domain docs

Single-context: root `CONTEXT.md` and `docs/adr/`.
See [domain docs](docs/agents/domain.md).

## Code standards

- Keep functions focused and interfaces small. Follow nearby structure and naming.
- The contract lives in `packages/api`. Change it there, then run `bun run gen`
  and commit `openapi/openapi.json` and `packages/client/src/generated` with it.
  Never hand-edit generated files.
- Storage is append-only. Never add a code path that rewrites, truncates, or
  deletes NDJSON lines. Archive instead of delete.
- Take the tenant from the authenticated principal, never from request input.
  Return 404 for anything outside the caller's scope.
- TypeScript: prefer `unknown` to `any`, `const`, explicit narrowing, `for...of`,
  and specific imports. Avoid barrel files outside package entry points.
- Await promises and handle failures where they can be reported meaningfully.
- Preserve original source payloads in `data`. Do not infer source identity from
  equal text.
- Keep stdout clean for data; send diagnostics to stderr.
- Validate input and bound queries. Keep credentials and private test evidence
  out of source and reports.
- Prefer integration tests at real storage and HTTP boundaries. Use isolated
  config and data directories.

## Checks and documentation

`bun run check` is the full development gate (typecheck, Biome, tests). It runs in
the pre-commit hook and CI.

Write terse, direct docs with concrete commands. No em dashes. Keep current user
instructions separate from revision-specific verification evidence.

Product positioning: "The session layer for your AI agents."
Lead with the user's problem: "Pick up the session I had in Claude about the XYZ
project." Show the frustration of re-explaining work when switching
agents before describing the product. Use the founder's direct, personal voice
and supplied humor. Keep agent-specific integrations in the support details;
they do not define the product's scope.

Store new AI planning/design artifacts under `history/`, not the repository root.
Only read existing `history/` content when asked to review past planning. Preserve
unfamiliar changes until you understand who owns them.

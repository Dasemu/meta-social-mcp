# CLAUDE.md

## Overview
SocialMCP: an MCP HTTP server that publishes to and manages one or more Facebook Pages and
Instagram professional accounts (`src/accounts.js`, `META_ACCOUNTS`) via Meta's Graph API (stateless streamable-HTTP MCP
transport).

## Commands
- Dev/run: `npm start` (serves `http://HOST:PORT/mcp`, defaults `127.0.0.1:3300`)
- Helper scripts: `npm run get-ids` (fetch Page/IG IDs and Page Access Token), `npm run extend-token`
  (exchange a short-lived user token for a 60-day one)
- Test: `npm test` (node:test, `test/*.test.js`; CI job `ci` also runs `node --check` on every source file)
- Lint: none configured yet
- Build: none (plain Node.js, no bundling/transpilation)

## Architecture
Entry point `src/index.js` wires an Express HTTP server to the MCP SDK (`@modelcontextprotocol/sdk`).
Tools are defined in `src/tools.js` (keyword-comment automation in `src/engagement.js`, state in `STATE_DIR`) and call the Graph API through `src/graph.js`. `src/media.js`
handles local file uploads served back as public URLs for `publish_post`. See `README.md` for the
full tool reference and `docs/` for anything longer-form.

## Conventions
- ES modules (`"type": "module"` in package.json).
- No TypeScript, no bundler: code runs directly with `node`.
- Config is env-var only, read via `process.env` (see `.env.example` for the full list); never
  hardcode credentials.
- Every tool result and error goes through `src/redact.js` (`text()` / `errorText()` in `src/tools.js`);
  never return raw Graph API data another way.

## Workflow quirks
- `get-ids` and `extend-token` are one-off setup scripts, not part of the server runtime.
- The server is stateless: each JSON-RPC request is handled independently (no session state kept
  in memory between requests), per the MCP SDK's recommendation for streamable HTTP.

## Deployment
Use the `web-deploy` skill for anything related to hosting this as a live service (LXC/VPS,
systemd, update script, authenticated update endpoint).

## Gotchas
- Instagram requires media (`imageUrl`/`videoUrl`/`media`) on every post; text-only posts are
  Facebook-only.
- Graph API insight metric names change between API versions; see the README's Insights section
  for the metrics confirmed working on the current `META_GRAPH_VERSION`.

## Git workflow

```
feat/* ─┐
fix/*  ─┴─► development ──(release PR)──► main
                            hotfix/* ───► main
```

- `main` holds released code; `development` is the integration branch and the default branch.
  Both are protected: no deletion, no force push, no direct commits. Changes land only through
  PRs with green CI.
- New work: branch from `development` as `feat/<topic>` or `fix/<topic>` and open the PR against
  `development`. This also applies to Claude Code worktrees and cloud sessions: never use
  `claude/*` or other prefixes, and never target `main` from a feature branch.
- Urgent production fix: branch from `main` as `hotfix/<topic>` and open the PR against `main`.
  CI merges `main` back into `development` afterwards.
- Release: PR from `development` to `main`, merged with a merge commit (no squash or rebase).
- Head branches are deleted automatically after the merge.
- CI (`.github/workflows/ci.yml`, job `ci`) runs lint, tests and build on every push to every
  branch and on every PR. It must pass before merging.
- Versioning is automatic (`.github/workflows/version.yml`), `X.Y.Z` starting at `1.0.0`:
  a merge into `development` bumps Z; `development` → `main` bumps Y and resets Z; `hotfix/*` →
  `main` bumps Z. Every bump on `main` is tagged `vX.Y.Z`. X is only bumped by hand, in a PR that
  edits the files listed in `.github/version-files`. Never change the version otherwise, and leave
  `version-bot` commits alone.

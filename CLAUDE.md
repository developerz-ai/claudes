# developerz-ai/claudes

> Project brain, owned by its maintainers. Correct it in place. Keep it short: it is loaded into
> every session, so commands, rules and the map live here and detail lives in the page linked
> beside it. `src/claude-structure.test.ts` refuses this file above 16,000 bytes.

Thin TypeScript launcher that runs the Claude Code CLI against a self-hosted, Anthropic-compatible
router using a per-person key (never accepts the key on the command line, never lets a fragment of
it leak into any output). `login`, `doctor`, `key`, `profile`, `statusline`, `update` and the
passthrough to `claude` are shipped and tested. Published to npm as `@developerz.ai/claudes` by the
developerz.ai team. This repository is public: every tracked file is a public document
(`src/public-tree.test.ts`).

**Stack**: Bun + TypeScript for development; the shipped bundle runs on Node.

## Where to look

| Question                                                               | Page                                                                                         |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| what a file is for, which module may import which                      | [`docs/structure.md`](docs/structure.md)                                                     |
| argv dispatch, exit codes, the MCP server list, help texts, known gaps | [`docs/cli-behaviour.md`](docs/cli-behaviour.md)                                             |
| the uninstall drill and its recorded run                               | [`docs/uninstall-drill.md`](docs/uninstall-drill.md)                                         |
| what a user is promised                                                | [`README.md`](README.md) (guarded by `src/readme.test.ts` and `src/readme-refusals.test.ts`) |
| plans                                                                  | [`docs/plans/`](docs/README.md)                                                              |

## Finding code: ulsp

Ask the `ulsp` MCP server before a grep and read loop: `explore` for where something is and how it works, `relations` for who calls it. Before you change a symbol run `impact`, and fix the cause its callers share. Grep stays right for strings, comments and config.

## Commands

- **setup**: `bin/setup`: `bun install --frozen-lockfile`, skipped when `node_modules` already holds every pin `bun.lock` declares
- **fast loop**: `bun test src/launch` (any path or file name), `node_modules/.bin/biome check --write <files>`
- **check, the gate**: `bin/check`: `bin/check-bun-versions` (the three bun pins agree) → biome (`--error-on-warnings`) → `tsc` on both tsconfigs → `bun test` → `bun scripts/build.ts` → shebang / `--version` / exit-code smoke, incl. the `mar_live_` leak grep against a keyed config
- **dev, stop**: `bin/dev`, `bin/stop`: both no-ops, this repository has no services (on developerz.ai runs the platform calls them; do not stop the stack yourself)

Workflow commands live in `.claude/commands/`: `/feature` takes a feature or fix from idea through
implementation, verification and merge; `/planx` writes a self-contained implementation plan under
`docs/plans/` for another agent, without implementing it. Skills: `verify-change` (before every
commit), `release-cut` (npm release).

## Map

| Where                                           | What                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------- |
| `src/main.ts`, `src/dispatch.ts`, `src/help.ts` | entry, pure argv routing, help texts                                              |
| `src/commands/`                                 | one module per claudes command                                                    |
| `src/launch/`                                   | the passthrough: argv, env, generated settings, MCP list, model resolution, spawn |
| `src/router/`                                   | HTTP client, `scrub`, `RouterError`, MCP list fetch                               |
| `src/config/`                                   | schema, paths, profiles, the private file store                                   |
| `src/doctor/`                                   | one module per doctor check                                                       |
| `src/test-support/`                             | framework-free helpers and fixtures                                               |
| `bin/`, `scripts/build.ts`                      | gate and setup; the only build entry                                              |

Every file under `src/` and `bin/` needs a row (or a directory ancestor row) in the Structure table
of `docs/structure.md`. Update it when you add or move a file; `src/claude-structure.test.ts`
enforces it.

## Key safety (non-negotiable)

- The router key (`mar_live_` + 32 chars) MUST NEVER appear on argv, in an error message, in a log, in a test fixture output, or anywhere reachable from a `fetch` error message (Node's `fetch` quotes invalid header values verbatim — including the key).
- Every error message that crosses an I/O boundary passes through `scrub()` (defined in `src/router/errors.ts`, re-exported by `src/router/client.ts`); `assertNoKeyFragment` (`src/test-support/redact.ts`) checks no 8-char window of the key body appears in any output.
- The argv parser scans EVERY token (including `--x=value` and the value after `--x VALUE`) for the `mar_live_` substring before any other validation.
- Every rejection of an argv value names the FLAG (e.g. `--url`, `#5`), never the VALUE — echoing input is the redaction leak path.

## Config safety (non-negotiable)

- Config directory mode `0700`, file mode `0600`, atomic temp-then-rename write, `O_NOFOLLOW` on read; the config directory's uid and mode are checked by a path stat, and the file's uid and mode against the fd's own `fstat` (directory checked before file). Every defence is independent — do not collapse them.

## CLI behaviour

The full contract is [`docs/cli-behaviour.md`](docs/cli-behaviour.md); read it before changing
`src/dispatch.ts`, `src/help.ts`, `src/launch/` or an exit code. The parts most often broken:

- Exit codes follow sysexits.h: `0` success, `1` runtime error, `64` usage, `69` router or npm registry gave no usable answer, `75` profile lock held, `77` router rejected the key, `78` config error, `127` `claude` or the package manager missing or `claude` unsignalable, `130` Ctrl-C at a prompt. `src/readme-refusals.test.ts` asserts every row of the README's refusals table against live behaviour.
- Usage strings are owned by their command (`USAGE`) and imported by `src/help.ts`, never retyped.
- The router's MCP list is fetched with NO credential and allow-listed (`src/launch/mcp-manifest.ts`: remote http/sse only, no stdio, `headers`, `headersHelper` or `$`). Notes name servers, never a URL or a value, and nothing about the list ever changes a launch's exit code. claudes hardcodes no server.
- `src/launch/unsupported.ts` is the launcher policy behind the README's "Known gaps"; a non-null `issue` names an OPEN issue as `owner/repo#number`.

## Code style

- TypeScript `strict: true` with `noUncheckedIndexedAccess: true`; Biome lints with `noExplicitAny: error` — no ESLint, no Prettier.
- 2-space indent, 100-char line width, `esnext` modules — all owned by Biome (`biome.json`); do not hand-format. Biome also pads markdown tables to their longest cell, so keep cells short and put long text in a list: one long row once made this file 100 KB. `docs/structure.md`, a table of long cells, is the one page exempt from the formatter.
- Two `tsconfig.*` files: `tsconfig.json` (types: `bun` + `node`, includes `**/*.ts`) for tests; `tsconfig.build.json` (types: `node`, includes `src/**/*.ts`, excludes `src/**/*.test.ts`) for the bundle.
- ESM only (`"type": "module"`) in application/module source (`src/**/*.ts`, `scripts/`): `require()` never appears in module code. The `require()` calls that do exist are script glue (the inline `node` / `bun` snippets in `bin/check` and `.github/workflows/release.yml`) or sit inside the FAKE_CLAUDE template string of `src/launch/run.e2e.test.ts`, a script written to disk and run by `node`.
- Public exports use `export function` / `export type`; never default-export an internal helper.

## Test layout

- Use `bun:test` (`describe` / `test` / `expect`); never install Jest or Vitest.
- Tests are colocated: `src/foo.ts` ships `src/foo.test.ts` next to it. A module or flow too large for one test file splits into one file per concern, still next to the source: `login-args`, `login-input`, `login-output` and `run-login` (login command); `key.spawn` (key command); `run-exec`, `run-mcp`, `run-preflight`, `run-success` and `run.e2e` (launch module). Those are only the splits; each module keeps its own `foo.test.ts` pair too.
- Every test file ends in `.test.ts`; the infix may use dots (`key.spawn`, `run.e2e`) or hyphens (`run-exec`, `login-args`). The suffix is what `tsconfig.build.json`'s `**/*.test.ts` exclusion keeps out of the bundle.
- `src/test-support/` holds framework-free helpers (`assertNoKeyFragment` throws — it does not call `expect`).
- Any output path that might touch a key MUST be checked by `assertNoKeyFragment`; coverage of `REDACTED_KEY` and `scrub()` is the spec.

## Build / release (non-negotiable)

- `bun scripts/build.ts` is the ONLY build entry; the produced `dist/claudes.js` carries `#!/usr/bin/env node` and is `chmod 755`.
- `bin/check` is the gate. A PR is proven when it exits 0; exit 75 means a tool or resource it needs is missing, not that the change is red. It uses `node_modules/.bin/biome` and `node_modules/.bin/tsc` — NOT `bunx biome` / `bunx tsc`, which silently auto-install the unrelated npm packages `biome` and `tsc`.
- CI pins bun `1.5.0`, and `.bun-version` carries that same pin; `.bun-version`, `ci.yml` and `release.yml` must agree — `bin/check-bun-versions` refuses drift among them. The committed `bun.lock` is v2 — bun < 1.4 cannot read it. Node is `>=22` per `engines.node`.
- A refused frozen install is that bun being older than the lockfile format, not a bad dependency: `bin/setup` prints `bun --version`, the `.bun-version` pin, `bun.lock`'s `lockfileVersion` and the CI-pinned bun version before it exits non-zero. Never edit `bun.lock` to make an install succeed.
- npm release is OIDC trusted publishing only (`release.yml`) — no `NPM_TOKEN` anywhere. The release tag MUST equal `v` + `package.json` version, and the commit MUST be an ancestor of `origin/main`; pre-releases are refused.

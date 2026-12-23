# Structure of the source tree

> What every file under `src/` and `bin/` is for, and which module may import which.
> Read the row for a file before you change it; update the row in the same change.

## Structure

| Path | Purpose |
|---|---|
| `src/main.ts` | CLI entry; `dispatch` routes argv, `--version` or `-v` prints `VERSION` and exits 0, `--help` prints the scope's help text on stdout and exits 0, `login`/`key`/`doctor`/`profile`/`statusline`/`update` hand off to `runLogin`/`runKey`/`runDoctor`/`runProfile`/`runStatusline`/`runUpdate` — the `key` and `statusline` branches hand `argv.slice(1)` to the command, so a trailing argument reaches its own refusal — a passthrough carrying a leading `--profile` (parsed by `dispatch`) hands that profile to `run`, a `usage` result exits 64 with its message, everything else to `run` (the passthrough to `claude`); the reserved branch ends in a compile-time exhaustiveness guard over `RESERVED_WORDS`, so `tsc` fails if a reserved word is added without a handler |
| `src/dispatch.ts` | Pure argv → `{kind: "version" \| "help" \| "reserved" \| "passthrough" \| "usage"}`; a leading `--profile <name>` is consumed into the passthrough's `profile`, and refused (`usage`) when invalid, repeated, or in front of a reserved word, a version flag or `--help`; `RESERVED_WORDS = ["login", "doctor", "key", "profile", "use", "statusline", "update"]`; `HELP_FLAG = "--help"` and `HELP_SCOPES = ["top", "login", "doctor", "update"]` — a lone `--help` is answered with the scope's help (the top level, or the `login` / `doctor` / `update` command's own), while `claudes key --help` stays a reserved word, so the key command refuses it as the README promises |
| `src/help.ts` | claudes' own help output: `HELP_FLAGS` (the top-level inventory: the version flags, `--help`, `--profile` and the passthrough `--model`/`-p`/`-h`), `HELP_SCOPE_FLAGS` (the flags each scope's text must name) and the texts themselves — the login, doctor and update usage strings are imported from the commands that own them (`USAGE`), never retyped, so the help text and the refusal cannot drift |
| `src/version.ts` | `VERSION` constant; drift-guarded against `package.json` by `src/version.test.ts` |
| `src/tiers.ts` | Claude model-id regex parse, default tier table, "newest per family" resolver |
| `src/commands/login.ts` | `claudes login`: argv parse → stdin/TTY key read → router health → `/v1/models` → atomic config write |
| `src/commands/login-args.ts` | Argv parser; rejects any token containing `mar_live_` and names flags, never values, in errors; exports `USAGE`, the one usage text every usage error ends with and the help output reuses |
| `src/commands/login-input.ts` | Echo-off secret reader (`MAX_INPUT_BYTES = 4096`, CSI/SS3 swallowed) and stdin first-line reader |
| `src/commands/login-harness.ts` | Framework-free test fixtures: stubbed `fetch`, TTY/stdin simulators, key-leak checker |
| `src/commands/doctor.ts` | `claudes doctor`: runs runtime → config → router → mcp (skipped with one INFO when the router failed its health check, so a dead router's timeout is paid once) → conflicts → wiring → (`--live`) → effective-model, printing each verdict as it lands; exits 1 on any FAIL; exports `USAGE`, the one usage text the refusal quotes and the help output reuses |
| `src/commands/statusline.ts` | Private status-line command, the one the generated settings install: reads Claude Code's status-line JSON from stdin and prints one line (profile, model id, effort, a context bar sized from the launcher's `CLAUDES_MODEL_WINDOWS`) built only from shape-checked values; takes only `--profile <name>`, like `key`; reads the private config only to reject output carrying key fragments |
| `src/commands/key.ts` | Private `apiKeyHelper` command. Accepts an explicit profile or uses legacy default. Refuses invalid argv, a terminal, provider switching and an origin mismatch before serving the key. |
| `src/commands/update.ts` | `claudes update [--check]`: compares `VERSION` with the published one, finds the owner of the running copy from its realpath (`<prefix>/lib/node_modules` confirmed by `npm prefix -g`, or `<BUN_INSTALL>/install/global`), runs that manager's global install of the exact version without a shell, with credentials stripped and the scope pinned to the registry the version came from, then asks the installed copy for its `--version`; needs no config, never downgrades, and refuses an unknown layout with the commands to run by hand |
| `src/commands/update-registry.ts` | The npm registry lookup behind `claudes update`: 10 s timeout, body cap 1 MiB, `redirect: "error"`, plain x.y.z versions only, failures named by shape; `isNewer`, `PACKAGE_NAME` and `REGISTRY` |
| `src/config/profile.ts` | Validates profile names, selects the active profile and lists private config files. |
| `src/commands/profile.ts` | Lists, switches and removes named profiles, and lists the live model IDs available to a profile key, each with its billing marker when the router reports a known `billing_class` — refusing a truthy `BUN_CONFIG_VERBOSE_FETCH` (exit 64) before the key is read, as login, doctor and a launch do |
| `src/config/paths.ts` | Resolves the private config directory, default and named profile paths, the active profile marker, the generated settings paths and the generated MCP config per profile and router (`mcpConfigFile` → `mcp.<profile>.<digest>.json`). |
| `src/config/schema.ts` | zod: `ROUTER_KEY_PREFIX`/`ROUTER_KEY_PATTERN`, `baseUrlSchema` (https-only, no creds, bare origin), `configSchema` |
| `src/config/errors.ts` | `ConfigError` and its `InsecureConfigError` subclass — the vocabulary `config/store.ts` and `config/private-file.ts` raise for every refusal they own (`config/paths.ts` throws a plain `Error`, not one of these); re-exported by `config/store.ts` |
| `src/config/private-file.ts` | `writePrivateFile`: the one atomic private write (`mkdir 0700` → symlink and ownership refusals → `chmod 0700` → temp `O_EXCL 0600` → write → `fsync` → `fstat` size check → `rename` → dir `fsync`), shared by the config store and the launcher's generated settings file; also its read side, `readPrivateFile` (lstat the dir: a real 0700 directory owned by the caller → open `O_NOFOLLOW \| O_NONBLOCK` → `fstat`: a regular 0600 file owned by the caller, under a size cap → read from that fd at most cap + 1 bytes, refusing a file that grew past the cap) and `privateFileMatches`, which lets the launcher skip rewriting an unchanged settings or MCP config file |
| `src/config/store.ts` | `writeConfig` validates with `configSchema` and delegates the whole atomic write to `writePrivateFile`; `readConfig` checks the config directory's uid and mode by a path stat, then opens `O_NOFOLLOW \| O_NONBLOCK` and checks the file's uid and mode against the fd's own `fstat` (directory checked before file) |
| `src/config/load.ts` | `loadConfig` for the commands that need credentials (the launcher, `claudes key`): no config at all → `MISSING_CONFIG_MESSAGE` + exit 78; a config it refuses to trust keeps the store's own message |
| `src/doctor/checks/launch-gate.ts` | Reports refused launcher environments before the wiring probe. |
| `src/doctor/checks/mcp.ts` | Doctor's MCP check: INFO when `CLAUDES_MCP` turns it off or the router publishes no list, PASS with the server names (never a URL), WARN when the list is unavailable or refused or a server is skipped; per pinned callback port (the distinct ports probed concurrently, the lines in server order), `loopbackPortInUse` connects (never binds) to 127.0.0.1 and [::1]: WARN when something listens, INFO when free or unknown; never FAIL; exports `MCP_SKIPPED_UNHEALTHY`, the line doctor prints instead after a failed health check |
| `src/launch/catalog.ts` | Resolves the live model catalog, tier pins and picker entries; `billingMarker` turns the router's `billing_classes` set (else its single `billing_class`) into the `sub` / `metered` / `free` marker, joined with `+` for a mixed model (`sub+metered`), that leads a picker description and a `profile models` line. |
| `src/launch/session-model.ts` | Resolves model precedence; supplies per-model auto-compact windows from the router catalog, standing down for windows saved in user/project/local settings; reads Claude Code's user settings for the saved model, and enabled user/project/local settings to preserve custom status lines and effort choices; supplies each custom router ID's published default effort, or medium. |
| `src/launch/subcommands.ts` | Classifies Claude Code's first-argument commands and identifies modes that run outside the router; `takesMcpConfig` says which launches get the router's MCP list (every session and `agents`; never `remote-control`, a management command, or a launch whose argv carries the exact token `--strict-mcp-config`). |
| `src/launch/mcp-manifest.ts` | Pure allow-list for the router's MCP server list (`{"version":1,"servers":{…}}`): names `^[a-z][a-z0-9-]{0,31}$`, at most 32 servers, `type` http or sse, `url` https (http only on loopback) with no credentials, fragment or `$`, `oauth` limited to `clientId`/`callbackPort`/`scopes`/`authServerMetadataUrl`; any stdio, `headers` or `headersHelper` field skips the server; key material — in the raw text, or in any property name or string as JSON.parse decoded it or percent-decoded (each `%XX` on its own, up to three rounds; a string still decoding further after them is refused too) — or a wrong `version` refuses the whole list; notes name a server (or `#N`), never a value. `renderMcpConfig` writes the deterministic Claude Code MCP config (sorted names, explicit type, fixed oauth key order); `parseMcpConfig` re-validates a last copy byte for byte, with the same decoded key scan |
| `src/launch/mcp-config.ts` | The router's MCP list on a launch: `mcpEnabled` (`CLAUDES_MCP` = 0/off/false/no turns it off), `routerMcp` (fetch + validate, never throws: servers / none / unavailable / invalid), `launchMcpConfigPath` (`mcp.<profile>.<digest>.json`, the digest a sha256 of the router's origin, so a profile re-pointed at another router never reuses the previous router's copy) and `prepareMcpConfig`, which writes that file through `writePrivateFile` only when it changed (an empty list on 404, never a delete) or falls back to the last copy that passes `readPrivateFile` and `parseMcpConfig`, else to no file, with one note — except a 404 whose empty list cannot be written, which gets no file (never the list the router withdrew) |
| `src/launch/` | The passthrough to `claude`: `run.ts` resolves the executable, writes or reuses the content-addressed settings file and spawns, forwarding `SIGINT`/`SIGTERM`/`SIGHUP`; `argv.ts` builds the child argv (refusing `--settings`, `--key` and any key-shaped token; the MCP config is one `--mcp-config=<path>` element); `env.ts` strips creds by name & value; `settings.ts` generates the `--settings` payload (claude.ai connectors off); `settings-file.ts` names, sweeps and refuses that file; `preflight.ts` holds the router health check, its notes and the invalid-version refusal; `provider-switches.ts` the switch list; `unsupported.ts` the features turned off; `run-harness.ts` the framework-free launch fixtures |
| `src/doctor/` | One module per check (`checks/{runtime,config,router,mcp,conflicts,wiring,live,effective-model}.ts`) plus `results.ts` (`CheckResult`, `anyFailed`), `run-proc.ts` (the spawn seam), `claude-version.ts` (`MIN_CLAUDE_VERSION`), `stub-server.ts` (the recording router) and `harness.ts` (fixtures) |
| `src/router/client.ts` | `/healthz` and `/v1/models` (a `billing_class` outside `BILLING_CLASSES`, or a `billing_classes` set holding one, is dropped, never refused), 10 s timeout, body cap 1 MiB, `redirect: "error"`; `scrub`, `RouterError`, `isRouterError` and `errorName` are defined in `router/errors.ts` and re-exported here; `request`, `readBodyCapped` (with an optional tighter cap), `cancelUnreadBody` and `isTimeoutName` are exported for `router/manifest.ts` |
| `src/router/errors.ts` | Defines `scrub`, `RouterError` (`status`/`timedOut`/`tlsVerifyCode`/`invalidVersion`), the trap-safe `isRouterError` and the class-shaped-only `errorName`; no `err.message` is ever interpolated, because Node's `fetch` quotes header values verbatim |
| `src/router/manifest.ts` | `fetchManifest`: GET `<baseUrl>/.well-known/claudes/mcp.json` with no credential, through the client's `request` (`redirect: "error"`, the caller's timeout) and `readBodyCapped` (64 KiB); 200 → body, 404 → none, any other status, network error, timeout or redirect → unavailable, oversize → invalid; reasons are fixed phrases or statuses, never the URL; never throws |
| `src/test-support/fixtures.ts` | Framework-free shared fake `ROUTER`/`KEY` fixtures used by tests and harnesses |
| `src/test-support/redact.ts` | `assertNoKeyFragment` (no 8-char window of the key body may appear in any output) |
| `src/test-support/readme-table.ts` | Parses README.md's "Refusals and exit codes" table into rows (`exit`, `when`, `message`); code-span messages are unquoted and `(message above)` resolves to the router-down block |
| `src/test-support/agent-cli-flags.ts` | Shared agent CLI flag inventory for documentation and refusal guards |
| `src/test-support/fixtures.test.ts` | Shared fixture contract tests |
| `src/test-support/readme-table.test.ts` | README refusal-table parser tests |
| `src/agent-cli-flags-refusals.test.ts` | Agent CLI flag refusal regressions |
| `src/claude-structure.test.ts` | Structure target existence and recursive src/bin coverage guard, plus the CLAUDE.md size budget |
| `src/docs-index.test.ts` | Documentation index guard |
| `src/public-tree.test.ts` | Public-tree guard: no tracked file names an internal service on our own domain or carries one of the platform's own identifiers, and the tracked `.mcp.json` names no credential |
| `src/main.test.ts` | CLI entry and dispatch integration tests, plus the uninstall drill (install, login, a session, an uninstall, the `~/.claude` checksum) |
| `src/dispatch.test.ts` | Pure argv dispatch tests |
| `src/help.test.ts` | Help-output contract tests: every scope names exactly its own flags, the command help reuses the commands' usage strings, and no text carries a key or a deployment hostname |
| `src/version.test.ts` | Package version drift guard |
| `src/tiers.test.ts` | Model parsing and tier resolution tests |
| `src/readme.test.ts` | README contract tests, plus the uninstall-drill record guard: the README's drill steps and the record in `docs/uninstall-drill.md` must name all seven drill results, and the two checksum-bearing rows must carry a digest or say "absent" |
| `src/readme-refusals.test.ts` | README refusal messages and exit codes checked against live behaviour |
| `src/commands/doctor.test.ts` | Doctor command orchestration tests |
| `src/commands/key.test.ts` | Key command safety and refusal tests |
| `src/commands/update.test.ts` | Update command decisions, refusals, owner detection, child environment and install verification tests |
| `src/commands/update-registry.test.ts` | Registry lookup bounds, version validation and comparison tests |
| `src/commands/profile.test.ts` | Profile command refusal tests |
| `src/commands/statusline.test.ts` | Status-line rendering and command tests |
| `src/commands/key.spawn.test.ts` | Key command subprocess tests |
| `src/commands/login-args.test.ts` | Login argv validation tests |
| `src/commands/login-input.test.ts` | Secret input reader tests |
| `src/commands/login-output.test.ts` | Login output and redaction tests |
| `src/commands/login.test.ts` | Login command tests |
| `src/commands/run-login.test.ts` | Login flow integration tests |
| `src/config/load.test.ts` | Config loading and missing-config tests |
| `src/config/paths.test.ts` | Config path resolution tests |
| `src/config/private-file.test.ts` | Atomic private-file safety tests |
| `src/config/schema.test.ts` | Config schema validation tests |
| `src/config/store.test.ts` | Config persistence and trust checks |
| `src/router/client.test.ts` | Router health and model request tests |
| `src/router/errors.test.ts` | Router error classification and scrubbing tests |
| `src/router/manifest.test.ts` | MCP list fetch tests: no credential, redirect refusal, status, timeout, oversize and error-shape outcomes |
| `src/launch/mcp-manifest.test.ts` | MCP list allow-list tests: deterministic rendering, one test per refusal or skip, notes never repeating a value, last-copy re-validation |
| `src/launch/mcp-config.test.ts` | MCP toggle, outcome mapping, origin-bound file name, write and last-copy fallback tests |
| `src/launch/run-mcp.test.ts` | Launch MCP list tests: argv placement per launch class, `CLAUDES_MCP`, file mode and rewrite-only-on-change, 404, last-copy fallbacks (never another router's), unchanged exit codes, temp sweep |
| `src/doctor/checks/mcp.test.ts` | Doctor MCP check tests: every outcome, names only, never FAIL, callback ports free / taken / unknown (one held for real) |
| `scripts/build.ts` | `Bun.build({ target: "node" })` of `src/main.ts` → `dist/claudes.js`, prepends `#!/usr/bin/env node`, `chmod 755` |
| `bin/check` | Gate: `bin/check-bun-versions` (bun-pin agreement) → biome (`--error-on-warnings`) → tsc on both tsconfigs → `bun test` → build → shebang/version/exit-code smoke (no `bunx` — it silently auto-installs unrelated npm packages) |
| `bin/check-bun-versions` | Refuses drift between the Bun version pins |
| `bin/check-bun-versions.test.ts` | Bun pin agreement and drift regressions |
| `bin/check.test.ts` | Gate smoke and leak-guard regressions |
| `bin/setup` | Frozen dependency setup with pin checks and install diagnostics |
| `bin/setup.test.ts` | Setup dependency and failure diagnostics tests |
| `bin/dev` | No-op development service entry point |
| `bin/stop` | No-op service shutdown entry point |
| `.github/workflows/ci.yml` | CI matrix: ubuntu-latest + macos-latest × Node 22 + 24; `bun install --frozen-lockfile` then `bin/check` |
| `.github/workflows/release.yml` | npm trusted publishing via OIDC; tag must equal `v` + `package.json` version, must be on `origin/main`, tarball verified to contain exactly `dist/claudes.js`, `package.json`, `README.md`, `LICENSE`; pre-releases refused; digest-verified pinned npm 12.2.0 |

## Coverage rule

Every regular file under `src/` and `bin/` must have an exact-file row or a real directory ancestor row in the table above. Directory rows cover descendants recursively, matching slash boundaries (`src/launch/` does not cover `src/launch-extra/`). Purpose references, dependency prose and test naming conventions do not provide coverage; update the table when adding or moving a file. `src/claude-structure.test.ts` enforces coverage and target existence.

## Dependency direction

The live import graph under `src/`, checkable with `grep -nE 'from "\.\.?/' <file>` — this also catches the closing `} from "…";` line of a multi-line import (e.g. `src/launch/run.ts:26`) and `export { … } from "…";` re-exports (e.g. `src/config/store.ts:15`), both of which `grep '^import .*from "\.'` misses:

- `main.ts → commands/{doctor,key,login,profile,statusline,update}.ts | dispatch.ts | help.ts | launch/run.ts | version.ts`
- `dispatch.ts → config/profile.ts`
- `help.ts → commands/{doctor,login-args,update}.ts | dispatch.ts`
- `commands/statusline.ts → config/{load,paths,profile,schema}.ts | launch/env.ts`
- `commands/doctor.ts → config/{load,paths}.ts | doctor/checks/*.ts | doctor/{results,run-proc,stub-server}.ts | launch/provider-switches.ts | launch/run.ts | router/{client,errors}.ts | version.ts`
- `commands/key.ts → config/{load,paths}.ts | launch/provider-switches.ts`
- `commands/profile.ts → config/{load,paths,private-file,profile,schema}.ts | launch/{catalog,provider-switches,settings-file}.ts | router/{client,errors}.ts`
- `commands/login.ts → commands/login-{args,input}.ts | config/{paths,schema,store}.ts | launch/provider-switches.ts | router/client.ts | tiers.ts`
- `commands/login-harness.ts → config/paths.ts | router/client.ts | test-support/{fixtures,redact}.ts | commands/login.ts`
- `commands/update.ts → commands/update-registry.ts | config/{paths,schema}.ts | doctor/run-proc.ts | launch/{env,run}.ts | router/client.ts | version.ts`
- `commands/update-registry.ts → router/{client,errors}.ts`
- `launch/run.ts → config/{load,paths,schema}.ts | router/{client,errors}.ts | launch/{argv,catalog,env,mcp-config,preflight,provider-switches,session-model,settings,settings-file,subcommands}.ts`
- `launch/mcp-config.ts → config/{paths,private-file,schema}.ts | router/{client,manifest}.ts | launch/mcp-manifest.ts`
- `launch/mcp-manifest.ts → config/schema.ts | launch/argv.ts`
- `launch/settings-file.ts → config/{errors,paths,private-file}.ts | router/errors.ts`
- the other `launch/*` modules reach only `config/{paths,schema,errors}.ts`, `router/{client,errors}.ts` and each other — except the test fixture module `launch/run-harness.ts → config/{paths,schema,store}.ts | router/client.ts | test-support/fixtures.ts | launch/run.ts`
- `config/store.ts → config/{errors,private-file,schema}.ts`
- `config/load.ts → config/{paths,schema,store}.ts`
- `config/private-file.ts → config/errors.ts`
- `router/client.ts → router/errors.ts`
- `router/manifest.ts → router/client.ts`
- `doctor/checks/* → doctor/claude-version.ts | doctor/results.ts | doctor/run-proc.ts | doctor/stub-server.ts | the modules above` (notably `doctor/checks/config.ts → commands/login.ts` for `REDACTED_KEY`, and `doctor/checks/mcp.ts → launch/mcp-config.ts`)
- `doctor/harness.ts → config/schema.ts | doctor/run-proc.ts | test-support/fixtures.ts`
- `test-support/redact.ts → config/schema.ts`

Tests live as `*.test.ts` next to the source they exercise; `tsconfig.build.json` excludes `**/*.test.ts`, `tsconfig.json` includes them. `src/claude-structure.test.ts` parses only the Structure table and ignores this prose, so nothing fails when an edge here goes stale: re-check it with the `grep` above when you add or move an import.

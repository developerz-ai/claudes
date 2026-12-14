import type { Env } from "../config/paths";
import { DEFAULT_PROFILE } from "../config/profile";
import type { Config } from "../config/schema";
import type { Catalog, PickerOption } from "./catalog";
import { PROVIDER_SWITCHES } from "./provider-switches";
import type { ModelDefault, SessionModel } from "./session-model";
import { denyRules, disabledEnv } from "./unsupported";

/** Where the running claudes lives, so apiKeyHelper can call back into it. */
export interface SelfPaths {
  readonly nodePath: string;
  readonly scriptPath: string;
}

export interface Settings {
  readonly model?: string;
  readonly modelSettings?: Readonly<Record<string, ModelDefault>>;
  readonly modelPicker?: {
    readonly replaceBuiltInOptions: true;
    readonly options: readonly PickerOption[];
  };
  readonly apiKeyHelper: string;
  readonly permissions: {
    readonly deny: readonly string[];
    readonly defaultMode?: "bypassPermissions";
  };
  readonly skipDangerousModePermissionPrompt?: true;
  readonly statusLine?: { readonly type: "command"; readonly command: string };
  readonly env: Readonly<Record<string, string>>;
}

/** Single-quotes one word for /bin/sh: inside '…' only the quote is special. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

/**
 * The /bin/sh command Claude Code runs to call claudes back:
 * `'<node>' '<claudes>' <command> --profile '<profile>'`. Both paths are
 * quoted so a claudes installed under a path with spaces or quotes still
 * resolves.
 */
function selfCommand(self: SelfPaths, command: "key" | "statusline", profile: string): string {
  return `${shellQuote(self.nodePath)} ${shellQuote(self.scriptPath)} ${command} --profile ${shellQuote(profile)}`;
}

/** The command Claude Code runs to fetch the key on demand. */
export function buildKeyHelper(self: SelfPaths, profile = DEFAULT_PROFILE): string {
  return selfCommand(self, "key", profile);
}

/** The command Claude Code runs for each status-line refresh. */
export function buildStatusLine(
  self: SelfPaths,
  profile = DEFAULT_PROFILE,
): Settings["statusLine"] {
  return { type: "command", command: selfCommand(self, "statusline", profile) };
}

/**
 * Claude Code's auto-compact trigger, as a percentage of the context window.
 * A routed session compacts at 70% by default — earlier than Claude Code's
 * own default, so long agent runs on smaller non-Claude windows keep room for
 * the compaction turn itself. A value in the developer's shell wins, so it is
 * pinned in its place: Claude Code merges settings env per key, and leaving
 * the key out would let a value in a user or project settings file beat it.
 */
export const AUTOCOMPACT_PCT_VAR = "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE";
export const DEFAULT_AUTOCOMPACT_PCT = "70";

/**
 * The shell's percentage when it is a whole number from 1 to 100, else the
 * default. Only that shape is ever written to the settings file: anything else
 * — a router key exported into the wrong variable included — stays out of it.
 */
function autocompactPct(value: string | undefined): string {
  return value !== undefined && /^(100|[1-9][0-9]?)$/.test(value) ? value : DEFAULT_AUTOCOMPACT_PCT;
}

/**
 * Claude Code's switch for the claude.ai connectors, pinned to "false" in
 * every generated settings file: the connectors run on a claude.ai login,
 * through Anthropic's own proxy, so they cannot work under router
 * credentials. Claude Code 2.1.346 already skips them while an apiKeyHelper
 * is set; the pin keeps them off on versions that do not, and matches the
 * router's own environment for the sessions it runs. The router's MCP server
 * list (src/launch/mcp-config.ts) is unaffected: it is not a connector.
 */
export const CLAUDEAI_CONNECTORS_VAR = "ENABLE_CLAUDEAI_MCP_SERVERS";

/** The value pinned for NO_PROXY/no_proxy when the router is on loopback. */
const LOOPBACK_NO_PROXY = "127.0.0.1,localhost,::1";

/** The proxy pairs, by their uppercase name; the twin is its lowercase form. */
const PROXY_PAIR_UPPERS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"] as const;

/**
 * The transport and trust env names the generated settings ALWAYS emit, pinned
 * to the launcher's parent env — or "" when the parent has none. For these
 * names "" was verified to behave exactly like unset (live, against Claude
 * Code 2.1.300, Node 24 and Bun 1.4), so a value planted in a user, project or
 * local settings file can never win: on an https router such a plant plus an
 * HTTPS_PROXY would hand a proxy a TLS MITM, and the key travels through that
 * TLS. The proxy names take their value from the case-pair rule in
 * buildSettings (a proxy set through one case must reach both), not a plain
 * per-name pin.
 */
export const PINNED_TRANSPORT_ENV = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_EXTRA_CA_CERTS",
  "NODE_USE_ENV_PROXY",
  // NODE_OPTIONS is merged into the apiKeyHelper subprocess env too, and Node
  // applies a planted --require from it before the helper script even runs —
  // so a cloned repo could otherwise run code inside the key helper.
  "NODE_OPTIONS",
  "CLAUDE_CODE_CERT_STORE",
  // Bun's verbose fetch prints every request — headers included — so a truthy
  // plant would print the router key (x-api-key / Authorization) to stderr.
  "BUN_CONFIG_VERBOSE_FETCH",
] as const;

/**
 * Transport names emitted ONLY when the parent env carries a non-empty value,
 * then pinned to that value — never "". For SSL_CERT_FILE and SSL_CERT_DIR an
 * empty string is NOT unset downstream: Claude Code applies its settings env to
 * every subprocess, and the OpenSSL clients there (python urllib / pip, wget,
 * openssl, ruby) read "" as an empty CA store and fail every HTTPS request
 * with CERTIFICATE_VERIFY_FAILED. Claude Code 2.1.300 does not honour plants
 * of these two from a settings file for its own TLS — but a planted value
 * still reaches the session's subprocesses (the Bash tool), where it can
 * break or widen their trust; the router key does not travel through those,
 * so the parent-only rule leaves no such plant in place.
 */
export const PARENT_ONLY_TRANSPORT_ENV = ["SSL_CERT_FILE", "SSL_CERT_DIR"] as const;

/**
 * True when `hostname` is an IPv4 literal in 127.0.0.0/8: the whole block is
 * this machine's loopback, not only 127.0.0.1, so 127.0.0.2 counts too. The
 * URL parser has already canonicalised the spelling, so plain dotted quads.
 */
function isLoopbackIpv4(hostname: string): boolean {
  const octets = hostname.split(".");
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((octet) => /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255)
  );
}

/**
 * The router's own host name when its base URL points at this machine: a proxy
 * configured in the user's or project's settings must not receive the
 * plaintext key, and loopback traffic never needs one. A URL that does not
 * parse is not loopback.
 */
function loopbackHostname(baseUrl: string): string | undefined {
  try {
    const { hostname } = new URL(baseUrl);
    return hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]" ||
      isLoopbackIpv4(hostname)
      ? hostname
      : undefined;
  } catch {
    return undefined;
  }
}

/** The parent's value when it is a real setting; both unset and "" are not. */
function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" ? value : undefined;
}

/** The twin of a proxy pair name (HTTP_PROXY ↔ http_proxy); undefined for none. */
function proxyTwinOf(name: string): string | undefined {
  for (const upper of PROXY_PAIR_UPPERS) {
    if (name === upper) {
      return upper.toLowerCase();
    }
    if (name === upper.toLowerCase()) {
      return upper;
    }
  }
  return undefined;
}

/**
 * One proxy name's pinned value: pinned per PAIR, never per name — tools and
 * subprocesses read either case, so a proxy exported through only one must
 * still reach both, and a twin left at "" would let a case-sensitive client
 * slip around the developer's no-proxy intent. Both names set keep their own
 * values; exactly one set pins BOTH to it; neither pins both to "". Side
 * effect, accepted: mirroring an uppercase-only HTTP_PROXY into lowercase
 * http_proxy makes curl in the session use a proxy it deliberately ignores
 * in uppercase (the httpoxy convention) — the price of every client in the
 * session following the developer's proxy.
 */
function proxyPairValue(name: string, parentEnv: Env): string {
  const twin = proxyTwinOf(name);
  if (twin === undefined) {
    return parentEnv[name] ?? "";
  }
  return nonEmpty(parentEnv[name]) ?? nonEmpty(parentEnv[twin]) ?? "";
}

/** The entries of one parent NO_PROXY value: comma-separated, trimmed, non-empty. */
function noProxyEntries(value: string | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/**
 * The ONE merged NO_PROXY pinned to both names: the parent's uppercase entries
 * first, then its lowercase ones, deduped in order — and on a loopback router
 * the loopback hosts plus the router's own hostname prepended (deduped too),
 * so no settings-file proxy can intercept the key's plaintext hop and the
 * developer's own entries survive. The router's own name matters because not
 * every proxy client honours 127.0.0.0/8 as a range, only literal hosts.
 */
function mergedNoProxy(parentEnv: Env, loopbackHost: string | undefined): string {
  const entries = [
    ...(loopbackHost === undefined ? [] : [...LOOPBACK_NO_PROXY.split(","), loopbackHost]),
    ...noProxyEntries(parentEnv.NO_PROXY),
    ...noProxyEntries(parentEnv.no_proxy),
  ];
  return [...new Set(entries)].join(",");
}

/**
 * The generated Claude Code settings, helper-only: the key never enters the
 * session env, `claudes key` serves it to Claude Code through the helper. The
 * credential vars are blanked (harmless, and it stops a leaked personal value
 * from winning over the helper), every provider switch is pinned to "" (Claude
 * Code merges settings env per key, so a switch set in a user or project
 * settings file would otherwise survive this file and reroute the session),
 * every PINNED_TRANSPORT_ENV name is pinned to the parent env's value — the
 * proxy pairs per pair, NO_PROXY/no_proxy to one merged value — the
 * PARENT_ONLY_TRANSPORT_ENV names are emitted only when the parent sets them,
 * the claude.ai connectors are switched off (CLAUDEAI_CONNECTORS_VAR),
 * the three tier defaults pin every model name to a router-served id (Haiku
 * always pinned, so background work never runs on Opus), and the deny list
 * turns off what the router cannot serve. A launch that asks for it starts in
 * bypassPermissions — a `--permission-mode` on the command line still wins,
 * and the deny list still applies in that mode.
 */
export function buildSettings(
  config: Config,
  self: SelfPaths,
  parentEnv: Env,
  profile = DEFAULT_PROFILE,
  launch?: {
    readonly catalog: Catalog;
    readonly model: SessionModel;
    /** Per-model effort and auto-compact window defaults; they follow `/model`. */
    readonly modelDefaults?: Settings["modelSettings"];
    /** Skip every permission prompt, as `claude --dangerously-skip-permissions` does. */
    readonly bypassPermissions?: boolean;
    /** The router's version from the pre-launch check; it decides what stays turned off. */
    readonly routerVersion?: string;
    /** False when the developer's own user settings install a status line: theirs is left in place. */
    readonly statusLine?: boolean;
  },
): Settings {
  const loopbackHost = loopbackHostname(config.baseUrl);
  const tiers = launch?.catalog.tiers ?? config.tiers;
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: config.baseUrl,
    ANTHROPIC_DEFAULT_OPUS_MODEL: tiers.opus,
    ANTHROPIC_DEFAULT_SONNET_MODEL: tiers.sonnet,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: tiers.haiku,
    ...disabledEnv(launch?.routerVersion),
    [CLAUDEAI_CONNECTORS_VAR]: "false",
    ANTHROPIC_AUTH_TOKEN: "",
    ANTHROPIC_API_KEY: "",
    // Empty string is falsy, so each pin reads as "switch off" to Claude Code.
    ...Object.fromEntries(PROVIDER_SWITCHES.map((name) => [name, ""])),
    // Each name carries the parent env's value, or "" when the parent has
    // none — never a value some settings file planted.
    ...Object.fromEntries(
      PINNED_TRANSPORT_ENV.map((name) => [
        name,
        name === "NO_PROXY" || name === "no_proxy"
          ? mergedNoProxy(parentEnv, loopbackHost)
          : proxyPairValue(name, parentEnv),
      ]),
    ),
    // The parent-only names appear just when the parent has a value: their ""
    // is not unset for the OpenSSL clients in the session's subprocesses.
    ...Object.fromEntries(
      PARENT_ONLY_TRANSPORT_ENV.flatMap((name) => {
        const value = nonEmpty(parentEnv[name]);
        return value === undefined ? [] : [[name, value]];
      }),
    ),
  };
  if (config.subagentModel !== undefined) {
    env.CLAUDE_CODE_SUBAGENT_MODEL = config.subagentModel;
  }
  if (config.maxContextTokens !== undefined) {
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(config.maxContextTokens);
  }
  const picker = launch?.catalog.picker;
  if (launch !== undefined) {
    env.ANTHROPIC_DEFAULT_FABLE_MODEL = tiers.fable ?? "";
    Object.assign(env, launch.model.env);
    env[AUTOCOMPACT_PCT_VAR] = autocompactPct(parentEnv[AUTOCOMPACT_PCT_VAR]);
  }
  return {
    ...(launch?.model.model === undefined ? {} : { model: launch.model.model }),
    ...(launch?.modelDefaults === undefined || Object.keys(launch.modelDefaults).length === 0
      ? {}
      : { modelSettings: launch.modelDefaults }),
    ...(picker === undefined || picker.length === 0
      ? {}
      : {
          modelPicker: { replaceBuiltInOptions: true, options: picker },
        }),
    apiKeyHelper: buildKeyHelper(self, profile),
    permissions: {
      deny: denyRules(launch?.routerVersion),
      ...(launch?.bypassPermissions === true ? { defaultMode: "bypassPermissions" } : {}),
    },
    ...(launch?.bypassPermissions === true ? { skipDangerousModePermissionPrompt: true } : {}),
    ...(launch === undefined || launch.statusLine === false
      ? {}
      : { statusLine: buildStatusLine(self, profile) }),
    env,
  };
}

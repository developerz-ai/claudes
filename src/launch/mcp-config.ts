import { createHash } from "node:crypto";
import { type Env, mcpConfigFile } from "../config/paths";
import {
  type PrivateWriteHooks,
  privateFileMatches,
  readPrivateFile,
  writePrivateFile,
} from "../config/private-file";
import type { Config } from "../config/schema";
import { errorName, type FetchLike } from "../router/client";
import { fetchManifest } from "../router/manifest";
import {
  type McpServer,
  parseManifest,
  parseMcpConfig,
  renderMcpConfig,
  type SkippedServer,
} from "./mcp-manifest";

/**
 * The router's MCP server list on a routed launch: fetched (no credential),
 * validated, written as Claude Code's MCP config next to the generated
 * settings — `mcp.<profile>.<origin digest>.json`, 0600 in the 0700 config
 * directory — and handed to Claude Code. The file doubles as the last good
 * copy: when the list cannot be fetched, or is refused, the copy the same
 * router published is reused if it still passes every check. Nothing here ever stops a launch or changes its exit code.
 */

/** `CLAUDES_MCP` set to one of these (any case) turns the router's MCP list off. */
const OFF_VALUES: ReadonlySet<string> = new Set(["0", "off", "false", "no"]);

/**
 * The largest generated file reused as the last copy: a 64 KiB list renders
 * pretty-printed, with explicit types, to less than this.
 */
const MAX_CACHED_BYTES = 256 * 1024;

/** How every note that hands the session no MCP config ends. */
const WITHOUT_ROUTER_SERVERS = "this session starts without the router's MCP servers";

/** True unless `CLAUDES_MCP` is 0, off, false or no, in any case. */
export function mcpEnabled(env: Env): boolean {
  const value = env.CLAUDES_MCP;
  return value === undefined || !OFF_VALUES.has(value.toLowerCase());
}

/** What the router's list came to; every reason is a fixed phrase, never a URL or a value. */
export type RouterMcp =
  | {
      readonly kind: "servers";
      readonly servers: readonly McpServer[];
      readonly skipped: readonly SkippedServer[];
    }
  | { readonly kind: "none" }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "invalid"; readonly reason: string };

/** Fetches and validates the router's list. Never throws. */
export async function routerMcp(
  config: Config,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<RouterMcp> {
  try {
    const answer = await fetchManifest(config.baseUrl, fetchImpl, timeoutMs);
    if (answer.kind !== "body") return answer;
    const parsed = parseManifest(answer.text, config.key);
    return parsed.ok
      ? { kind: "servers", servers: parsed.servers, skipped: parsed.skipped }
      : { kind: "invalid", reason: parsed.reason };
  } catch (err) {
    return { kind: "unavailable", reason: `could not connect (${errorName(err)})` };
  }
}

/** One skipped server, as a launch note and a doctor line say it. */
export function skippedNote(skipped: SkippedServer): string {
  return `the router's MCP server ${skipped.server} was skipped: ${skipped.reason}`;
}

/** Why the list could not be used this time, as a launch note and a doctor line begin it. */
export function unusableListReason(
  outcome: Extract<RouterMcp, { kind: "unavailable" | "invalid" }>,
): string {
  return outcome.kind === "unavailable"
    ? `the router's MCP server list could not be fetched (${outcome.reason})`
    : `the router's MCP server list was refused: ${outcome.reason}`;
}

export interface McpLaunch {
  /** The MCP config to hand Claude Code; undefined hands it none. */
  readonly path?: string;
  /** One line each, printed as launch notes. */
  readonly notes: readonly string[];
}

/**
 * Where a launch of `profile` against the router at `baseUrl` keeps its MCP
 * config: `mcp.<profile>.<digest>.json`, the digest naming the router's
 * origin. A profile re-pointed at another router (`claudes login --url`)
 * therefore never falls back to the previous router's list, and the previous
 * file stays where a detached session of that router may still read it.
 */
export function launchMcpConfigPath(dir: string, profile: string, baseUrl: string): string {
  const digest = createHash("sha256")
    .update("claudes mcp filename\0")
    .update(baseUrl)
    .digest("hex")
    .slice(0, 16);
  return mcpConfigFile(dir, profile, digest);
}

/**
 * Turns the outcome into the file Claude Code reads. A list (an empty one for
 * a router that publishes none) is written only when it differs from what is
 * already there; an unusable list falls back to the last copy this router
 * published, when that copy still passes the private-file checks and the
 * allow-list, else to no file. A 404 whose empty list cannot be written gets
 * no file at all: the last copy holds the very servers the router withdrew.
 * `hooks` is the private write's test seam.
 */
export function prepareMcpConfig(
  dir: string,
  profile: string,
  outcome: RouterMcp,
  config: Pick<Config, "baseUrl" | "key">,
  hooks?: PrivateWriteHooks,
): McpLaunch {
  const { key } = config;
  const path = launchMcpConfigPath(dir, profile, config.baseUrl);
  if (outcome.kind === "unavailable" || outcome.kind === "invalid") {
    return lastCopy(path, key, [], unusableListReason(outcome));
  }
  // A router that publishes no list still gets a file — an empty one — and
  // the file is never deleted: a detached session (/restart, --tmux,
  // background agents) re-reads the path this launch handed out, and Claude
  // Code refuses to start on an MCP config file that is not there.
  const servers = outcome.kind === "servers" ? outcome.servers : [];
  const notes = outcome.kind === "servers" ? outcome.skipped.map(skippedNote) : [];
  const payload = renderMcpConfig(servers);
  try {
    if (!privateFileMatches(path, payload)) {
      writePrivateFile(path, payload, {
        noun: "the MCP config",
        remedy: "remove it and launch again",
        hooks,
      });
    }
    return { path, notes };
  } catch (err) {
    const why = `the router's MCP server list could not be saved (${errnoOf(err)})`;
    if (outcome.kind === "none") {
      return { notes: [...notes, `${why}; ${WITHOUT_ROUTER_SERVERS}`] };
    }
    return lastCopy(path, key, notes, why);
  }
}

/** The last copy at `path` when it is still trustworthy, else no file; one note either way. */
function lastCopy(path: string, key: string, notes: readonly string[], why: string): McpLaunch {
  const text = readPrivateFile(path, MAX_CACHED_BYTES);
  if (text !== undefined && parseMcpConfig(text, key) !== undefined) {
    return { path, notes: [...notes, `${why}; using the last copy`] };
  }
  return { notes: [...notes, `${why}; ${WITHOUT_ROUTER_SERVERS}`] };
}

/** The errno-shaped `err.code`, falling back to the error's class name. */
function errnoOf(err: unknown): string {
  try {
    const code = (err as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) {
      return code;
    }
  } catch {
    // a throwing getter has no printable code
  }
  return errorName(err);
}

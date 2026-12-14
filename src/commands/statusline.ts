import { loadConfig } from "../config/load";
import type { Env } from "../config/paths";
import { DEFAULT_PROFILE, validProfileName } from "../config/profile";
import { keyFragmentOffset, ROUTER_KEY_PREFIX } from "../config/schema";
import { MODEL_WINDOWS_VAR } from "../launch/env";

const USAGE = "usage: claudes statusline [--profile <name>]";

/** Claude Code's payload is a few kilobytes; anything past this is not a status-line payload. */
export const MAX_INPUT_BYTES = 64 * 1024;

export const BAR_CELLS = 10;

/** How long the payload may take to arrive before the run gives up with no line. */
export const READ_TIMEOUT_MS = 2000;

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** The shape a model id may be printed in: anything else — control characters included — is not shown. */
const PRINTABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/+()[\]-]{0,63}$/;

const RESET = "\x1b[0m";

/** ANSI green under 70% of the auto-compact window, yellow to 89%, red from 90%. */
function barColor(used: number): string {
  if (used >= 90) return "\x1b[31m";
  if (used >= 70) return "\x1b[33m";
  return "\x1b[32m";
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** `48k`, `1M`: a token count in at most three significant figures. */
export function tokenLabel(tokens: number): string {
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${Number((tokens / 1000).toFixed(1))}k`;
  return `${Number((tokens / 1_000_000).toFixed(1))}M`;
}

/**
 * The status line for one payload of Claude Code's status-line JSON: one
 * line, no trailing newline, built only from values that passed a shape
 * check. Every field is optional — an empty or unfamiliar payload renders
 * an empty line rather than an error, because Claude Code blanks the bar on
 * any non-zero exit and prints whatever a zero exit produced.
 *
 * Segments, each dropped when its data is absent: the router profile (only
 * when it is not the default), the model id, the session's effort level, the
 * fast-mode marker, a context bar with the percentage of the auto-compact
 * window in use, and the tokens behind it over the context window.
 */
export function renderStatusLine(
  payload: unknown,
  profile = DEFAULT_PROFILE,
  windows: Readonly<Record<string, unknown>> = {},
): string {
  const segments: string[] = [];
  const root = record(payload);
  const model = record(root.model).id;
  if (typeof model === "string" && PRINTABLE_ID.test(model) && !model.includes(ROUTER_KEY_PREFIX))
    segments.push(model);
  const effort = record(root.effort).level;
  if (typeof effort === "string" && (EFFORT_LEVELS as readonly string[]).includes(effort)) {
    segments.push(`effort:${effort}`);
  }
  if (root.fast_mode === true) segments.push("fast");
  const context = record(root.context_window);
  const used = finite(context.used_percentage);
  if (used !== undefined) {
    const clamped = Math.min(100, Math.max(0, used));
    const filled = Math.round((clamped / 100) * BAR_CELLS);
    const bar = `${"▓".repeat(filled)}${"░".repeat(BAR_CELLS - filled)}`;
    const usage = record(context.current_usage);
    const counts = [
      usage.input_tokens,
      usage.cache_creation_input_tokens,
      usage.cache_read_input_tokens,
    ];
    const tokens = counts.every(
      (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
    )
      ? (counts as number[]).reduce((sum, value) => sum + value, 0)
      : undefined;
    const size = windowLabel(finite(context.context_window_size), model, windows);
    const detail =
      tokens !== undefined && Number.isFinite(tokens) && size !== undefined
        ? ` ${tokenLabel(tokens)}/${size}`
        : "";
    segments.push(`${barColor(clamped)}${bar}${RESET} ${Math.round(clamped)}%${detail}`);
  }
  if (segments.length > 0 && profile !== DEFAULT_PROFILE && validProfileName(profile)) {
    segments.unshift(`[${profile}]`);
  }
  return segments.join(" · ");
}

/**
 * The model's window, as a label. Claude Code reports the window it assumes,
 * which for a model it does not recognise is its own default, not the
 * router's: the launcher's per-model windows correct that. The smaller of the
 * two is shown, because Claude Code never works past its own figure; a model
 * the router lists without a size is shown as `?`, never as an assumed number.
 */
function windowLabel(
  reported: number | undefined,
  model: unknown,
  windows: Readonly<Record<string, unknown>>,
): string | undefined {
  // `claude-opus-4-8[1m]` is served as, and listed under, its undecorated id.
  const ids = typeof model === "string" ? [model, model.replace(/\[1m\]$/, "")] : [];
  const id = ids.find((candidate) => Object.hasOwn(windows, candidate));
  const routed = id === undefined ? undefined : windows[id];
  if (routed === null) return "?";
  const sizes = [reported, finite(routed)].filter((size) => size !== undefined && size > 0);
  return sizes.length === 0 ? undefined : tokenLabel(Math.min(...(sizes as number[])));
}

/** The launcher's per-model windows from the session environment; anything else is no windows. */
function parseWindows(text: string | undefined): Record<string, unknown> {
  try {
    return record(JSON.parse(text ?? "{}"));
  } catch {
    return {};
  }
}

export interface StatuslineDeps {
  /** The launcher's per-model windows (`CLAUDES_MODEL_WINDOWS`), as the session environment carries them. */
  readonly windows?: string;
  /**
   * The selected profile's key, or undefined when its config cannot be
   * loaded. The key is read for one reason: to check the line this command
   * is about to print. It never leaves the process.
   */
  readonly key: (profile: string) => string | undefined;
  /** The payload from stdin, or undefined when it could not be read whole within the size cap. */
  readonly read: () => Promise<string | undefined>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/**
 * `claudes statusline`: the command the generated settings install as
 * Claude Code's status line. It reads Claude Code's JSON from stdin and
 * prints one line. Only `--profile <name>` is accepted; anything else is a
 * usage refusal (exit 64) with no line, like `claudes key`.
 *
 * For a payload it always exits 0 — Claude Code blanks the bar on a non-zero
 * exit — and prints nothing when there is no line to print: no readable
 * config, an unreadable or malformed payload, an empty render. The payload
 * is Claude Code's, but its strings are not trusted as output: the line is
 * written only when it carries no window of the profile's key, the rule
 * every other output path in claudes follows.
 */
export async function runStatusline(
  argv: readonly string[],
  deps: StatuslineDeps,
): Promise<number> {
  let profile = DEFAULT_PROFILE;
  if (argv.length > 0) {
    const name = argv[1];
    if (argv[0] !== "--profile") {
      deps.stderr(`claudes statusline: unknown argument #1\n${USAGE}\n`);
      return 64;
    }
    if (!validProfileName(name) || argv.length !== 2) {
      deps.stderr("claudes statusline: expected exactly --profile <name>\n");
      return 64;
    }
    profile = name as string;
  }
  // A config that does not load gives no key to check the line against, and
  // the session cannot fetch the key either: nothing to print.
  try {
    const key = deps.key(profile);
    if (key === undefined) return 0;
    const text = await readWithin(deps);
    if (text === undefined) return 0;
    const payload: unknown = JSON.parse(text);
    const id = record(record(payload).model).id;
    if (typeof id === "string" && id.includes(ROUTER_KEY_PREFIX)) return 0;
    const line = renderStatusLine(payload, profile, parseWindows(deps.windows));
    if (line !== "" && keyFragmentOffset(line, key) === undefined) deps.stdout(`${line}\n`);
  } catch {
    // Nothing usable came in, or stdout went away with the session: no line to print.
  }
  return 0;
}

/**
 * The payload within the read timeout. A pipe that never closes must not
 * hold the bar hostage: Claude Code cancels a slow script, and every refresh
 * would start another. The timer is cleared either way, so a prompt payload
 * never keeps the process alive for the rest of the second.
 */
async function readWithin(deps: StatuslineDeps): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([deps.read(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads stdin up to the size cap; undefined when there is none or it is larger. */
async function readStdin(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) return undefined;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function realStatuslineDeps(env: Env = process.env): StatuslineDeps {
  return {
    windows: env[MODEL_WINDOWS_VAR],
    key: (profile) => {
      const loaded = loadConfig(env, profile);
      return loaded.ok ? loaded.config.key : undefined;
    },
    read: readStdin,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
}

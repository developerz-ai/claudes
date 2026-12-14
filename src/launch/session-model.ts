import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../config/paths";
import type { Config } from "../config/schema";
import type { EffortLevel } from "../router/client";
import { type ModelFamily, parseTierId } from "../tiers";
import { optionValue } from "./argv";
import { type Catalog, contextWindow } from "./catalog";
import { inheritedWindow, MODEL_WINDOWS_VAR, WINDOW_MARKER, WINDOW_VARS } from "./env";

const ALIASES = new Map<string, ModelFamily>([
  ["opus", "opus"],
  ["claude-opus", "opus"],
  ["sonnet", "sonnet"],
  ["claude-sonnet", "sonnet"],
  ["haiku", "haiku"],
  ["claude-haiku", "haiku"],
  ["fable", "fable"],
  ["claude-fable", "fable"],
] as const);

function bare(name: string): string {
  return name.endsWith("[1m]") ? name.slice(0, -4) : name;
}

function resolveModel(name: string, catalog: Catalog): string | undefined {
  const id = bare(name);
  if (id === "default") return catalog.tiers.opus;
  const alias = ALIASES.get(id);
  if (alias !== undefined) return catalog.tiers[alias];
  if (catalog.entries.has(name)) return name;
  return catalog.entries.has(id) ? id : undefined;
}

/**
 * A small JSON file, parsed; undefined when there is none, when it is not a
 * small regular file, or when it does not parse.
 */
function readJsonFile(path: string): unknown {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 2 ** 20) return undefined;
    const bytes = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size !== info.size) return undefined;
    return JSON.parse(bytes.toString("utf8", 0, size)) as unknown;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Claude Code's own user settings file (`~/.claude/settings.json`, or the one under CLAUDE_CONFIG_DIR). */
function userSettings(env: Env): unknown {
  const root =
    env.CLAUDE_CONFIG_DIR || (env.HOME?.startsWith("/") ? join(env.HOME, ".claude") : undefined);
  return root === undefined ? undefined : readJsonFile(join(root, "settings.json"));
}

export function readSavedModel(env: Env): string | undefined {
  const value = (userSettings(env) as { model?: unknown } | null)?.model;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Whether a `statusLine` value configures a command Claude Code can run. */
function isStatusLine(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const line = value as { type?: unknown; command?: unknown };
  return (
    line.type === "command" &&
    typeof line.command === "string" &&
    line.command.trim() !== "" &&
    !line.command.includes("\0")
  );
}

/** Enabled ordinary settings files; generated defaults must not replace their explicit choices. */
function settingsPaths(env: Env, cwd: string, args: readonly string[]): string[] {
  const sources = new Set(
    (optionValue(args, "--setting-sources") ?? "user,project,local").split(","),
  );
  const project = join(cwd, ".claude");
  const files: string[] = [];
  if (sources.has("local")) files.push(join(project, "settings.local.json"));
  if (sources.has("project")) files.push(join(project, "settings.json"));
  const root =
    env.CLAUDE_CONFIG_DIR || (env.HOME?.startsWith("/") ? join(env.HOME, ".claude") : undefined);
  if (sources.has("user") && root !== undefined) files.push(join(root, "settings.json"));
  return files;
}

/** Non-files cannot hold settings; unknown access failures must not authorize an override. */
function mayContainSettings(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** Preserve an enabled custom callback, including settings too large or unreadable to inspect. */
export function savedStatusLine(
  env: Env,
  cwd = process.cwd(),
  args: readonly string[] = [],
): boolean {
  return settingsPaths(env, cwd, args).some((path) => {
    const saved = readJsonFile(path);
    return saved === undefined ? mayContainSettings(path) : isStatusLine(record(saved).statusLine);
  });
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The smallest auto-compact window Claude Code accepts; it ignores a smaller
 * one and falls back to its own default, which is far larger.
 */
export const MIN_AUTO_COMPACT_WINDOW = 100_000;

export interface ModelDefault {
  readonly effortLevel?: EffortLevel;
  readonly autoCompactWindow?: number;
}

/**
 * The per-model defaults of the generated settings, keyed by model id, so
 * they follow a `/model` switch and reach a subagent on another model.
 *
 * `autoCompactWindow` is the router's window for every model that reports
 * one: Claude Code compacts against it and never past its own limit for the
 * model, so the router's figure is a ceiling, never a claim. A model the
 * router sizes at nothing gets no entry and keeps Claude Code's own default.
 * `effortLevel` is, for custom ids, the default the provider publishes through
 * the router; medium is only the fallback when there is none.
 *
 * Generated settings outrank the ordinary settings files, so a choice saved
 * there (`/autocompact` and `/effort` save per model) switches the matching
 * default off, and settings that cannot be inspected switch off all of them.
 */
export function modelDefaults(
  config: Config,
  catalog: Catalog,
  env: Env,
  args: readonly string[] = [],
  cwd = process.cwd(),
): Readonly<Record<string, ModelDefault>> {
  let effort = env.CLAUDE_CODE_EFFORT_LEVEL === undefined;
  // A profile override sizes every model through the environment instead.
  let windows = config.maxContextTokens === undefined;
  const settings: Record<string, unknown>[] = [];
  for (const path of settingsPaths(env, cwd, args)) {
    const saved = readJsonFile(path);
    if (saved === undefined && mayContainSettings(path)) return {};
    const value = record(saved);
    const savedEnv = record(value.env);
    if (value.effortLevel !== undefined || savedEnv.CLAUDE_CODE_EFFORT_LEVEL !== undefined)
      effort = false;
    if (value.autoCompactWindow !== undefined || savedEnv[WINDOW_VARS[0]] !== undefined)
      windows = false;
    settings.push(value);
  }
  const saved = (id: string, name: keyof ModelDefault): boolean =>
    settings.some((file) => record(record(file.modelSettings)[id])[name] !== undefined);
  const ids = new Set([...catalog.entries.keys(), ...Object.values(catalog.tiers)]);
  return Object.fromEntries(
    [...ids].flatMap((id) => {
      if (id === undefined) return [];
      const window =
        windows && !saved(id, "autoCompactWindow") ? contextWindow(catalog, id) : undefined;
      const entry: ModelDefault = {
        ...(effort && parseTierId(id) === undefined && !saved(id, "effortLevel")
          ? { effortLevel: catalog.entries.get(id)?.defaultEffort ?? "medium" }
          : {}),
        ...(window === undefined
          ? {}
          : { autoCompactWindow: Math.max(window, MIN_AUTO_COMPACT_WINDOW) }),
      };
      return Object.keys(entry).length === 0 ? [] : [[id, entry]];
    }),
  );
}

/**
 * Linux refuses to start a process with a variable of 128 KiB or more, and this
 * one only improves a label: a larger roster goes without it.
 */
const MAX_MODEL_WINDOWS = 64 * 1024;

/**
 * What the status line needs to size each model: the router's window, or null
 * for a custom model it does not size. A Claude model without one is left out,
 * because Claude Code knows its window.
 */
function routerWindows(catalog: Catalog): Record<string, number | null> {
  const windows: Record<string, number | null> = {};
  for (const id of catalog.entries.keys()) {
    const window = contextWindow(catalog, id);
    if (window !== undefined) windows[id] = window;
    else if (parseTierId(id) === undefined) windows[id] = null;
  }
  return windows;
}

export function explicitModel(args: readonly string[]): string | undefined {
  return optionValue(args, "--model");
}

export interface SessionModel {
  readonly model?: string;
  readonly launchId?: string;
  readonly window?: {
    readonly tokens: number;
    readonly source: "shell" | "profile override" | "router catalog";
  };
  readonly env: Readonly<Record<string, string>>;
  readonly notes: readonly string[];
}

export function sessionModel(
  config: Config,
  catalog: Catalog,
  parentEnv: Env,
  saved: string | undefined,
  explicit: string | undefined,
): SessionModel {
  const notes: string[] = [];
  const live = catalog.entries.size > 0;
  const savedId = saved === undefined ? undefined : resolveModel(saved, catalog);
  const explicitId = explicit === undefined ? undefined : resolveModel(explicit, catalog);
  const invalidSaved = live && saved !== undefined && savedId === undefined;
  if (explicit === undefined && invalidSaved)
    notes.push("the saved model is not served; starting on the opus tier");
  if (explicit !== undefined && live && explicitId === undefined)
    notes.push("the requested --model is not in the live catalog; passing it through");
  const launchId =
    explicit !== undefined
      ? (explicitId ?? explicit)
      : (savedId ?? (live ? undefined : saved) ?? catalog.tiers.opus);
  // The environment sizes the whole session, so it carries only what is meant
  // for every model: the shell's own values and the profile override. The
  // router's windows are per model (`modelDefaults`) and follow `/model`.
  const env: Record<string, string> = { ANTHROPIC_MODEL: "" };
  const generated: string[] = [];
  for (const name of WINDOW_VARS) {
    const inherited = inheritedWindow(parentEnv, name);
    if (inherited !== undefined && inherited !== "") env[name] = inherited;
    else if (config.maxContextTokens !== undefined) {
      env[name] = String(config.maxContextTokens);
      generated.push(name);
    }
  }
  env[WINDOW_MARKER] = generated.join(",");
  // A limit set for the whole session is what Claude Code reports: no router figure may hide it.
  const windows = JSON.stringify(env[WINDOW_VARS[1]] === undefined ? routerWindows(catalog) : {});
  env[MODEL_WINDOWS_VAR] = Buffer.byteLength(windows) > MAX_MODEL_WINDOWS ? "{}" : windows;
  // The auto-compact window, when the environment sets one, overrides every
  // model's own; without it only a custom model follows the context limit.
  const windowName =
    env[WINDOW_VARS[0]] !== undefined ||
    (launchId !== undefined && parseTierId(launchId) !== undefined)
      ? WINDOW_VARS[0]
      : WINDOW_VARS[1];
  const routed = launchId === undefined ? undefined : contextWindow(catalog, launchId);
  const tokens = Number(env[windowName] ?? routed);
  const source =
    env[windowName] === undefined
      ? "router catalog"
      : generated.includes(windowName)
        ? "profile override"
        : "shell";
  return {
    model: explicit === undefined && invalidSaved ? "opus" : undefined,
    launchId,
    window: Number.isSafeInteger(tokens) && tokens > 0 ? { tokens, source } : undefined,
    env,
    notes,
  };
}

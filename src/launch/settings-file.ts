import { createHmac } from "node:crypto";
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { ConfigError } from "../config/errors";
import { settingsFile } from "../config/paths";
import { privateFileMatches, writePrivateFile } from "../config/private-file";
import { errorName } from "../router/errors";

const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const GENERATED_NAME = /^settings\.([a-z0-9][a-z0-9-]{0,31})\.[0-9a-f]{16}\.json(?:\.tmp-.+)?$/;
/** The generated MCP configs, one per profile and router origin (and their temp siblings). */
const MCP_NAME = /^mcp\.([a-z0-9][a-z0-9-]{0,31})\.[0-9a-f]{16}\.json(?:\.tmp-.+)?$/;
/**
 * writePrivateFile's `<path>.tmp-…` siblings: generated settings (per-pid and
 * per-digest), the generated MCP configs (per profile and origin), the config files
 * (default and named profiles) and the active profile marker. A crash
 * between the temp write and the rename strands one; the config ones hold
 * the router key.
 */
const TEMP_NAME =
  /^(?:(?:settings\.[1-9]\d*|settings\.[a-z0-9][a-z0-9-]{0,31}\.[0-9a-f]{16}|mcp\.[a-z0-9][a-z0-9-]{0,31}\.[0-9a-f]{16}|config(?:\.[a-z0-9][a-z0-9-]{0,31})?)\.json|active-profile)\.tmp-.+$/;

export function launchSettingsPath(
  dir: string,
  profile: string,
  payload: string,
  key: string,
): string {
  const digest = createHmac("sha256", key)
    .update("claudes settings filename\0")
    .update(payload)
    .digest("hex")
    .slice(0, 16);
  return settingsFile(dir, profile, digest);
}

export function writeLaunchSettings(path: string, payload: string): void {
  if (privateFileMatches(path, payload)) return;
  writePrivateFile(path, payload, {
    noun: "settings",
    remedy: 'remove it and re-run "claudes login"',
  });
}

/**
 * Detached sessions may need any completed settings file. Sweep only old
 * atomic-write leftovers — of settings, MCP config, config and active-profile
 * writes.
 */
export function sweepStaleLaunchSettings(dir: string, now = Date.now()): void {
  let names: string[];
  const uid = process.getuid?.();
  try {
    const directory = lstatSync(dir);
    if (
      !directory.isDirectory() ||
      (directory.mode & 0o077) !== 0 ||
      (uid !== undefined && directory.uid !== uid)
    )
      return;
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!TEMP_NAME.test(name)) continue;
    const path = `${dir}/${name}`;
    try {
      const stat = lstatSync(path);
      if (
        stat.isFile() &&
        (uid === undefined || stat.uid === uid) &&
        now - stat.mtimeMs > TEMP_MAX_AGE_MS
      ) {
        unlinkSync(path);
      }
    } catch {
      // A later launch can retry, unless another process has already removed it.
    }
  }
}

/**
 * Removes a profile's generated files: its settings files and its MCP configs
 * (one per router it was used with).
 * Called only inside the profile mutation lock and a verified private directory.
 */
export function removeProfileSettings(dir: string, profile: string): void {
  const uid = process.getuid?.();
  for (const name of readdirSync(dir)) {
    if (GENERATED_NAME.exec(name)?.[1] !== profile && MCP_NAME.exec(name)?.[1] !== profile) {
      continue;
    }
    const path = `${dir}/${name}`;
    try {
      const stat = lstatSync(path);
      if (stat.isFile() && (uid === undefined || stat.uid === uid)) unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/**
 * The reason a settings write failed, for the refusal message: a ConfigError
 * already carries a key-free, remedy-bearing message of its own; anything
 * else is named by its errno-shaped `code` when it has one.
 */
export function settingsWriteError(err: unknown, settingsPath: string): string {
  if (err instanceof ConfigError) {
    return err.message;
  }
  return `claudes: could not write the settings file at ${settingsPath} (${errnoOf(err)})`;
}

/** The errno-shaped `err.code`, falling back to the error's class name. */
function errnoOf(err: unknown): string {
  try {
    const code = (err as { readonly code?: unknown }).code;
    if (typeof code === "string") {
      return code;
    }
  } catch {
    // a throwing getter has no printable code
  }
  return errorName(err);
}

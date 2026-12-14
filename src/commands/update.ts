import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import type { Env } from "../config/paths";
import { ROUTER_KEY_PREFIX } from "../config/schema";
import { type RunProc, realRunProc } from "../doctor/run-proc";
import { buildChildEnv } from "../launch/env";
import { resolveExecutable, runningScriptPath } from "../launch/run";
import type { FetchLike } from "../router/client";
import { VERSION } from "../version";
import { isNewer, latestVersion, PACKAGE_NAME } from "./update-registry";

/** The one usage text: the refusal quotes it, and the help output reuses it. */
export const USAGE = "usage: claudes update [--check]";

export const UPDATE_FLAGS = ["--check"] as const;

/** `claudes update` used to reach Claude Code's own command, so every answer says where that went. */
const CLAUDE_CODE_NOTE = "Claude Code itself updates separately: claude update\n";

const INSTALLED_SCRIPT = `/node_modules/${PACKAGE_NAME}/dist/claudes.js`;
const PROBE_TIMEOUT_MS = 30_000;

export interface InstallOptions {
  readonly env: Env;
  readonly cwd?: string;
}

export interface UpdateDeps {
  readonly env: Env;
  /** The running version. */
  readonly version: string;
  readonly nodePath: string;
  /** The realpath of the running script: its layout names the package manager. */
  readonly scriptPath: string;
  readonly fetch: FetchLike;
  readonly resolveExecutable: (name: string, env: Env) => string | undefined;
  /** Runs the quiet probes: npm's global prefix and the installed version. */
  readonly runProc: RunProc;
  /** Runs the install with its output on the terminal; resolves whether it exited 0. */
  readonly install: (
    command: string,
    args: readonly string[],
    options: InstallOptions,
  ) => Promise<boolean>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** `root` is npm's global prefix, or bun's BUN_INSTALL directory. */
interface Layout {
  readonly manager: "npm" | "bun";
  readonly root: string;
}

/**
 * `claudes update`: installs the latest published version with the package
 * manager that owns the running copy, then asks the installed copy for its
 * version. It needs no config and no key, and refuses rather than guess when
 * the copy's owner is unclear.
 */
export async function runUpdate(argv: readonly string[], deps: UpdateDeps): Promise<number> {
  const check = argv[0] === "--check";
  const accepted = check ? 1 : 0;
  if (argv.length > accepted) {
    deps.stderr(`claudes update: unknown argument #${accepted + 1}\n${USAGE}\n`);
    return 64;
  }

  const latest = await latestVersion(deps.fetch);
  if (!latest.ok) {
    deps.stderr(
      `claudes update: could not read the latest version from the npm registry (${latest.reason})\n`,
    );
    return 69;
  }
  const target = latest.version;
  if (!isNewer(target, deps.version)) {
    deps.stdout(
      target === deps.version
        ? `claudes ${deps.version} is already up to date\n`
        : `claudes ${deps.version} is newer than the latest published version, ${target}; nothing to do\n`,
    );
    deps.stdout(CLAUDE_CODE_NOTE);
    return 0;
  }
  if (check) {
    deps.stdout(
      `claudes ${target} is available (installed: ${deps.version}); run claudes update\n`,
    );
    deps.stdout(CLAUDE_CODE_NOTE);
    return 0;
  }
  return await installVersion(target, deps);
}

async function installVersion(target: string, deps: UpdateDeps): Promise<number> {
  const layout = layoutOf(deps.scriptPath);
  if (layout === undefined) {
    return refuseUnknownOwner(target, deps);
  }
  const { manager } = layout;
  const env = withoutCredentials(deps.env);
  const command = deps.resolveExecutable(manager, env);
  if (command === undefined) {
    deps.stderr(
      `claudes update: ${manager} not found on PATH; once it is, run: ${byHand(manager, target)}\n`,
    );
    return 127;
  }
  if (manager === "npm" && !(await npmOwns(layout.root, command, env, deps.runProc))) {
    return refuseUnknownOwner(target, deps);
  }

  deps.stdout(`updating claudes ${deps.version} to ${target} with ${manager}\n`);
  const options = manager === "bun" ? bunOptions(layout.root, env) : { env };
  if (!(await deps.install(command, installArgs(target), options))) {
    deps.stderr(`claudes update: the install failed; run it by hand: ${byHand(manager, target)}\n`);
    return 1;
  }

  const reported = await deps.runProc(deps.nodePath, [deps.scriptPath, "--version"], {
    env,
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (reported.code !== 0 || reported.stdout.trim() !== target) {
    deps.stderr(
      `claudes update: ${manager} finished, but the installed claudes does not report version ${target}\n`,
    );
    return 1;
  }
  deps.stdout(`claudes is now ${target}\n`);
  deps.stdout(CLAUDE_CODE_NOTE);
  return 0;
}

/**
 * The global layout the running script sits in. A checkout, a linked build
 * (its realpath is the checkout), a project dependency and the other package
 * managers' stores match neither shape.
 */
function layoutOf(scriptPath: string): Layout | undefined {
  if (!scriptPath.endsWith(INSTALLED_SCRIPT)) return undefined;
  const parent = scriptPath.slice(0, -INSTALLED_SCRIPT.length);
  for (const [manager, suffix] of [
    ["bun", "/install/global"],
    ["npm", "/lib"],
  ] as const) {
    if (parent.endsWith(suffix)) {
      return { manager, root: parent.slice(0, -suffix.length) || "/" };
    }
  }
  return undefined;
}

/**
 * Whether the npm on PATH installs into `root`. Other tools (Volta, mise, a
 * second Node) keep npm-shaped trees too; installing there with this npm would
 * update a different copy.
 */
async function npmOwns(root: string, npm: string, env: Env, runProc: RunProc): Promise<boolean> {
  const answer = await runProc(npm, ["prefix", "-g"], { env, timeoutMs: PROBE_TIMEOUT_MS });
  if (answer.code !== 0) return false;
  try {
    return realpathSync(answer.stdout.trim()) === root;
  } catch {
    return false; // no such directory: not the one the running script is in
  }
}

/**
 * Bun takes its global directory from the environment, so it is pinned to the
 * running copy's. The install runs from there too: bun reads the working
 * directory's bunfig.toml and .npmrc, which could name another registry.
 */
function bunOptions(root: string, env: Env): InstallOptions {
  return {
    env: { ...env, BUN_INSTALL: root, BUN_INSTALL_GLOBAL_DIR: `${root}/install/global` },
    cwd: root,
  };
}

/** The launcher's strip, plus any variable holding a router key: no config is read to know which. */
function withoutCredentials(parent: Env): Env {
  return Object.fromEntries(
    Object.entries(buildChildEnv(parent)).filter(
      ([name, value]) => !name.includes(ROUTER_KEY_PREFIX) && !value?.includes(ROUTER_KEY_PREFIX),
    ),
  );
}

function installArgs(version: string): string[] {
  return ["install", "-g", `${PACKAGE_NAME}@${version}`];
}

function byHand(manager: Layout["manager"], version: string): string {
  return [manager, ...installArgs(version)].join(" ");
}

function refuseUnknownOwner(target: string, deps: UpdateDeps): number {
  deps.stderr(
    `claudes update: cannot tell which package manager installed this copy; update it with the one that did: ${byHand("npm", target)} or ${byHand("bun", target)}\n`,
  );
  return 64;
}

/** Injectables for the real process; what main.ts passes to runUpdate(). */
export function realUpdateDeps(): UpdateDeps {
  return {
    env: process.env,
    version: VERSION,
    nodePath: process.execPath,
    scriptPath: runningScriptPath(),
    fetch: (url, init) => fetch(url, init),
    resolveExecutable,
    runProc: realRunProc,
    install: (command, args, options) =>
      new Promise((resolve) => {
        const child = spawn(command, [...args], {
          ...options,
          stdio: ["ignore", "inherit", "inherit"],
        });
        child.on("close", (code) => resolve(code === 0));
        child.on("error", () => resolve(false));
      }),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
}

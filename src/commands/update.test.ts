import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ProcResult } from "../doctor/run-proc";
import { KEY } from "../test-support/fixtures";
import { assertNoKeyFragment } from "../test-support/redact";
import { type InstallOptions, realUpdateDeps, runUpdate, type UpdateDeps } from "./update";

const PACKAGE = "@developerz.ai/claudes";
const SCRIPT = `node_modules/${PACKAGE}/dist/claudes.js`;
const CLAUDE_NOTE = "Claude Code itself updates separately: claude update\n";
const CANNOT_TELL =
  "claudes update: cannot tell which package manager installed this copy; update it with the one that did: " +
  `npm install -g ${PACKAGE}@0.6.0 or bun install -g ${PACKAGE}@0.6.0\n`;

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "claudes-update-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Installed {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: InstallOptions;
}

interface Drive {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly installs: readonly Installed[];
  readonly probes: readonly (readonly string[])[];
}

function exited(stdout: string, code = 0): ProcResult {
  return { ok: true, code, signal: null, timedOut: false, stdout };
}

interface World {
  readonly latest?: string;
  /** What `npm prefix -g` answers; the scratch root unless overridden. */
  readonly npmPrefix?: ProcResult;
  /** What the script reports once the install ran. */
  readonly reports?: ProcResult;
  readonly installOk?: boolean;
  readonly deps?: Partial<UpdateDeps>;
}

/** An update from 0.5.0 whose registry, package managers and reinstalled script are fakes. */
async function drive(argv: readonly string[], world: World = {}): Promise<Drive> {
  const out: string[] = [];
  const err: string[] = [];
  const installs: Installed[] = [];
  const probes: string[][] = [];
  const code = await runUpdate(argv, {
    env: { PATH: "/fake/bin", HOME: root },
    version: "0.5.0",
    nodePath: "/fake/node",
    scriptPath: join(root, "lib", SCRIPT),
    fetch: async () => new Response(JSON.stringify({ version: world.latest ?? "0.6.0" })),
    resolveExecutable: (name) => `/fake/bin/${name}`,
    runProc: async (command, args) => {
      probes.push([command, ...args]);
      return command === "/fake/node"
        ? (world.reports ?? exited("0.6.0\n"))
        : (world.npmPrefix ?? exited(`${root}\n`));
    },
    install: async (command, args, options) => {
      installs.push({ command, args, options });
      return world.installOk ?? true;
    },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    ...world.deps,
  });
  return { code, out: out.join(""), err: err.join(""), installs, probes };
}

describe("claudes update: deciding", () => {
  test("the latest version already installed: nothing to do, whatever the layout", async () => {
    for (const argv of [[], ["--check"]]) {
      const result = await drive(argv, {
        latest: "0.5.0",
        deps: { scriptPath: "/src/claudes/dist/claudes.js" },
      });
      expect(result).toMatchObject({ code: 0, err: "", installs: [], probes: [] });
      expect(result.out).toBe(`claudes 0.5.0 is already up to date\n${CLAUDE_NOTE}`);
    }
  });

  test("a running version newer than the published one is never downgraded", async () => {
    const result = await drive([], { latest: "0.4.9" });
    expect(result).toMatchObject({ code: 0, err: "", installs: [] });
    expect(result.out).toBe(
      `claudes 0.5.0 is newer than the latest published version, 0.4.9; nothing to do\n${CLAUDE_NOTE}`,
    );
  });

  test("--check reports the newer version and installs nothing", async () => {
    const result = await drive(["--check"]);
    expect(result).toMatchObject({ code: 0, err: "", installs: [], probes: [] });
    expect(result.out).toBe(
      `claudes 0.6.0 is available (installed: 0.5.0); run claudes update\n${CLAUDE_NOTE}`,
    );
  });

  test("an unknown argument is refused by position, before any request", async () => {
    for (const [argv, position] of [
      [[KEY], 1],
      [["--check", KEY], 2],
      [["--check", "--check"], 2],
      [["--check=yes"], 1],
    ] as const) {
      const result = await drive(argv, {
        deps: {
          fetch: async () => {
            throw new Error("must not be reached");
          },
        },
      });
      expect(result).toMatchObject({ code: 64, out: "", installs: [] });
      expect(result.err).toBe(
        `claudes update: unknown argument #${position}\nusage: claudes update [--check]\n`,
      );
      assertNoKeyFragment(result.err, KEY);
    }
  });

  test("an unreadable registry is exit 69, with nothing installed", async () => {
    const result = await drive([], {
      deps: { fetch: async () => new Response("no", { status: 500 }) },
    });
    expect(result).toMatchObject({ code: 69, out: "", installs: [] });
    expect(result.err).toBe(
      "claudes update: could not read the latest version from the npm registry (HTTP 500)\n",
    );
  });
});

describe("claudes update: installing", () => {
  test("an npm global installation is updated by npm to the exact version, then checked", async () => {
    const result = await drive([]);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(result.out).toBe(
      `updating claudes 0.5.0 to 0.6.0 with npm\nclaudes is now 0.6.0\n${CLAUDE_NOTE}`,
    );
    expect(result.installs).toEqual([
      {
        command: "/fake/bin/npm",
        args: [
          "install",
          "-g",
          "--@developerz.ai:registry=https://registry.npmjs.org/",
          `${PACKAGE}@0.6.0`,
        ],
        options: { env: { PATH: "/fake/bin", HOME: root } },
      },
    ]);
    expect(result.probes).toEqual([
      ["/fake/bin/npm", "prefix", "-g"],
      ["/fake/node", join(root, "lib", SCRIPT), "--version"],
    ]);
  });

  test("a bun global installation is updated by bun, pinned to its own directory", async () => {
    const result = await drive([], {
      deps: {
        env: { PATH: "/fake/bin", HOME: root, BUN_INSTALL: "/elsewhere", BUN_INSTALL_BIN: "/b" },
        scriptPath: join(root, "install/global", SCRIPT),
      },
    });
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(result.installs).toEqual([
      {
        command: "/fake/bin/bun",
        args: ["install", "-g", expect.stringMatching(/^--config=\//), `${PACKAGE}@0.6.0`],
        options: {
          cwd: root,
          env: {
            PATH: "/fake/bin",
            HOME: root,
            BUN_INSTALL: root,
            BUN_INSTALL_GLOBAL_DIR: join(root, "install/global"),
            BUN_INSTALL_BIN: "/b",
          },
        },
      },
    ]);
  });

  test("an unknown layout is refused with the commands to run by hand", async () => {
    for (const path of [
      "src/main.ts",
      "dist/claudes.js",
      SCRIPT, // a project dependency
      `global/5/.pnpm/@developerz.ai+claudes@0.5.0/${SCRIPT}`,
      `.config/yarn/global/${SCRIPT}`,
      "lib/node_modules/claudes/dist/claudes.js", // the unrelated package
    ]) {
      const result = await drive([], { deps: { scriptPath: join(root, path) } });
      expect(result).toMatchObject({ code: 64, out: "", installs: [], probes: [] });
      expect(result.err).toBe(CANNOT_TELL);
    }
  });

  test("an npm layout that the npm on PATH does not own is refused, not guessed at", async () => {
    for (const npmPrefix of [
      exited("/usr\n"),
      exited("", 1),
      exited(""),
      { ok: false, code: null, signal: null, timedOut: true, stdout: "" },
    ]) {
      const result = await drive([], { npmPrefix });
      expect(result).toMatchObject({ code: 64, out: "", installs: [] });
      expect(result.err).toBe(CANNOT_TELL);
    }
  });

  test("a package manager missing from PATH is exit 127", async () => {
    for (const [layout, manager] of [
      ["lib", "npm"],
      ["install/global", "bun"],
    ] as const) {
      const result = await drive([], {
        deps: { scriptPath: join(root, layout, SCRIPT), resolveExecutable: () => undefined },
      });
      expect(result).toMatchObject({ code: 127, out: "", installs: [] });
      expect(result.err).toBe(
        `claudes update: ${manager} not found on PATH; once it is, run: ${manager} install -g ${PACKAGE}@0.6.0\n`,
      );
    }
  });

  test("a failed install is exit 1 and never claims success", async () => {
    const result = await drive([], { installOk: false });
    expect(result.code).toBe(1);
    expect(result.out).toBe("updating claudes 0.5.0 to 0.6.0 with npm\n");
    expect(result.err).toBe(
      `claudes update: the install failed; run it by hand: npm install -g ${PACKAGE}@0.6.0\n`,
    );
  });

  test("an install that leaves another version, or a broken claudes, is exit 1", async () => {
    for (const reports of [
      exited("0.5.0\n"),
      exited("0.6.0\n", 1),
      exited(KEY),
      { ok: false, code: null, signal: null, timedOut: false, stdout: "" },
    ]) {
      const result = await drive([], { reports });
      expect(result.code).toBe(1);
      expect(result.out).not.toContain("is now");
      expect(result.err).toBe(
        "claudes update: npm finished, but the installed claudes does not report version 0.6.0\n",
      );
    }
  });

  test("router keys and credentials stay out of every child's environment", async () => {
    const seen: unknown[] = [];
    const result = await drive([], {
      deps: {
        env: {
          PATH: "/fake/bin",
          HTTPS_PROXY: "http://proxy.invalid",
          ROUTER_KEY: KEY,
          HEADER: `Bearer ${KEY}`,
          [`X_${KEY}`]: "1",
          ANTHROPIC_AUTH_TOKEN: "t",
          CLAUDE_CODE_OAUTH_TOKEN: "t",
        },
        runProc: async (command, _args, options) => {
          seen.push(options.env);
          return exited(command === "/fake/node" ? "0.6.0\n" : root);
        },
      },
    });
    expect(result.code).toBe(0);
    const clean = { PATH: "/fake/bin", HTTPS_PROXY: "http://proxy.invalid" };
    expect(seen).toEqual([clean, clean]);
    expect(result.installs[0]?.options.env).toEqual(clean);
    assertNoKeyFragment(result.out + result.err, KEY);
  });

  test("bun really runs: from relative PATH and TMPDIR, with the scope pinned and no credentials", async () => {
    // Records what it was given; the copy it is meant to replace is a fake.
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "bun"),
      `#!/bin/sh
pwd -P > "$RECORD/cwd"
env > "$RECORD/env"
printf '%s\\n' "$3" > "$RECORD/config-flag"
cat "\${3#--config=}" > "$RECORD/config"
`,
    );
    chmodSync(join(bin, "bun"), 0o755);
    const record = join(root, "record");
    mkdirSync(record);
    const parentTmp = process.env.TMPDIR;
    process.env.TMPDIR = relative(process.cwd(), root);
    const result = await drive([], {
      deps: {
        env: {
          PATH: `${relative(process.cwd(), bin)}:/usr/bin:/bin`,
          RECORD: record,
          ANTHROPIC_API_KEY: "credential-sentinel",
          ROUTER_KEY: KEY,
        },
        scriptPath: join(root, "install/global", SCRIPT),
        resolveExecutable: realUpdateDeps().resolveExecutable,
        install: realUpdateDeps().install,
      },
    }).finally(() => {
      if (parentTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = parentTmp;
    });
    expect(result).toMatchObject({ code: 0, err: "" });
    const recorded = (name: string) => readFileSync(join(record, name), "utf8");
    expect(recorded("cwd")).toBe(`${root}\n`);
    expect(recorded("env")).not.toContain("credential-sentinel");
    assertNoKeyFragment(recorded("env"), KEY);
    expect(recorded("config")).toBe(
      '[install.scopes]\n"@developerz.ai" = "https://registry.npmjs.org/"\n',
    );
    // The throwaway config is gone again.
    expect(existsSync(recorded("config-flag").trim().replace("--config=", ""))).toBe(false);
  });
});

describe("the real install seam", () => {
  test("passes arguments without a shell, its own cwd and env only, and reports the exit", async () => {
    const { install } = realUpdateDeps();
    const script = join(root, "manager");
    const sentinel = "CLAUDES_TEST_INHERITED_CREDENTIAL";
    // Succeeds only when the metacharacters arrive as one literal argument, in
    // the given cwd, without the variable only the parent process has.
    writeFileSync(
      script,
      `#!/bin/sh
[ "$#" = 1 ] && [ "$1" = 'a; exit 1 $(x)' ] && [ "$(pwd -P)" = '${join(root, "cwd")}' ] &&
  [ -z "\${${sentinel}+set}" ]
`,
    );
    chmodSync(script, 0o755);
    mkdirSync(join(root, "cwd"));
    const options = { env: { PATH: "/usr/bin:/bin" }, cwd: join(root, "cwd") };
    process.env[sentinel] = "secret";
    try {
      expect(await install(script, ["a; exit 1 $(x)"], options)).toBe(true);
      expect(await install(script, ["a; exit 1 $(x)"], { ...options, cwd: root })).toBe(false);
      const leaking = { ...options, env: { ...options.env, [sentinel]: "secret" } };
      expect(await install(script, ["a; exit 1 $(x)"], leaking)).toBe(false);
    } finally {
      delete process.env[sentinel];
    }
    expect(await install(script, ["other"], options)).toBe(false);
    expect(await install(join(root, "missing"), [], options)).toBe(false);
  });
});

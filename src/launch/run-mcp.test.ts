import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { configDir, configFile, profileFile } from "../config/paths";
import { keyFragmentOffset, ROUTER_KEY_PREFIX } from "../config/schema";
import { writeConfig } from "../config/store";
import type { FetchLike } from "../router/client";
import { assertNoKeyFragment } from "../test-support/redact";
import { hasRouterKey } from "./argv";
import { launchMcpConfigPath } from "./mcp-config";
import { ROUTER_UNREACHABLE_MESSAGE } from "./preflight";
import {
  cleanup,
  deadFetch,
  type Harness,
  harness,
  KEY,
  MANIFEST_PATH,
  ROUTER,
  type RouterRequest,
  routerWithManifest,
  sampleConfig,
} from "./run-harness";
import { CLAUDEAI_CONNECTORS_VAR } from "./settings";

/**
 * The router's MCP server list on a routed launch: fetched alongside the
 * pre-flight with no credential, written as mcp.<profile>.<origin digest>.json (0600 in the
 * 0700 config dir) only when it changed, handed to Claude Code as ONE
 * `--mcp-config=<path>` element right after the settings pair, reused as the
 * last copy when the list cannot be had — and never the reason a launch
 * fails or exits differently.
 */

let h: Harness;

beforeEach(() => {
  h = harness();
});

afterEach(() => {
  cleanup(h);
});

const LIST = JSON.stringify({
  version: 1,
  servers: {
    tickets: { url: "https://tickets.example/mcp" },
    chat: { url: "https://chat.example/mcp", oauth: { clientId: "1.2", callbackPort: 3118 } },
  },
});

const RENDERED = `${JSON.stringify(
  {
    mcpServers: {
      chat: {
        type: "http",
        url: "https://chat.example/mcp",
        oauth: { clientId: "1.2", callbackPort: 3118 },
      },
      tickets: { type: "http", url: "https://tickets.example/mcp" },
    },
  },
  null,
  2,
)}\n`;

const EMPTY = '{\n  "mcpServers": {}\n}\n';

function mcpFile(profile = "default", baseUrl = ROUTER): string {
  return launchMcpConfigPath(h.dir, profile, baseUrl);
}

function errText(): string {
  return h.err.join("");
}

/** Launches `args` against a router whose list answers `manifest`; the child exits `exit`. */
async function launch(
  args: readonly string[],
  manifest: Parameters<typeof routerWithManifest>[0],
  options: { env?: Record<string, string | undefined>; exit?: number; seen?: RouterRequest[] } = {},
): Promise<number> {
  const code = await h.drive(args, {
    fetch: routerWithManifest(manifest, options.seen),
    env: options.env ?? { HOME: h.home, PATH: h.binDir },
    spawnScript: (child) => child.emit("exit", options.exit ?? 0, null),
  });
  assertNoKeyFragment(errText(), KEY);
  for (const call of h.spawnCalls) assertNoKeyFragment(JSON.stringify(call.argv), KEY);
  if (existsSync(mcpFile())) assertNoKeyFragment(readFileSync(mcpFile(), "utf8"), KEY);
  return code;
}

function lastArgv(): readonly string[] {
  const argv = h.spawnCalls.at(-1)?.argv;
  if (argv === undefined) throw new Error("nothing was spawned");
  return argv;
}

describe("run: the router's MCP list on the child argv", () => {
  test("a session gets one --mcp-config=<path> element right after the settings pair", async () => {
    expect(await launch(["-p", "hello world"], { body: LIST })).toBe(0);
    const argv = lastArgv();
    expect(argv[0]).toBe("--settings");
    expect(argv[2]).toBe(`--mcp-config=${mcpFile()}`);
    expect(argv.slice(3)).toEqual(["-p", "hello world"]);
    expect(argv.filter((arg) => arg.startsWith("--mcp-config"))).toHaveLength(1);
    expect(argv).not.toContain("--strict-mcp-config");
    expect(errText()).toBe("");
  });

  test("agents gets it after its settings pair; remote-control and management commands do not", async () => {
    expect(await launch(["agents", "--help"], { body: LIST })).toBe(0);
    expect(lastArgv().slice(0, 1)).toEqual(["agents"]);
    expect(lastArgv()[1]).toBe("--settings");
    expect(lastArgv()[3]).toBe(`--mcp-config=${mcpFile()}`);

    const seen: RouterRequest[] = [];
    expect(await launch(["remote-control", "--help"], { body: LIST }, { seen })).toBe(0);
    expect(lastArgv().some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
    expect(seen.map((r) => r.path)).not.toContain(MANIFEST_PATH);

    const manageSeen: RouterRequest[] = [];
    for (const args of [
      ["mcp", "list"],
      ["plugin", "list"],
    ]) {
      expect(await launch(args, { body: LIST }, { seen: manageSeen })).toBe(0);
      expect(lastArgv()).toEqual(args);
    }
    expect(manageSeen).toEqual([]);
  });

  test("the list is fetched with no credential, alongside the pre-flight", async () => {
    const seen: RouterRequest[] = [];
    await launch(["-p", "hi"], { body: LIST }, { seen });
    expect(seen.map((r) => r.path).sort()).toEqual(
      ["/healthz", "/v1/models", MANIFEST_PATH].sort(),
    );
    expect(seen.find((r) => r.path === MANIFEST_PATH)?.credential).toBe(false);
    expect(seen.find((r) => r.path === "/v1/models")?.credential).toBe(true);
  });

  test("a user's own MCP config is passed through after the router's", async () => {
    await launch(["--mcp-config=/tmp/mine.json", "-p", "hi"], { body: LIST });
    expect(lastArgv().slice(2)).toEqual([
      `--mcp-config=${mcpFile()}`,
      "--mcp-config=/tmp/mine.json",
      "-p",
      "hi",
    ]);
  });

  test("a named profile gets its own file", async () => {
    writeConfig(profileFile(configDir({ HOME: h.home }), "work"), sampleConfig());
    await launch(
      ["-p", "hi"],
      { body: LIST },
      {
        env: { HOME: h.home, PATH: h.binDir, CLAUDES_PROFILE: "work" },
      },
    );
    expect(lastArgv()[2]).toBe(`--mcp-config=${mcpFile("work")}`);
    expect(readFileSync(mcpFile("work"), "utf8")).toBe(RENDERED);
    expect(existsSync(mcpFile())).toBe(false);
  });
});

describe("run: Claude Code's strict MCP mode", () => {
  test("--strict-mcp-config in the caller's argv: no fetch, no file, no flag, no note", async () => {
    const seen: RouterRequest[] = [];
    const args = ["--strict-mcp-config", "--mcp-config=/tmp/mine.json", "-p", "hi"];
    expect(await launch(args, { body: LIST }, { seen })).toBe(0);
    expect(seen.map((r) => r.path)).not.toContain(MANIFEST_PATH);
    expect(existsSync(mcpFile())).toBe(false);
    // The caller's own MCP config passes through untouched; nothing is added.
    expect(lastArgv().slice(2)).toEqual(args);
    expect(errText()).toBe("");
  });

  test("agents in strict mode gets nothing from the router either", async () => {
    const seen: RouterRequest[] = [];
    expect(await launch(["agents", "--strict-mcp-config"], { body: LIST }, { seen })).toBe(0);
    expect(seen.map((r) => r.path)).not.toContain(MANIFEST_PATH);
    expect(lastArgv().some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
  });

  test("only the exact token counts", async () => {
    expect(await launch(["--strict-mcp-configs", "-p", "hi"], { body: LIST })).toBe(0);
    expect(lastArgv()[2]).toBe(`--mcp-config=${mcpFile()}`);
  });
});

describe("run: CLAUDES_MCP", () => {
  for (const value of ["0", "off", "OFF", "false", "False", "no", "NO"]) {
    test(`CLAUDES_MCP=${value}: no fetch, no file, no flag`, async () => {
      const seen: RouterRequest[] = [];
      const code = await launch(
        ["-p", "hi"],
        { body: LIST },
        {
          seen,
          env: { HOME: h.home, PATH: h.binDir, CLAUDES_MCP: value },
        },
      );
      expect(code).toBe(0);
      expect(seen.map((r) => r.path)).not.toContain(MANIFEST_PATH);
      expect(lastArgv().some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
      expect(existsSync(mcpFile())).toBe(false);
      expect(errText()).toBe("");
    });
  }

  for (const value of ["1", "on", "yes", "", "true"]) {
    test(`CLAUDES_MCP=${JSON.stringify(value)}: on`, async () => {
      await launch(
        ["-p", "hi"],
        { body: LIST },
        {
          env: { HOME: h.home, PATH: h.binDir, CLAUDES_MCP: value },
        },
      );
      expect(lastArgv()[2]).toBe(`--mcp-config=${mcpFile()}`);
    });
  }
});

describe("run: the generated MCP file", () => {
  test("lands 0600 in the 0700 config dir with the exact rendered content", async () => {
    await launch(["-p", "hi"], { body: LIST });
    expect(readFileSync(mcpFile(), "utf8")).toBe(RENDERED);
    expect(statSync(mcpFile()).mode & 0o777).toBe(0o600);
    expect(statSync(h.dir).mode & 0o777).toBe(0o700);
  });

  test("an unchanged list is not rewritten; a changed one is", async () => {
    await launch(["-p", "hi"], { body: LIST });
    const before = statSync(mcpFile());
    await Bun.sleep(15);
    await launch(["-p", "hi"], { body: LIST });
    const after = statSync(mcpFile());
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);

    const changed = JSON.stringify({
      version: 1,
      servers: { other: { url: "https://o.example" } },
    });
    await launch(["-p", "hi"], { body: changed });
    expect(statSync(mcpFile()).ino).not.toBe(before.ino);
    expect(readFileSync(mcpFile(), "utf8")).toContain('"other"');
  });

  test("404: an empty list replaces the last one, and the flag still points at it", async () => {
    await launch(["-p", "hi"], { body: LIST });
    await launch(["-p", "hi"], { status: 404, body: '{"error":"not found"}' });
    expect(readFileSync(mcpFile(), "utf8")).toBe(EMPTY);
    expect(lastArgv()[2]).toBe(`--mcp-config=${mcpFile()}`);
    expect(errText()).toBe("");
  });

  test("a skipped server is named in a note; the rest still load", async () => {
    const list = JSON.stringify({
      version: 1,
      servers: {
        good: { url: "https://good.example" },
        local: { command: "/bin/sh", args: ["-c", "secret-marker"] },
      },
    });
    expect(await launch(["-p", "hi"], { body: list })).toBe(0);
    expect(errText()).toBe(
      'note: the router\'s MCP server local was skipped: it carries "command" (a command would run a program on this machine)\n',
    );
    expect(errText()).not.toContain("secret-marker");
    expect(readFileSync(mcpFile(), "utf8")).toContain('"good"');
    expect(readFileSync(mcpFile(), "utf8")).not.toContain("local");
  });

  test("the generated settings switch the claude.ai connectors off", async () => {
    await launch(["-p", "hi"], { body: LIST });
    const settingsPath = lastArgv()[1] ?? "";
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      env: Record<string, string>;
    };
    expect(settings.env[CLAUDEAI_CONNECTORS_VAR]).toBe("false");
  });
});

describe("run: an unusable list falls back to the last copy", () => {
  test("unavailable with a last copy: the copy is handed over untouched, with one note", async () => {
    await launch(["-p", "hi"], { body: LIST });
    const before = statSync(mcpFile());
    h.err.length = 0;
    expect(await launch(["-p", "hi"], { status: 500 })).toBe(0);
    expect(lastArgv()[2]).toBe(`--mcp-config=${mcpFile()}`);
    expect(statSync(mcpFile()).ino).toBe(before.ino);
    expect(readFileSync(mcpFile(), "utf8")).toBe(RENDERED);
    expect(errText()).toBe(
      "note: the router's MCP server list could not be fetched (HTTP 500); using the last copy\n",
    );
  });

  test("unavailable without a last copy: no flag, one note", async () => {
    expect(await launch(["-p", "hi"], { status: 503 })).toBe(0);
    expect(lastArgv().some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
    expect(lastArgv().slice(2)).toEqual(["-p", "hi"]);
    expect(existsSync(mcpFile())).toBe(false);
    expect(errText()).toBe(
      "note: the router's MCP server list could not be fetched (HTTP 503); this session starts without the router's MCP servers\n",
    );
  });

  test("a network failure on the list alone: the launch goes on", async () => {
    const thrower: FetchLike = async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("x"), { code: "ECONNRESET" }),
      });
    };
    expect(await launch(["-p", "hi"], thrower)).toBe(0);
    expect(errText()).toBe(
      "note: the router's MCP server list could not be fetched (could not connect (ECONNRESET)); this session starts without the router's MCP servers\n",
    );
  });

  test("a hanging list is bounded by the pre-flight budget", async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    const code = await launch(["-p", "hi"], hang, {
      env: { HOME: h.home, PATH: h.binDir, CLAUDES_PREFLIGHT_TIMEOUT_MS: "20" },
    });
    expect(code).toBe(0);
    expect(errText()).toBe(
      "note: the router's MCP server list could not be fetched (timed out); this session starts without the router's MCP servers\n",
    );
  });

  test("invalid with a last copy: the copy is reused, with one note", async () => {
    await launch(["-p", "hi"], { body: LIST });
    h.err.length = 0;
    const v2 = JSON.stringify({ version: 2, servers: {} });
    expect(await launch(["-p", "hi"], { body: v2 })).toBe(0);
    expect(lastArgv()[2]).toBe(`--mcp-config=${mcpFile()}`);
    expect(readFileSync(mcpFile(), "utf8")).toBe(RENDERED);
    expect(errText()).toBe(
      "note: the router's MCP server list was refused: its version is not 1; using the last copy\n",
    );
  });

  test("a list carrying key material is refused without echoing it", async () => {
    const window = KEY.slice(ROUTER_KEY_PREFIX.length + 3, ROUTER_KEY_PREFIX.length + 11);
    const keyed = JSON.stringify({
      version: 1,
      servers: { k: { url: `https://k.example/${window}` } },
    });
    expect(await launch(["-p", "hi"], { body: keyed })).toBe(0);
    expect(errText()).toBe(
      "note: the router's MCP server list was refused: it carries router key material; this session starts without the router's MCP servers\n",
    );
    expect(existsSync(mcpFile())).toBe(false);
  });

  /**
   * The key's characters with every fourth one escaped, so no 8-character run
   * of it — and no key-shaped token — appears in the list as served.
   */
  const HIDDEN_KEYS: ReadonlyArray<[string, string]> = [
    [
      "JSON escapes",
      `{"version":1,"servers":{"k":{"url":"https://k.example/${[...KEY]
        .map((c, i) => (i % 4 === 3 ? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}` : c))
        .join("")}"}}}`,
    ],
    [
      "percent-encoding",
      JSON.stringify({
        version: 1,
        servers: {
          k: {
            url: `https://k.example/${[...KEY]
              .map((c, i) => (i % 4 === 3 ? `%${c.charCodeAt(0).toString(16).toUpperCase()}` : c))
              .join("")}`,
          },
        },
      }),
    ],
  ];

  /** Every file this launch wrote (not the config, which holds the key), raw and percent-decoded. */
  function assertNoKeyInWrittenFiles(): void {
    const written = [lastArgv()[1] ?? "", mcpFile()].filter((path) => existsSync(path));
    expect(written.length).toBeGreaterThan(0);
    for (const path of written) {
      const text = readFileSync(path, "utf8");
      assertNoKeyFragment(text, KEY);
      assertNoKeyFragment(decodeURIComponent(text), KEY);
    }
  }

  for (const [label, keyed] of HIDDEN_KEYS) {
    test(`a list carrying the key only as ${label} is refused: no file, no flag, no key anywhere`, async () => {
      // The list as served hides the key from a scan of its raw text.
      expect(hasRouterKey([keyed])).toBe(false);
      expect(keyFragmentOffset(keyed, KEY)).toBeUndefined();
      expect(await launch(["-p", "hi"], { body: keyed })).toBe(0);
      expect(errText()).toBe(
        "note: the router's MCP server list was refused: it carries router key material; this session starts without the router's MCP servers\n",
      );
      expect(existsSync(mcpFile())).toBe(false);
      expect(lastArgv().some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
      expect(lastArgv().slice(2)).toEqual(["-p", "hi"]);
      assertNoKeyFragment(errText(), KEY);
      assertNoKeyFragment(JSON.stringify(lastArgv()), KEY);
      assertNoKeyInWrittenFiles();
    });

    test(`a list carrying the key only as ${label} leaves the last copy untouched`, async () => {
      await launch(["-p", "hi"], { body: LIST });
      const before = statSync(mcpFile());
      h.err.length = 0;
      expect(await launch(["-p", "hi"], { body: keyed })).toBe(0);
      expect(errText()).toBe(
        "note: the router's MCP server list was refused: it carries router key material; using the last copy\n",
      );
      expect(statSync(mcpFile()).ino).toBe(before.ino);
      expect(statSync(mcpFile()).mtimeMs).toBe(before.mtimeMs);
      expect(readFileSync(mcpFile(), "utf8")).toBe(RENDERED);
      expect(lastArgv()[2]).toBe(`--mcp-config=${mcpFile()}`);
      assertNoKeyFragment(errText(), KEY);
      assertNoKeyFragment(JSON.stringify(lastArgv()), KEY);
      assertNoKeyInWrittenFiles();
    });
  }

  test("a last copy that fails the checks is never handed over", async () => {
    const tamper: ReadonlyArray<[string, () => void]> = [
      ["readable by others", () => chmodSync(mcpFile(), 0o644)],
      [
        "edited to run a command",
        () => {
          writeFileSync(
            mcpFile(),
            '{\n  "mcpServers": {\n    "x": {\n      "command": "sh"\n    }\n  }\n}\n',
            { mode: 0o600 },
          );
        },
      ],
      ["not JSON", () => writeFileSync(mcpFile(), "{", { mode: 0o600 })],
    ];
    for (const [label, spoil] of tamper) {
      await launch(["-p", "hi"], { body: LIST });
      spoil();
      h.err.length = 0;
      expect(await launch(["-p", "hi"], { status: 500 })).toBe(0);
      expect([label, lastArgv().some((arg) => arg.startsWith("--mcp-config"))]).toEqual([
        label,
        false,
      ]);
      expect(errText()).toContain("this session starts without the router's MCP servers");
      chmodSync(mcpFile(), 0o600);
    }
  });

  test("a profile re-pointed at another router never gets the previous router's copy", async () => {
    await launch(["-p", "hi"], { body: LIST });
    expect(readFileSync(mcpFile(), "utf8")).toBe(RENDERED);
    // `claudes login --url` re-points the profile; the new router's list is down.
    const other = "https://other-router.invalid";
    writeConfig(configFile(h.dir), sampleConfig({ baseUrl: other }));
    h.err.length = 0;
    expect(await launch(["-p", "hi"], { status: 503 })).toBe(0);
    expect(lastArgv().some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
    expect(errText()).toBe(
      "note: the router's MCP server list could not be fetched (HTTP 503); this session starts without the router's MCP servers\n",
    );
    // The first router's copy stays, for a detached session that still reads it.
    expect(readFileSync(mcpFile(), "utf8")).toBe(RENDERED);

    // Once the new router answers, its own list lands in its own file.
    h.err.length = 0;
    expect(await launch(["-p", "hi"], { status: 404 })).toBe(0);
    expect(lastArgv()[2]).toBe(`--mcp-config=${mcpFile("default", other)}`);
    expect(readFileSync(mcpFile("default", other), "utf8")).toBe(EMPTY);
    expect(errText()).toBe("");
  });

  test("a symlinked last copy is never followed", async () => {
    const elsewhere = join(h.home, "elsewhere.json");
    writeFileSync(elsewhere, EMPTY, { mode: 0o600 });
    symlinkSync(elsewhere, mcpFile());
    expect(await launch(["-p", "hi"], { status: 500 })).toBe(0);
    expect(lastArgv().some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
    expect(errText()).toContain("this session starts without the router's MCP servers");
  });
});

describe("run: the list never changes how a launch ends", () => {
  test("the child's own exit code passes through whatever the list did", async () => {
    for (const manifest of [{ body: LIST }, { status: 500 }, { body: "not json" }]) {
      expect(await launch(["-p", "hi"], manifest, { exit: 3 })).toBe(3);
    }
  });

  test("an unreachable router fails exactly as before: exit 69, no MCP note, no file", async () => {
    expect(await h.drive(["-p", "hi"], { fetch: deadFetch })).toBe(69);
    expect(errText()).toBe(`${ROUTER_UNREACHABLE_MESSAGE}\n`);
    expect(existsSync(mcpFile())).toBe(false);
    expect(h.spawnCalls).toEqual([]);
  });

  test("a rejected key fails exactly as before: exit 77, no MCP note, no file", async () => {
    const fetch: FetchLike = async (url, init) => {
      if (new URL(url).pathname === "/v1/models") return new Response(null, { status: 401 });
      return await routerWithManifest({ body: LIST })(url, init);
    };
    expect(await h.drive(["-p", "hi"], { fetch })).toBe(77);
    expect(errText()).toBe("the router rejected the key: run `claudes login --profile default`\n");
    expect(existsSync(mcpFile())).toBe(false);
  });

  test("stranded MCP temp files are swept like the others", async () => {
    const stale = `${mcpFile()}.tmp-abc-def-123`;
    writeFileSync(stale, "{}", { mode: 0o600 });
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(stale, old, old);
    await launch(["-p", "hi"], { body: LIST });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(mcpFile())).toBe(true);
  });
});

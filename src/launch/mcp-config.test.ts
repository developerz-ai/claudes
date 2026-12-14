import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEY, MANIFEST_PATH, ROUTER } from "../test-support/fixtures";
import { assertNoKeyFragment } from "../test-support/redact";
import {
  launchMcpConfigPath,
  mcpEnabled,
  prepareMcpConfig,
  routerMcp,
  skippedNote,
} from "./mcp-config";

let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "claudes-mcp-config-"));
  dir = join(root, "claudes");
  mkdirSync(dir, { mode: 0o700 });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const CONFIG = {
  version: 1 as const,
  baseUrl: ROUTER,
  key: KEY,
  tiers: { opus: "o", sonnet: "s", haiku: "h" },
};

describe("mcpEnabled", () => {
  test("only 0, off, false and no — in any case — turn it off", () => {
    for (const off of ["0", "off", "Off", "false", "FALSE", "no", "No"]) {
      expect(mcpEnabled({ CLAUDES_MCP: off })).toBe(false);
    }
    for (const on of [undefined, "", "1", "on", "true", "yes", " 0", "disabled"]) {
      expect(mcpEnabled({ CLAUDES_MCP: on })).toBe(true);
    }
  });
});

describe("routerMcp", () => {
  test("maps the fetch and the validation onto one outcome", async () => {
    // Recorded, not asserted in the stub: a throw there would only become an outcome.
    const asked: string[] = [];
    const answer = (status: number, body: string) => async (url: string) => {
      asked.push(new URL(url).pathname);
      return new Response(body, { status });
    };
    expect(await routerMcp(CONFIG, answer(404, ""), 100)).toEqual({ kind: "none" });
    expect(await routerMcp(CONFIG, answer(500, ""), 100)).toEqual({
      kind: "unavailable",
      reason: "HTTP 500",
    });
    expect(await routerMcp(CONFIG, answer(200, "nope"), 100)).toEqual({
      kind: "invalid",
      reason: "it is not JSON",
    });
    const list = JSON.stringify({
      version: 1,
      servers: { a: { url: "https://a.example" }, B: { url: "https://b.example" } },
    });
    expect(await routerMcp(CONFIG, answer(200, list), 100)).toEqual({
      kind: "servers",
      servers: [{ name: "a", type: "http", url: "https://a.example" }],
      skipped: [{ server: "#2", reason: "its name is not a valid server name" }],
    });
    expect(asked).toEqual([MANIFEST_PATH, MANIFEST_PATH, MANIFEST_PATH, MANIFEST_PATH]);
  });

  test("never throws", async () => {
    const outcome = await routerMcp(
      CONFIG,
      () => {
        throw new Error(`sync throw ${KEY}`);
      },
      100,
    );
    expect(outcome.kind).toBe("unavailable");
    assertNoKeyFragment(JSON.stringify(outcome), KEY);
  });
});

describe("prepareMcpConfig", () => {
  test("a list is written 0600 and handed over; the skipped servers become notes", () => {
    const launch = prepareMcpConfig(
      dir,
      "default",
      {
        kind: "servers",
        servers: [{ name: "a", type: "http", url: "https://a.example" }],
        skipped: [{ server: "b", reason: "it has no url" }],
      },
      CONFIG,
    );
    const path = launchMcpConfigPath(dir, "default", ROUTER);
    expect(launch).toEqual({
      path,
      notes: ["the router's MCP server b was skipped: it has no url"],
    });
    expect(skippedNote({ server: "#4", reason: "x" })).toBe(
      "the router's MCP server #4 was skipped: x",
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      mcpServers: { a: { type: "http", url: "https://a.example" } },
    });
  });

  test("a file that cannot be written falls back without throwing", () => {
    // A directory where the file belongs: the rename over it fails.
    mkdirSync(launchMcpConfigPath(dir, "default", ROUTER));
    const launch = prepareMcpConfig(dir, "default", { kind: "none" }, CONFIG);
    expect(launch.path).toBeUndefined();
    expect(launch.notes).toHaveLength(1);
    expect(launch.notes[0]).toMatch(
      /^the router's MCP server list could not be saved \([A-Za-z0-9_]+\); this session starts without the router's MCP servers$/,
    );
  });

  /** A write that fails the way a full disk does. */
  const diskFull = {
    writeFile: () => {
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    },
  };
  const servers = [{ name: "a", type: "http" as const, url: "https://a.example" }];

  test("a 404 whose empty list cannot be written hands over no file, not the withdrawn list", () => {
    const path = launchMcpConfigPath(dir, "default", ROUTER);
    expect(
      prepareMcpConfig(dir, "default", { kind: "servers", servers, skipped: [] }, CONFIG),
    ).toEqual({ path, notes: [] });
    const before = readFileSync(path, "utf8");
    const launch = prepareMcpConfig(dir, "default", { kind: "none" }, CONFIG, diskFull);
    expect(launch).toEqual({
      notes: [
        "the router's MCP server list could not be saved (ENOSPC); this session starts without the router's MCP servers",
      ],
    });
    // The withdrawn list stays on disk for a detached session; this one never gets it.
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("a list that cannot be written still falls back to the last copy", () => {
    const path = launchMcpConfigPath(dir, "default", ROUTER);
    prepareMcpConfig(dir, "default", { kind: "servers", servers, skipped: [] }, CONFIG);
    const other = [{ name: "b", type: "http" as const, url: "https://b.example" }];
    const launch = prepareMcpConfig(
      dir,
      "default",
      { kind: "servers", servers: other, skipped: [] },
      CONFIG,
      diskFull,
    );
    expect(launch).toEqual({
      path,
      notes: ["the router's MCP server list could not be saved (ENOSPC); using the last copy"],
    });
  });

  test("a group-readable config directory disqualifies the last copy", () => {
    prepareMcpConfig(dir, "default", { kind: "none" }, CONFIG);
    chmodSync(dir, 0o750);
    const launch = prepareMcpConfig(
      dir,
      "default",
      { kind: "unavailable", reason: "HTTP 500" },
      CONFIG,
    );
    expect(launch.path).toBeUndefined();
    chmodSync(dir, 0o700);
    expect(
      prepareMcpConfig(dir, "default", { kind: "unavailable", reason: "HTTP 500" }, CONFIG).path,
    ).toBe(launchMcpConfigPath(dir, "default", ROUTER));
  });

  test("a profile re-pointed at another router never falls back to the previous router's copy", () => {
    const servers = [{ name: "a", type: "http" as const, url: "https://a.example" }];
    const first = prepareMcpConfig(
      dir,
      "default",
      { kind: "servers", servers, skipped: [] },
      CONFIG,
    );
    const other = { ...CONFIG, baseUrl: "https://other-router.invalid" };
    const launch = prepareMcpConfig(
      dir,
      "default",
      { kind: "unavailable", reason: "HTTP 503" },
      other,
    );
    expect(launch).toEqual({
      notes: [
        "the router's MCP server list could not be fetched (HTTP 503); this session starts without the router's MCP servers",
      ],
    });
    // The first router's copy is left where its detached sessions read it.
    expect(first.path).toBeDefined();
    expect(readFileSync(first.path ?? "", "utf8")).toContain('"a"');
  });
});

describe("launchMcpConfigPath", () => {
  test("one stable name per profile and router origin", () => {
    const path = launchMcpConfigPath(dir, "work", ROUTER);
    expect(path.startsWith(`${dir}/`)).toBe(true);
    expect(path.slice(dir.length + 1)).toMatch(/^mcp\.work\.[0-9a-f]{16}\.json$/);
    expect(launchMcpConfigPath(dir, "work", ROUTER)).toBe(path);
    expect(launchMcpConfigPath(dir, "work", "https://other-router.invalid")).not.toBe(path);
    expect(launchMcpConfigPath(dir, "home", ROUTER)).not.toBe(path);
    // The origin is never spelled out in the name.
    expect(path).not.toContain(new URL(ROUTER).hostname);
  });
});

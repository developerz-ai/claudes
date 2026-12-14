import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import type { FetchLike } from "../../router/client";
import { MANIFEST_PATH } from "../../test-support/fixtures";
import { assertNoKeyFragment } from "../../test-support/redact";
import { KEY, sampleConfig } from "../harness";
import type { CheckResult } from "../results";
import { checkMcp, loopbackPortInUse, type PortInUse } from "./mcp";

/** One request the stub saw: its path and its headers. */
interface Seen {
  readonly path: string;
  readonly headers: Record<string, string>;
}

/**
 * A router whose MCP list answers `status` and `body`; records each request,
 * for the test to assert once checkMcp returns — an expect thrown inside the
 * stub would only turn into a WARN.
 */
function listAt(status: number, body = "", seen: Seen[] = []): FetchLike {
  return async (url, init) => {
    seen.push({ path: new URL(url).pathname, headers: { ...init.headers } });
    return new Response(body, { status });
  };
}

function list(servers: Record<string, unknown>): string {
  return JSON.stringify({ version: 1, servers });
}

async function run(
  fetch: FetchLike,
  env: Record<string, string> = {},
  portInUse?: PortInUse,
): Promise<CheckResult[]> {
  const results = await checkMcp({ config: sampleConfig(), env, fetch, timeoutMs: 50, portInUse });
  const text = results.map((r) => `${r.title}\n${r.fix ?? ""}`).join("\n");
  assertNoKeyFragment(text, KEY);
  // Doctor output is pasted into public issues: no URL, of the router or a server.
  expect(text).not.toMatch(/https?:\/\//);
  expect(results.map((r) => r.status)).not.toContain("FAIL");
  return results;
}

describe("checkMcp", () => {
  test("CLAUDES_MCP turned off: one INFO, no request", async () => {
    const seen: Seen[] = [];
    expect(await run(listAt(200, list({}), seen), { CLAUDES_MCP: "off" })).toEqual([
      { status: "INFO", title: "the router's MCP servers are turned off by CLAUDES_MCP" },
    ]);
    expect(seen).toEqual([]);
  });

  test("404: INFO, the router publishes no list", async () => {
    const seen: Seen[] = [];
    expect(await run(listAt(404, "", seen))).toEqual([
      { status: "INFO", title: "the router publishes no MCP server list" },
    ]);
    expect(seen.map((r) => r.path)).toEqual([MANIFEST_PATH]);
  });

  test("a list: PASS with the names only, sorted, and the request carried no credential", async () => {
    const seen: Seen[] = [];
    const results = await run(
      listAt(
        200,
        list({
          tickets: { url: "https://tickets.example/mcp" },
          chat: { url: "https://chat.example" },
        }),
        seen,
      ),
    );
    expect(results).toEqual([
      { status: "PASS", title: "2 MCP servers from the router: chat, tickets" },
    ]);
    expect(seen).toEqual([{ path: MANIFEST_PATH, headers: { Accept: "application/json" } }]);
  });

  test("one server, and an empty list, read naturally", async () => {
    expect(await run(listAt(200, list({ one: { url: "https://one.example" } })))).toEqual([
      { status: "PASS", title: "1 MCP server from the router: one" },
    ]);
    expect(await run(listAt(200, list({})))).toEqual([
      { status: "PASS", title: "the router publishes an empty MCP server list" },
    ]);
  });

  test("a pinned callback port: INFO when free, WARN when taken, INFO when unknown", async () => {
    const pinned = listAt(
      200,
      list({
        chat: { url: "https://chat.example", oauth: { clientId: "1.2", callbackPort: 3118 } },
      }),
    );
    expect(await run(pinned, {}, async () => false)).toEqual([
      { status: "PASS", title: "1 MCP server from the router: chat" },
      { status: "INFO", title: "chat signs in through localhost:3118; that port is free" },
    ]);
    expect(await run(pinned, {}, async () => true)).toEqual([
      { status: "PASS", title: "1 MCP server from the router: chat" },
      {
        status: "WARN",
        title:
          "chat signs in through localhost:3118, and something on this machine is already listening there",
        fix: "free port 3118 before you sign in to chat with /mcp",
      },
    ]);
    for (const unknown of [async () => undefined, () => Promise.reject(new Error("boom"))]) {
      expect(await run(pinned, {}, unknown)).toEqual([
        { status: "PASS", title: "1 MCP server from the router: chat" },
        { status: "INFO", title: "chat signs in through localhost:3118; that port must be free" },
      ]);
    }
  });

  test("each pinned port is probed once, and a server without one is not probed", async () => {
    const probed: number[] = [];
    const results = await run(
      listAt(
        200,
        list({
          alpha: { url: "https://a.example", oauth: { callbackPort: 3118 } },
          beta: { url: "https://b.example", oauth: { callbackPort: 3118 } },
          gamma: { url: "https://g.example", oauth: { callbackPort: 4000 } },
          plain: { url: "https://p.example" },
        }),
      ),
      {},
      async (port) => {
        probed.push(port);
        return port === 4000;
      },
    );
    expect(probed).toEqual([3118, 4000]);
    expect(results.map((r) => [r.status, r.title])).toEqual([
      ["PASS", "4 MCP servers from the router: alpha, beta, gamma, plain"],
      ["INFO", "alpha signs in through localhost:3118; that port is free"],
      ["INFO", "beta signs in through localhost:3118; that port is free"],
      [
        "WARN",
        "gamma signs in through localhost:4000, and something on this machine is already listening there",
      ],
    ]);
  });

  test("distinct callback ports are probed at once, and reported in server order", async () => {
    const ports = [3101, 3102, 3103, 3104, 3105, 3106, 3107, 3108];
    const servers = Object.fromEntries(
      ports.map((port, i) => [
        `s${i}`,
        { url: "https://s.example", oauth: { callbackPort: port } },
      ]),
    );
    const PROBE_MS = 150;
    let inFlight = 0;
    let mostInFlight = 0;
    // A slow probe, the later ports answering first: as slow as a timed-out connect.
    const slow: PortInUse = async (port) => {
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await Bun.sleep(PROBE_MS + (ports.length - ports.indexOf(port)) * 5);
      inFlight -= 1;
      return port === 3104;
    };
    const started = performance.now();
    const results = await run(listAt(200, list(servers)), {}, slow);
    const elapsed = performance.now() - started;
    expect(mostInFlight).toBe(ports.length);
    // About one probe, nowhere near the sum of eight.
    expect(elapsed).toBeLessThan(PROBE_MS * 3);
    expect(results.slice(1).map((r) => [r.status, r.title])).toEqual(
      ports.map((port, i) =>
        port === 3104
          ? [
              "WARN",
              `s${i} signs in through localhost:${port}, and something on this machine is already listening there`,
            ]
          : ["INFO", `s${i} signs in through localhost:${port}; that port is free`],
      ),
    );
  });

  test("a callback port really held on this machine: WARN, with no seam", async () => {
    const held = await listen("127.0.0.1");
    try {
      const results = await run(
        listAt(
          200,
          list({ chat: { url: "https://chat.example", oauth: { callbackPort: held.port } } }),
        ),
      );
      expect(results[1]).toEqual({
        status: "WARN",
        title: `chat signs in through localhost:${held.port}, and something on this machine is already listening there`,
        fix: `free port ${held.port} before you sign in to chat with /mcp`,
      });
    } finally {
      await close(held.server);
    }
  });

  test("a skipped server: WARN naming it, never its value", async () => {
    const results = await run(
      listAt(
        200,
        list({
          good: { url: "https://good.example" },
          bad: { url: "http://plain-marker.example" },
          "Not-Valid": { url: "https://x.example" },
        }),
      ),
    );
    expect(results.map((r) => [r.status, r.title])).toEqual([
      ["PASS", "1 MCP server from the router: good"],
      [
        "WARN",
        "the router's MCP server bad was skipped: its url is not https (http is accepted only for 127.0.0.1, localhost or [::1])",
      ],
      ["WARN", "the router's MCP server #3 was skipped: its name is not a valid server name"],
    ]);
    expect(JSON.stringify(results)).not.toContain("plain-marker");
    expect(JSON.stringify(results)).not.toContain("Not-Valid");
    for (const result of results.slice(1)) expect(result.fix).toBeDefined();
  });

  test("unavailable: WARN with the reason and a fix", async () => {
    const [result, ...rest] = await run(listAt(502));
    expect(rest).toEqual([]);
    expect(result?.status).toBe("WARN");
    expect(result?.title).toBe("the router's MCP server list could not be fetched (HTTP 502)");
    expect(result?.fix).toContain("check the router is reachable");
  });

  test("a timeout: WARN, timed out", async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    const [result] = await run(hang);
    expect(result?.title).toBe("the router's MCP server list could not be fetched (timed out)");
  });

  test("invalid: WARN with the reason and a fix for the operator", async () => {
    const [result, ...rest] = await run(listAt(200, '{"version":2,"servers":{}}'));
    expect(rest).toEqual([]);
    expect(result?.status).toBe("WARN");
    expect(result?.title).toBe("the router's MCP server list was refused: its version is not 1");
    expect(result?.fix).toContain("ask the router's operator");
  });

  test("a list carrying key material: WARN, and the key is never printed", async () => {
    const [result] = await run(listAt(200, list({ k: { url: `https://k.example/${KEY}` } })));
    expect(result?.title).toBe(
      "the router's MCP server list was refused: it carries router key material",
    );
  });
});

/** A real listener on `host`, on a port the OS picks (always above 1023). */
async function listen(host: string): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { server, port: address.port };
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("loopbackPortInUse", () => {
  test("true while something listens on 127.0.0.1 or on every address; false once it stops", async () => {
    for (const host of ["127.0.0.1", "0.0.0.0"]) {
      const held = await listen(host);
      expect([host, await loopbackPortInUse(held.port)]).toEqual([host, true]);
      await close(held.server);
      expect([host, await loopbackPortInUse(held.port)]).toEqual([host, false]);
    }
  });
});

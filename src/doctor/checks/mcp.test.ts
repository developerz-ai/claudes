import { describe, expect, test } from "bun:test";
import type { FetchLike } from "../../router/client";
import { MANIFEST_PATH } from "../../test-support/fixtures";
import { assertNoKeyFragment } from "../../test-support/redact";
import { KEY, sampleConfig } from "../harness";
import type { CheckResult } from "../results";
import { checkMcp } from "./mcp";

/** A router whose MCP list answers `status` and `body`; records each request's headers. */
function listAt(status: number, body = "", seen: Record<string, string>[] = []): FetchLike {
  return async (url, init) => {
    expect(new URL(url).pathname).toBe(MANIFEST_PATH);
    seen.push({ ...init.headers });
    return new Response(body, { status });
  };
}

function list(servers: Record<string, unknown>): string {
  return JSON.stringify({ version: 1, servers });
}

async function run(fetch: FetchLike, env: Record<string, string> = {}): Promise<CheckResult[]> {
  const results = await checkMcp({ config: sampleConfig(), env, fetch, timeoutMs: 50 });
  const text = results.map((r) => `${r.title}\n${r.fix ?? ""}`).join("\n");
  assertNoKeyFragment(text, KEY);
  // Doctor output is pasted into public issues: no URL, of the router or a server.
  expect(text).not.toMatch(/https?:\/\//);
  expect(results.map((r) => r.status)).not.toContain("FAIL");
  return results;
}

describe("checkMcp", () => {
  test("CLAUDES_MCP turned off: one INFO, no request", async () => {
    const seen: Record<string, string>[] = [];
    expect(await run(listAt(200, list({}), seen), { CLAUDES_MCP: "off" })).toEqual([
      { status: "INFO", title: "the router's MCP servers are turned off by CLAUDES_MCP" },
    ]);
    expect(seen).toEqual([]);
  });

  test("404: INFO, the router publishes no list", async () => {
    expect(await run(listAt(404))).toEqual([
      { status: "INFO", title: "the router publishes no MCP server list" },
    ]);
  });

  test("a list: PASS with the names only, sorted, and the request carried no credential", async () => {
    const seen: Record<string, string>[] = [];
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
    expect(seen).toEqual([{ Accept: "application/json" }]);
  });

  test("one server, and an empty list, read naturally", async () => {
    expect(await run(listAt(200, list({ one: { url: "https://one.example" } })))).toEqual([
      { status: "PASS", title: "1 MCP server from the router: one" },
    ]);
    expect(await run(listAt(200, list({})))).toEqual([
      { status: "PASS", title: "the router publishes an empty MCP server list" },
    ]);
  });

  test("a pinned callback port gets an INFO line naming the server and port", async () => {
    const results = await run(
      listAt(
        200,
        list({
          chat: { url: "https://chat.example", oauth: { clientId: "1.2", callbackPort: 3118 } },
        }),
      ),
    );
    expect(results).toEqual([
      { status: "PASS", title: "1 MCP server from the router: chat" },
      { status: "INFO", title: "chat signs in through localhost:3118; that port must be free" },
    ]);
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

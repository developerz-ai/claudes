import { describe, expect, test } from "bun:test";
import { KEY, ROUTER } from "../test-support/fixtures";
import { assertNoKeyFragment } from "../test-support/redact";
import type { FetchLike } from "./client";
import {
  fetchManifest,
  MAX_MANIFEST_BYTES,
  type ManifestResponse,
  MCP_MANIFEST_PATH,
} from "./manifest";

interface Call {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly redirect: string;
}

/** A fetch seam that records every request and answers with `answer`. */
function stub(answer: (init: { signal: AbortSignal }) => Promise<Response>, calls: Call[] = []) {
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: { ...init.headers }, redirect: init.redirect });
    return await answer(init);
  };
  return { fetch, calls };
}

/** Every reason a result could print. */
function reasonOf(result: ManifestResponse): string {
  return result.kind === "unavailable" || result.kind === "invalid" ? result.reason : "";
}

describe("fetchManifest", () => {
  test("GETs the well-known path with no credential, Accept JSON and redirect: error", async () => {
    const { fetch, calls } = stub(async () => new Response('{"version":1}', { status: 200 }));
    const result = await fetchManifest(ROUTER, fetch, 1_000);
    expect(result).toEqual({ kind: "body", text: '{"version":1}' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${ROUTER}/.well-known/claudes/mcp.json`);
    expect(MCP_MANIFEST_PATH).toBe("/.well-known/claudes/mcp.json");
    expect(calls[0]?.redirect).toBe("error");
    expect(calls[0]?.headers).toEqual({ Accept: "application/json" });
    const names = Object.keys(calls[0]?.headers ?? {}).map((name) => name.toLowerCase());
    expect(names).not.toContain("authorization");
    expect(names).not.toContain("x-api-key");
    assertNoKeyFragment(JSON.stringify(calls), KEY);
  });

  test("404: the router publishes no list", async () => {
    const { fetch } = stub(async () => new Response('{"error":"not found"}', { status: 404 }));
    expect(await fetchManifest(ROUTER, fetch, 1_000)).toEqual({ kind: "none" });
  });

  test("any other status: unavailable, named by status only", async () => {
    for (const status of [500, 502, 401, 403, 204]) {
      const { fetch } = stub(async () => new Response(null, { status }));
      expect(await fetchManifest(ROUTER, fetch, 1_000)).toEqual({
        kind: "unavailable",
        reason: `HTTP ${status}`,
      });
    }
  });

  test("a timeout: unavailable, timed out", async () => {
    const { fetch } = stub(
      (init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        }),
    );
    expect(await fetchManifest(ROUTER, fetch, 10)).toEqual({
      kind: "unavailable",
      reason: "timed out",
    });
  });

  test("a body that stalls past the budget: unavailable, timed out", async () => {
    const { fetch } = stub(async (init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
          init.signal.addEventListener("abort", () => controller.error(init.signal.reason), {
            once: true,
          });
        },
      });
      return new Response(body, { status: 200 });
    });
    expect(await fetchManifest(ROUTER, fetch, 10)).toEqual({
      kind: "unavailable",
      reason: "timed out",
    });
  });

  test("a refused redirect: unavailable, named by the client's shape-only diagnostic", async () => {
    const { fetch } = stub(async () => {
      throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    });
    expect(await fetchManifest(ROUTER, fetch, 1_000)).toEqual({
      kind: "unavailable",
      reason: "could not connect (refused a redirect)",
    });
  });

  test("a connection error: unavailable, named by errno — never the URL or the message", async () => {
    const { fetch } = stub(async () => {
      const cause = Object.assign(new Error(`connect refused ${KEY}`), { code: "ECONNREFUSED" });
      throw new TypeError(`fetch failed for ${ROUTER} ${KEY}`, { cause });
    });
    const result = await fetchManifest(ROUTER, fetch, 1_000);
    expect(result).toEqual({ kind: "unavailable", reason: "could not connect (ECONNREFUSED)" });
    expect(reasonOf(result)).not.toContain(ROUTER);
    assertNoKeyFragment(reasonOf(result), KEY);
  });

  test("an untrusted TLS certificate: unavailable, named by its errno", async () => {
    const { fetch } = stub(async () => {
      const cause = Object.assign(new Error("self signed"), { code: "SELF_SIGNED_CERT_IN_CHAIN" });
      throw new TypeError("fetch failed", { cause });
    });
    expect(await fetchManifest(ROUTER, fetch, 1_000)).toEqual({
      kind: "unavailable",
      reason: "the TLS certificate was not trusted (SELF_SIGNED_CERT_IN_CHAIN)",
    });
  });

  test("an oversize body, declared or streamed: invalid, larger than 64 KiB", async () => {
    const big = "x".repeat(MAX_MANIFEST_BYTES + 1);
    const declared = stub(
      async () =>
        new Response("{}", {
          status: 200,
          headers: { "content-length": String(MAX_MANIFEST_BYTES + 1) },
        }),
    );
    const streamed = stub(async () => new Response(big, { status: 200 }));
    for (const { fetch } of [declared, streamed]) {
      expect(await fetchManifest(ROUTER, fetch, 1_000)).toEqual({
        kind: "invalid",
        reason: "it is larger than 64 KiB",
      });
    }
    // Exactly at the cap is still read.
    const atCap = stub(async () => new Response("y".repeat(MAX_MANIFEST_BYTES), { status: 200 }));
    expect((await fetchManifest(ROUTER, atCap.fetch, 1_000)).kind).toBe("body");
  });

  test("a non-JSON body is returned as text: validation is the caller's", async () => {
    const { fetch } = stub(async () => new Response("<html>hi</html>", { status: 200 }));
    expect(await fetchManifest(ROUTER, fetch, 1_000)).toEqual({
      kind: "body",
      text: "<html>hi</html>",
    });
  });

  test("never throws, even for an exotic rejection", async () => {
    const exotic = new Proxy(new TypeError("fetch failed"), {
      getPrototypeOf() {
        throw new Error(`trap ${KEY}`);
      },
    });
    const { fetch } = stub(async () => {
      throw exotic;
    });
    const result = await fetchManifest(ROUTER, fetch, 1_000);
    expect(result.kind).toBe("unavailable");
    assertNoKeyFragment(reasonOf(result), KEY);
  });
});

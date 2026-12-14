import { describe, expect, test } from "bun:test";
import type { FetchLike } from "../router/client";
import { isNewer, latestVersion } from "./update-registry";

function answering(body: string | ReadableStream<Uint8Array>, init?: ResponseInit): FetchLike {
  return async () => new Response(body, init);
}

describe("latestVersion", () => {
  test("asks the npm registry over HTTPS, without credentials, refusing redirects", async () => {
    const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const result = await latestVersion(async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ version: "1.20.3" }));
    });
    expect(result).toEqual({ ok: true, version: "1.20.3" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://registry.npmjs.org/@developerz.ai/claudes/latest",
    ]);
    expect(calls[0]?.init.headers).toEqual({ accept: "application/json" });
    expect(calls[0]?.init.redirect).toBe("error");
  });

  test("a version that is not a plain semver is refused and never echoed", async () => {
    for (const version of [
      "1.2",
      "v1.2.3",
      "1.2.3-rc.1",
      "1.2.3+build",
      "01.2.3",
      "1.2.3\n",
      "1.2.3 --registry=x",
      "1.2.99999999999999999999",
      123,
      undefined,
    ]) {
      expect(await latestVersion(answering(JSON.stringify({ version })))).toEqual({
        ok: false,
        reason: "invalid version",
      });
    }
    for (const body of ["null", "[]", '"1.2.3"']) {
      expect(await latestVersion(answering(body))).toEqual({
        ok: false,
        reason: "invalid version",
      });
    }
  });

  test("HTTP errors and non-JSON bodies are named", async () => {
    expect(await latestVersion(answering("{}", { status: 503 }))).toEqual({
      ok: false,
      reason: "HTTP 503",
    });
    expect(await latestVersion(answering("<html>"))).toEqual({
      ok: false,
      reason: "non-JSON answer",
    });
  });

  test("an oversized body is abandoned, not buffered", async () => {
    let sent = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await latestVersion(answering(endless))).toEqual({
      ok: false,
      reason: "answer too large",
    });
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(32);
  });

  test("the timeout covers a stall before the headers and one in the body", async () => {
    const stalledHeaders: FetchLike = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    const stalledBody: FetchLike = async (_url, { signal }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener("abort", () => controller.error(signal.reason));
          },
        }),
      );
    for (const fetchImpl of [stalledHeaders, stalledBody]) {
      expect(await latestVersion(fetchImpl, 20)).toEqual({ ok: false, reason: "timed out" });
    }
  });

  test("a network failure is named by its errno or class, never by its message", async () => {
    const failing =
      (err: unknown): FetchLike =>
      async () => {
        throw err;
      };
    const cause = Object.assign(new Error("secret detail"), { code: "ENOTFOUND" });
    expect(await latestVersion(failing(new TypeError("secret detail", { cause })))).toEqual({
      ok: false,
      reason: "ENOTFOUND",
    });
    expect(await latestVersion(failing(new TypeError("secret detail")))).toEqual({
      ok: false,
      reason: "TypeError",
    });
  });
});

test("isNewer compares numerically, field by field", () => {
  for (const [candidate, current, newer] of [
    ["0.5.1", "0.5.0", true],
    ["0.10.0", "0.9.9", true],
    ["1.0.0", "0.99.99", true],
    ["0.5.1", "0.5.1", false],
    ["0.5.0", "0.5.1", false],
    ["0.9.9", "0.10.0", false],
  ] as const) {
    expect(isNewer(candidate, current)).toBe(newer);
  }
});

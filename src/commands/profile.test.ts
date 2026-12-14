import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MISSING_CONFIG_MESSAGE } from "../config/load";
import { configDir, profileFile } from "../config/paths";
import { KEY_FRAGMENT_WINDOW, ROUTER_KEY_PREFIX } from "../config/schema";
import { writeConfig } from "../config/store";
import { KEY, ROUTER } from "../test-support/fixtures";
import { assertNoKeyFragment } from "../test-support/redact";
import { runProfile } from "./profile";

let home: string;
let out: string[];
let err: string[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "claudes-profile-"));
  out = [];
  err = [];
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function drive(
  args: readonly string[],
  fetchImpl?: Parameters<typeof runProfile>[4],
  env: Record<string, string> = {},
) {
  return runProfile(
    args,
    { HOME: home, ...env },
    (line) => out.push(line),
    (line) => err.push(line),
    fetchImpl,
  );
}

describe("runProfile", () => {
  test("use and remove before any login say there is no config, not a permissions problem", async () => {
    for (const args of [
      ["use", "work"],
      ["remove", "work"],
    ]) {
      err = [];
      expect(await drive(args)).toBe(78);
      expect(err).toEqual([`claudes profile: ${MISSING_CONFIG_MESSAGE}`]);
    }
  });

  test("removing a profile that has no config says so without naming it", async () => {
    writeConfig(profileFile(configDir({ HOME: home }), "default"), {
      version: 1,
      baseUrl: ROUTER,
      key: KEY,
      tiers: { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-4-5" },
    });
    expect(await drive(["remove", "work"])).toBe(78);
    expect(err).toEqual([
      "claudes profile: that profile has no config; run `claudes profile list`",
    ]);
    expect(out).toEqual([]);
  });

  test("models uses the named gateway and omits model IDs containing key fragments", async () => {
    writeConfig(profileFile(configDir({ HOME: home }), "work"), {
      version: 1,
      baseUrl: ROUTER,
      key: KEY,
      tiers: { opus: "gpt-6.2-sol", sonnet: "gpt-6.2-sol", haiku: "free" },
    });
    expect(
      await drive(["models", "work"], async (url, init) => {
        expect(String(url)).toBe(`${ROUTER}/v1/models`);
        expect(new Headers(init?.headers).get("authorization") === `Bearer ${KEY}`).toBe(true);
        const start = ROUTER_KEY_PREFIX.length;
        const fragment = KEY.slice(start, start + KEY_FRAGMENT_WINDOW);
        return Response.json({
          data: [{ id: "gpt-6.2-sol" }, { id: "free" }, { id: KEY }, { id: `model-${fragment}` }],
        });
      }),
    ).toBe(0);
    expect(out).toEqual(["free", "gpt-6.2-sol"]);
    assertNoKeyFragment([...out, ...err].join("\n"), KEY);
  });

  test("models marks each id with how the router bills it, and nothing when unknown", async () => {
    writeConfig(profileFile(configDir({ HOME: home }), "work"), {
      version: 1,
      baseUrl: ROUTER,
      key: KEY,
      tiers: { opus: "claude-opus-5-5", sonnet: "claude-opus-5-5", haiku: "free" },
    });
    expect(
      await drive(["models", "work"], async () =>
        Response.json({
          data: [
            { id: "free", billing_class: "free" },
            {
              id: "claude-opus-5-5",
              billing_class: "subscription",
              billing_classes: ["subscription", "metered"],
            },
            { id: "gpt-6.2-sol", billing_class: "metered" },
            { id: "provider/mix", billing_classes: ["free", "metered"] },
            { id: "provider/next", billing_class: "prepaid" },
            { id: "provider/plain" },
          ],
        }),
      ),
    ).toBe(0);
    expect(out).toEqual([
      "claude-opus-5-5  sub+metered",
      "free             free",
      "gpt-6.2-sol      metered",
      "provider/mix     metered+free",
      "provider/next",
      "provider/plain",
    ]);
    assertNoKeyFragment([...out, ...err].join("\n"), KEY);
  });

  test("models refuses a truthy BUN_CONFIG_VERBOSE_FETCH before reading the key or fetching", async () => {
    writeConfig(profileFile(configDir({ HOME: home }), "default"), {
      version: 1,
      baseUrl: ROUTER,
      key: KEY,
      tiers: { opus: "gpt-6.2-sol", sonnet: "gpt-6.2-sol", haiku: "free" },
    });
    let fetched = false;
    const fetchImpl = (async () => {
      fetched = true;
      return Response.json({ data: [] });
    }) as Parameters<typeof runProfile>[4];
    // A config the store refuses to trust: read before the refusal, it would exit 78.
    const dir = configDir({ HOME: home });
    chmodSync(join(dir, "config.json"), 0o644);
    for (const value of ["1", "true", KEY]) {
      err = [];
      out = [];
      expect(await drive(["models"], fetchImpl, { BUN_CONFIG_VERBOSE_FETCH: value })).toBe(64);
      // Before any equality diff can echo the streams, and per iteration: a
      // later round must not erase what an earlier one printed.
      assertNoKeyFragment([...out, ...err].join("\n"), KEY);
      expect(err).toEqual([
        "claudes profile: refusing: BUN_CONFIG_VERBOSE_FETCH is set, so the router key would be printed",
      ]);
      expect(out).toEqual([]);
    }
    expect(fetched).toBe(false);
    // A falsy value does not block the listing.
    chmodSync(join(dir, "config.json"), 0o600);
    for (const value of ["", "0", "false"]) {
      expect(await drive(["models"], fetchImpl, { BUN_CONFIG_VERBOSE_FETCH: value })).toBe(0);
    }
    expect(fetched).toBe(true);
  });
});

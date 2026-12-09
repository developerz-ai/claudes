import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

function drive(args: readonly string[], fetchImpl?: Parameters<typeof runProfile>[4]) {
  return runProfile(
    args,
    { HOME: home },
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
});

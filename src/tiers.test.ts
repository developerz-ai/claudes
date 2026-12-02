import { describe, expect, test } from "bun:test";
import { DEFAULT_TIERS, parseTierId, pickDefaultModel, resolveTiers } from "./tiers";

describe("resolveTiers", () => {
  test("picks the newest id per family", () => {
    expect(
      resolveTiers([
        "claude-opus-4-1",
        "claude-opus-5-5",
        "claude-sonnet-4-5",
        "claude-sonnet-4-5-20250929",
        "claude-haiku-4-5",
        "claude-haiku-3-5",
      ]),
    ).toEqual({
      opus: "claude-opus-5-5",
      sonnet: "claude-sonnet-4-5-20250929",
      haiku: "claude-haiku-4-5",
    });
  });

  test("a dated id without a minor loses to a higher minor of the same major", () => {
    expect(resolveTiers(["claude-sonnet-4-20250514", "claude-sonnet-4-5-20250929"]).sonnet).toBe(
      "claude-sonnet-4-5-20250929",
    );
    expect(resolveTiers(["claude-opus-4-20250805", "claude-opus-4-1-20250805"]).opus).toBe(
      "claude-opus-4-1-20250805",
    );
  });

  test("a higher major beats any lower-major id", () => {
    expect(resolveTiers(["claude-opus-5", "claude-opus-4-8"]).opus).toBe("claude-opus-5");
    expect(resolveTiers(["claude-sonnet-6", "claude-sonnet-5-5"]).sonnet).toBe("claude-sonnet-6");
  });

  test("treats a missing minor as 0: claude-opus-4 outranks nothing below 4.1", () => {
    expect(parseTierId("claude-opus-4")?.minor).toBe(0);
    expect(resolveTiers(["claude-opus-4", "claude-opus-3-9"]).opus).toBe("claude-opus-4");
  });

  test("breaks version ties by the newer date", () => {
    expect(resolveTiers(["claude-opus-4-1-20250101", "claude-opus-4-1-20250901"]).opus).toBe(
      "claude-opus-4-1-20250901",
    );
  });

  test("ignores [1m]-suffixed, -fast, and other decorated ids, aliases, and foreign models", () => {
    expect(
      resolveTiers([
        "claude-opus-4-5[1m]",
        "claude-sonnet-4-5[1m]",
        "claude-opus-5-fast",
        "claude-opus-105",
        "claude-opus",
        "claude-3-5-sonnet",
        "gpt-4o",
        "router-alias",
      ]),
    ).toEqual(DEFAULT_TIERS);
  });

  test("defaults fill the tiers only when the router serves nothing usable", () => {
    expect(DEFAULT_TIERS).toEqual({
      opus: "claude-opus-5-5",
      sonnet: "claude-sonnet-5-5",
      haiku: "claude-haiku-4-5",
    });
    expect(resolveTiers([])).toEqual(DEFAULT_TIERS);
  });

  test("a family the router does not serve takes another served Claude family", () => {
    // Before: the unserved defaults, so the stored snapshot named models the
    // router could not answer.
    expect(resolveTiers(["claude-haiku-4-5"])).toEqual({
      opus: "claude-haiku-4-5",
      sonnet: "claude-haiku-4-5",
      haiku: "claude-haiku-4-5",
    });
    expect(resolveTiers(["claude-sonnet-5-5", "claude-opus-5-5"]).haiku).toBe("claude-opus-5-5");
    expect(resolveTiers(["claude-fable-5-2"]).sonnet).toBe("claude-fable-5-2");
  });

  test("a router with no Claude models fills every tier with the served fallback", () => {
    expect(resolveTiers(["gpt-6.2-sol", "glm-5.3"], {}, "gpt-6.2-sol")).toEqual({
      opus: "gpt-6.2-sol",
      sonnet: "gpt-6.2-sol",
      haiku: "gpt-6.2-sol",
    });
    expect(resolveTiers(["gpt-6.2-sol"], { haiku: "glm-5.3-flash" }, "gpt-6.2-sol").haiku).toBe(
      "glm-5.3-flash",
    );
  });

  test("overrides win over everything, including the newest advertised id", () => {
    expect(
      resolveTiers(["claude-opus-5-5", "claude-sonnet-4-5", "claude-haiku-4-5"], {
        opus: "claude-opus-9-9",
        haiku: "claude-haiku-4-5-20240725",
      }),
    ).toEqual({
      opus: "claude-opus-9-9",
      sonnet: "claude-sonnet-4-5",
      haiku: "claude-haiku-4-5-20240725",
    });
  });
});

describe("pickDefaultModel", () => {
  test("prefers the largest context window, then the newest version", () => {
    expect(
      pickDefaultModel([
        { id: "codex-auto-review", contextTokens: 272_000 },
        { id: "gpt-6.1-sol", contextTokens: 500_000 },
        { id: "gpt-6.2-sol", contextTokens: 500_000 },
        { id: "gpt-6.10-sol", contextTokens: 500_000 },
        { id: "glm-5.3" },
      ]),
    ).toBe("gpt-6.10-sol");
  });

  test("a model of unknown size ranks below every known size", () => {
    expect(pickDefaultModel([{ id: "zz-unknown" }, { id: "aa-known", contextTokens: 8_000 }])).toBe(
      "aa-known",
    );
  });

  test("nothing served means no default", () => {
    expect(pickDefaultModel([])).toBeUndefined();
  });
});

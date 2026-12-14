import { describe, expect, test } from "bun:test";
import { KEY } from "../test-support/fixtures";
import { buildArgv, mcpConfigArg, optionValue } from "./argv";

const SETTINGS = "/home/dev/.config/claudes/settings.json";

test("option values remain opaque to model rewriting and option lookup", () => {
  for (const flag of ["--system-prompt", "--append-system-prompt", "--agents", "--json-schema"]) {
    const args = [flag, "--model=claude-opus", "--model", "provider/custom"];
    expect(buildArgv(args, SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, ...args],
    });
    expect(optionValue(args.slice(0, 2), "--model")).toBeUndefined();
    expect(optionValue(args, "--model")).toBe("provider/custom");
    expect(optionValue([flag, "--settings"], "--settings")).toBeUndefined();
    expect(buildArgv([flag, "--settings"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, flag, "--settings"],
    });
  }
  expect(
    optionValue(["--setting-sources", "user", "--setting-sources="], "--setting-sources"),
  ).toBe("");
  expect(optionValue(["--", "--setting-sources=user"], "--setting-sources")).toBeUndefined();
});

describe("buildArgv", () => {
  test("prepends --settings with the generated settings path", () => {
    expect(buildArgv(["-p", "fix the bug"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "-p", "fix the bug"],
    });
    expect(buildArgv([], SETTINGS)).toEqual({ ok: true, argv: ["--settings", SETTINGS] });
  });

  test("maps claude-* model aliases to the bare family name", () => {
    expect(buildArgv(["--model", "claude-opus"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "opus"],
    });
    expect(buildArgv(["--model", "claude-sonnet"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "sonnet"],
    });
    expect(buildArgv(["--model", "claude-haiku"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "haiku"],
    });
    expect(buildArgv(["--model=claude-opus"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "opus"],
    });
  });

  test("leaves other --model values alone", () => {
    expect(buildArgv(["--model", "opus"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "opus"],
    });
    expect(buildArgv(["--model", "some-router-id"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "some-router-id"],
    });
    // A dangling flag passes through; claude reports it itself.
    expect(buildArgv(["--model"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model"],
    });
  });

  test("passes prototype-born --model values through unchanged, as strings", () => {
    // "toString" and "__proto__" resolve on the alias table's prototype chain;
    // only own properties may map, or a function/object would land in argv.
    for (const value of ["toString", "__proto__", "constructor", "hasOwnProperty"]) {
      const result = buildArgv(["--model", value], SETTINGS);
      expect(result).toEqual({ ok: true, argv: ["--settings", SETTINGS, "--model", value] });
      expect(result.ok && typeof result.argv[2]).toBe("string");
    }
  });

  test("maps a claude-* alias with an [1m] suffix, keeping the suffix", () => {
    expect(buildArgv(["--model", "claude-opus[1m]"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "opus[1m]"],
    });
    expect(buildArgv(["--model=claude-sonnet[1m]"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "sonnet[1m]"],
    });
    expect(buildArgv(["--model", "claude-haiku[1m]"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "haiku[1m]"],
    });
    // The suffix alone, or on an unknown base, is not an alias.
    expect(buildArgv(["--model", "[1m]"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "[1m]"],
    });
    expect(buildArgv(["--model", "other-model[1m]"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--model", "other-model[1m]"],
    });
  });

  test("stops scanning and rewriting at a -- terminator", () => {
    expect(buildArgv(["--", "--settings", "/tmp/mine.json"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--", "--settings", "/tmp/mine.json"],
    });
    expect(buildArgv(["-p", "--", "--model", "claude-opus"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "-p", "--", "--model", "claude-opus"],
    });
    expect(buildArgv(["--", "--key", "k"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--", "--key", "k"],
    });
    expect(buildArgv(["--", "--model", "claude-opus"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "--", "--model", "claude-opus"],
    });
  });

  test("after a -- terminator a key shape is still refused, without echoing it", () => {
    for (const args of [
      ["--", KEY],
      ["-p", "--", KEY],
    ]) {
      const result = buildArgv(args, SETTINGS);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.exitCode).toBe(64);
        expect(result.message).toContain("looks like a router key");
        expect(result.message).not.toContain(KEY);
        expect(result.message).not.toContain("FAKEKEY");
      }
    }
  });

  test("refuses a user --settings in both forms, without echoing the value", () => {
    for (const args of [["--settings", "/tmp/mine.json"], ["--settings=/tmp/mine.json"]]) {
      const result = buildArgv(args, SETTINGS);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.exitCode).toBe(64);
        expect(result.message).toContain("--settings is not supported");
        expect(result.message).not.toContain("/tmp/mine.json");
      }
    }
  });

  test("refuses a user --key in both forms, without echoing the value", () => {
    for (const args of [["--key", "whatev"], ["--key=whatev"]]) {
      const result = buildArgv(args, SETTINGS);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.exitCode).toBe(64);
        expect(result.message).toContain("--key is not supported");
        expect(result.message).not.toContain("whatev");
      }
    }
  });

  test("refuses a router key anywhere in argv, without echoing it", () => {
    for (const args of [["-p", KEY], [KEY], [`--flag=${KEY}`], ["--model", KEY]]) {
      const result = buildArgv(args, SETTINGS);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.exitCode).toBe(64);
        expect(result.message).toContain("looks like a router key");
        expect(result.message).not.toContain(KEY);
        expect(result.message).not.toContain("FAKEKEY");
      }
    }
  });

  test("refuses by key shape: the prefix with 8+ key characters", () => {
    for (const shaped of [
      "mar_live_12345678",
      `x${KEY}suffix`,
      `--flag=mar_live_${"a".repeat(8)}`,
    ]) {
      expect(buildArgv([shaped], SETTINGS).ok).toBe(false);
    }
    expect(buildArgv(["--model", `mar_live_${"b".repeat(9)}`], SETTINGS).ok).toBe(false);
  });

  test("allows prompt text that merely mentions the prefix", () => {
    // The bare literal, or a too-short tail, is prose — not a key shape.
    for (const prose of [
      "explain the mar_live_ prefix",
      "mar_live_",
      "mar_live_ abc",
      "mar_live_abc",
      "mar_live_1234567",
    ]) {
      expect(buildArgv(["-p", prose], SETTINGS)).toEqual({
        ok: true,
        argv: ["--settings", SETTINGS, "-p", prose],
      });
    }
  });

  test("keeps prompt text that merely mentions --settings as a positional", () => {
    // A prompt string is a positional, not a flag: only exact flag tokens are
    // refused, so ordinary prompts survive untouched.
    expect(buildArgv(["-p", "run with --settings enabled"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "-p", "run with --settings enabled"],
    });
  });
});

describe("buildArgv: the router's MCP config", () => {
  const MCP = "/home/u/.config/claudes/mcp.default.json";

  test("one --mcp-config=<path> element right after the settings pair, for a session", () => {
    expect(buildArgv(["-p", "hello world"], SETTINGS, "session", MCP)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, `--mcp-config=${MCP}`, "-p", "hello world"],
    });
    expect(mcpConfigArg(MCP)).toBe(`--mcp-config=${MCP}`);
  });

  test("after the command word and the settings pair, for a dispatch command", () => {
    expect(buildArgv(["agents", "--help"], SETTINGS, "dispatch", MCP)).toEqual({
      ok: true,
      argv: ["agents", "--settings", SETTINGS, `--mcp-config=${MCP}`, "--help"],
    });
  });

  test("no path, no element; a user's own --mcp-config passes through untouched", () => {
    expect(buildArgv(["-p", "hi"], SETTINGS)).toEqual({
      ok: true,
      argv: ["--settings", SETTINGS, "-p", "hi"],
    });
    expect(buildArgv(["--mcp-config", "mine.json", "-p", "hi"], SETTINGS, "session", MCP)).toEqual({
      ok: true,
      argv: [
        "--settings",
        SETTINGS,
        `--mcp-config=${MCP}`,
        "--mcp-config",
        "mine.json",
        "-p",
        "hi",
      ],
    });
  });

  test("refusals stay refusals with an MCP path", () => {
    expect(buildArgv(["--settings", "x"], SETTINGS, "session", MCP).ok).toBe(false);
  });
});

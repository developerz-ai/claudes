import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCatalog } from "./catalog";
import { buildChildEnv, MODEL_WINDOWS_VAR, WINDOW_MARKER, WINDOW_VARS } from "./env";
import { sampleConfig } from "./run-harness";
import {
  explicitModel,
  MIN_AUTO_COMPACT_WINDOW,
  modelDefaults,
  readSavedModel,
  savedStatusLine,
  sessionModel,
} from "./session-model";

test("custom model effort defaults cover the roster but preserve explicit choices", () => {
  const dir = mkdtempSync(join(tmpdir(), "claudes-effort-"));
  const env = { CLAUDE_CONFIG_DIR: join(dir, "user"), HOME: "/missing" };
  const effortConfig = sampleConfig({ pins: {} });
  const live = resolveCatalog(effortConfig, [
    { id: "glm-5.4" },
    { id: "provider/cheap" },
    { id: "claude-opus-5-5" },
  ]);
  const defaults = () => modelDefaults(effortConfig, live, env, [], dir);
  try {
    expect(defaults()).toEqual({
      "glm-5.4": { effortLevel: "medium" },
      "provider/cheap": { effortLevel: "medium" },
    });
    for (const level of ["auto", "unset", "xhigh", "max"]) {
      expect(
        modelDefaults(effortConfig, live, { ...env, CLAUDE_CODE_EFFORT_LEVEL: level }, [], dir),
      ).toEqual({});
    }
    mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
    const user = join(env.CLAUDE_CONFIG_DIR, "settings.json");
    mkdirSync(user);
    expect(defaults()).toEqual({
      "glm-5.4": { effortLevel: "medium" },
      "provider/cheap": { effortLevel: "medium" },
    });
    expect(savedStatusLine(env, dir)).toBe(false);
    rmSync(user, { recursive: true });
    writeFileSync(user, JSON.stringify({ modelSettings: { "glm-5.4": { effortLevel: "xhigh" } } }));
    expect(defaults()).toEqual({ "provider/cheap": { effortLevel: "medium" } });
    writeFileSync(user, JSON.stringify({ effortLevel: "high" }));
    expect(defaults()).toEqual({});
    expect(
      modelDefaults(effortConfig, live, env, ["--setting-sources=project"], dir)["glm-5.4"],
    ).toEqual({ effortLevel: "medium" });
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude/settings.local.json"), JSON.stringify({ effortLevel: "low" }));
    rmSync(user);
    expect(defaults()).toEqual({});
    rmSync(join(dir, ".claude/settings.local.json"));
    writeFileSync(
      user,
      JSON.stringify({ statusLine: { type: "command", command: "~/mine.sh" } }) +
        " ".repeat(2 ** 20),
    );
    expect(defaults()).toEqual({}); // Do not override settings we could not inspect.
    expect(savedStatusLine(env, dir)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const [auto, max] = WINDOW_VARS;
const config = sampleConfig({ pins: {} });
const catalog = resolveCatalog(config, [
  { id: "claude-opus-4-6", contextTokens: 128000 },
  { id: "provider/custom", contextTokens: 96000 },
  { id: "provider/unknown" },
]);

test("session model preserves valid choices and pins opus only over an unserved saved choice", () => {
  for (const saved of [undefined, "opus[1m]", "provider/custom"]) {
    expect(sessionModel(config, catalog, {}, saved, undefined).model).toBeUndefined();
  }
  const foreign = sessionModel(config, catalog, {}, "unserved", undefined);
  expect(foreign.model).toBe("opus");
  expect(foreign.env.ANTHROPIC_MODEL).toBe("");
  expect(foreign.notes).toHaveLength(1);
  const explicit = sessionModel(config, catalog, {}, "unserved", "another-unlisted-id");
  expect(explicit.model).toBeUndefined();
  expect(explicit.notes).toContain(
    "the requested --model is not in the live catalog; passing it through",
  );
  expect(
    explicitModel(["--model", "opus", "--model=provider/custom", "--", "--model=ignored"]),
  ).toBe("provider/custom");
});

test("a custom model starts at its provider's own default effort, a Claude model at Claude Code's", () => {
  const config = sampleConfig({ pins: {} });
  const served = resolveCatalog(config, [
    { id: "unreleased-model-9", defaultEffort: "low" },
    { id: "no-default" },
    { id: "claude-opus-5-5", defaultEffort: "low" },
  ]);
  const env = { HOME: "/missing" };
  expect(modelDefaults(config, served, env, [], "/missing")).toEqual({
    "unreleased-model-9": { effortLevel: "low" },
    "no-default": { effortLevel: "medium" },
  });
  expect(
    modelDefaults(config, served, { ...env, CLAUDE_CODE_EFFORT_LEVEL: "max" }, [], "/missing"),
  ).toEqual({});
});

test("every sized model carries its own auto-compact window, so it follows /model", () => {
  const dir = mkdtempSync(join(tmpdir(), "claudes-windows-"));
  const env = { CLAUDE_CONFIG_DIR: join(dir, "user"), HOME: "/missing" };
  const mixed = sampleConfig({ pins: {} });
  const served = resolveCatalog(mixed, [
    { id: "claude-opus-4-8", contextTokens: 1_000_000 },
    { id: "gpt-6.3-astra", contextTokens: 922_000 },
    { id: "gpt-6.2-sol", contextTokens: 872_000 },
    { id: "glm-5.4", contextTokens: 131_072 },
    { id: "small", contextTokens: 64_000 },
    { id: "alias", resolvedModel: "glm-5.4" },
    { id: "deepseek-v4" },
  ]);
  const defaults = (config = mixed) => modelDefaults(config, served, env, [], dir);
  try {
    expect(defaults()).toEqual({
      "claude-opus-4-8": { autoCompactWindow: 1_000_000 },
      "gpt-6.3-astra": { effortLevel: "medium", autoCompactWindow: 922_000 },
      "gpt-6.2-sol": { effortLevel: "medium", autoCompactWindow: 872_000 },
      "glm-5.4": { effortLevel: "medium", autoCompactWindow: 131_072 },
      // Claude Code ignores a window under its minimum and would assume 1M instead.
      small: { effortLevel: "medium", autoCompactWindow: MIN_AUTO_COMPACT_WINDOW },
      alias: { effortLevel: "medium", autoCompactWindow: 131_072 },
      // No size from the router: no window is made up, Claude Code's default stays.
      "deepseek-v4": { effortLevel: "medium" },
    });
    // A profile override sizes the session through the environment instead.
    for (const entry of Object.values(defaults({ ...mixed, maxContextTokens: 150_000 }))) {
      expect(entry).toEqual({ effortLevel: "medium" });
    }
    // The developer's own /autocompact choice for a model is left to win.
    mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
    const user = join(env.CLAUDE_CONFIG_DIR, "settings.json");
    writeFileSync(
      user,
      JSON.stringify({ modelSettings: { "gpt-6.3-astra": { autoCompactWindow: 300_000 } } }),
    );
    expect(defaults()["gpt-6.3-astra"]).toEqual({ effortLevel: "medium" });
    expect(defaults()["gpt-6.2-sol"]?.autoCompactWindow).toBe(872_000);
    // So is a window they set for every model, in either spelling.
    for (const saved of [
      { autoCompactWindow: 400_000 },
      { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000" } },
    ]) {
      writeFileSync(user, JSON.stringify(saved));
      expect(defaults()["claude-opus-4-8"]).toBeUndefined();
      expect(defaults()["gpt-6.3-astra"]).toEqual({ effortLevel: "medium" });
    }
    // An effort choice does not switch the windows off, nor the reverse.
    writeFileSync(user, JSON.stringify({ effortLevel: "high" }));
    expect(defaults()["gpt-6.3-astra"]).toEqual({ autoCompactWindow: 922_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a roster too large for one environment variable goes without its window labels", () => {
  const windows = (models: number): string => {
    const roster = Array.from({ length: models }, (_, n) => ({
      id: `vendor/model-${String(n).padStart(8, "0")}`,
      contextTokens: 128_000,
    }));
    const { env } = sessionModel(config, resolveCatalog(config, roster), {}, undefined, undefined);
    return env[MODEL_WINDOWS_VAR] ?? "";
  };
  // 31 bytes a model: 64 KiB lies between the two.
  expect(Object.keys(JSON.parse(windows(2_000)) as object)).toHaveLength(2_000);
  expect(windows(2_200)).toBe("{}");
});

test("the environment carries only whole-session windows: the shell's and the profile override", () => {
  // The router's windows are per model, so no launch model's size is pinned for the session.
  for (const launch of ["opus[1m]", "provider/custom", "provider/unknown"]) {
    const session = sessionModel(config, catalog, {}, undefined, launch);
    expect(session.env[auto]).toBeUndefined();
    expect(session.env[max]).toBeUndefined();
    expect(session.env[WINDOW_MARKER]).toBe("");
    expect(JSON.parse(session.env[MODEL_WINDOWS_VAR] ?? "")).toEqual({
      "claude-opus-4-6": 128000,
      "provider/custom": 96000,
      "provider/unknown": null,
    });
  }
  expect(sessionModel(config, catalog, {}, "opus[1m]", undefined).window).toEqual({
    tokens: 128000,
    source: "router catalog",
  });
  expect(sessionModel(config, catalog, {}, undefined, "provider/custom").window).toEqual({
    tokens: 96000,
    source: "router catalog",
  });
  expect(sessionModel(config, catalog, {}, undefined, "provider/unknown").window).toBeUndefined();
  const shell = sessionModel(config, catalog, { [auto]: "180000" }, undefined, "provider/custom");
  expect(shell.env).toMatchObject({ [auto]: "180000", [WINDOW_MARKER]: "" });
  expect(shell.window).toEqual({ tokens: 180000, source: "shell" });
  expect(buildChildEnv(shell.env)[auto]).toBe("180000");
  // The status line must show the shell's own context limit, not the router's window.
  const limited = sessionModel(config, catalog, { [max]: "64000" }, undefined, "provider/custom");
  expect(limited.env[MODEL_WINDOWS_VAR]).toBe("{}");

  const overridden = { ...config, maxContextTokens: 150000 };
  const override = sessionModel(overridden, catalog, { [max]: "200000" }, undefined, undefined);
  expect(override.env).toMatchObject({ [auto]: "150000", [max]: "200000", [WINDOW_MARKER]: auto });
  expect(override.env[MODEL_WINDOWS_VAR]).toBe("{}");
  expect(override.window).toEqual({ tokens: 150000, source: "profile override" });
  expect(buildChildEnv(override.env)[max]).toBe("200000");
  expect(buildChildEnv(override.env)[auto]).toBeUndefined();
  // A nested launch replaces the outer launch's generated value, not the shell's.
  const nested = sessionModel(config, catalog, override.env, undefined, undefined);
  expect(nested.env[auto]).toBeUndefined();
  expect(nested.env[max]).toBe("200000");
});

test("reads the configured user settings without writing them", () => {
  const dir = mkdtempSync(join(tmpdir(), "claudes-model-"));
  try {
    const env = { CLAUDE_CONFIG_DIR: dir, HOME: "/missing" };
    const path = join(dir, "settings.json");
    expect(readSavedModel(env)).toBeUndefined();
    mkdirSync(path);
    expect(readSavedModel(env)).toBeUndefined();
    rmSync(path, { recursive: true });
    writeFileSync(path, "broken JSON");
    expect(readSavedModel(env)).toBeUndefined();
    writeFileSync(path, '{"model":"provider/custom"}');
    expect(readSavedModel(env)).toBe("provider/custom");
    expect(savedStatusLine(env)).toBe(false);
    // A status-line command of the developer's own.
    writeFileSync(path, '{"statusLine":{"type":"command","command":"~/.claude/mine.sh"}}');
    expect(savedStatusLine(env)).toBe(true);
    // Invalid shapes do not install a command.
    for (const text of [
      '{"statusLine":true}',
      '{"statusLine":{"type":"command"}}',
      '{"statusLine":{"type":"command","command":" "}}',
      JSON.stringify({ statusLine: { type: "command", command: "\0" } }),
      '{"statusLine":{"type":"other","command":"foo"}}',
      '{"statusLine":false}',
      '{"statusLine":null}',
      '{"statusLine":[]}',
    ]) {
      writeFileSync(path, text);
      expect(savedStatusLine(env)).toBe(false);
    }
    writeFileSync(path, "broken JSON");
    expect(savedStatusLine(env)).toBe(true); // Cannot safely inspect: do not replace.
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a status line in the launch directory's project settings is kept too", () => {
  const dir = mkdtempSync(join(tmpdir(), "claudes-project-"));
  try {
    const env = { CLAUDE_CONFIG_DIR: join(dir, "user"), HOME: "/missing" };
    const local = join(dir, "project", ".claude");
    mkdirSync(local, { recursive: true });
    expect(savedStatusLine(env, join(dir, "project"))).toBe(false);
    writeFileSync(
      join(local, "settings.local.json"),
      '{"statusLine":{"type":"command","command":"~/mine.sh"}}',
    );
    expect(savedStatusLine(env, join(dir, "project"))).toBe(true);
    // Shared project settings count too, independently of local settings.
    rmSync(join(local, "settings.local.json"));
    writeFileSync(
      join(local, "settings.json"),
      '{"statusLine":{"type":"command","command":"~/shared.sh"}}',
    );
    expect(savedStatusLine(env, join(dir, "project"))).toBe(true);
    expect(savedStatusLine(env, join(dir, "project"), ["--setting-sources", "user"])).toBe(false);
    expect(savedStatusLine(env, join(dir, "project"), ["--setting-sources=project"])).toBe(true);
    expect(savedStatusLine(env, join(dir, "project"), ["--setting-sources", ""])).toBe(false);
    expect(
      savedStatusLine(env, join(dir, "project"), ["--system-prompt", "--setting-sources=user"]),
    ).toBe(true);
    rmSync(join(local, "settings.json"));
    // The user's file is consulted last, but it counts the same.
    mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
    writeFileSync(
      join(env.CLAUDE_CONFIG_DIR, "settings.json"),
      '{"statusLine":{"type":"command","command":"~/mine.sh"}}',
    );
    expect(savedStatusLine(env, join(dir, "project"))).toBe(true);
    expect(savedStatusLine(env, join(dir, "project"), ["--setting-sources=project"])).toBe(false);
    // A status line in an unrelated directory's project is not this session's.
    expect(savedStatusLine({ HOME: "/missing" }, join(dir, "elsewhere"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

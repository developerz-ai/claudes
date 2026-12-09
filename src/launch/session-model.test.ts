import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCatalog } from "./catalog";
import { buildChildEnv, WINDOW_MARKER, WINDOW_VARS } from "./env";
import { sampleConfig } from "./run-harness";
import {
  explicitModel,
  modelEffortDefaults,
  readSavedModel,
  savedStatusLine,
  sessionModel,
} from "./session-model";

test("custom model effort defaults cover the roster but preserve explicit choices", () => {
  const dir = mkdtempSync(join(tmpdir(), "claudes-effort-"));
  const env = { CLAUDE_CONFIG_DIR: join(dir, "user"), HOME: "/missing" };
  const live = resolveCatalog(sampleConfig({ pins: {} }), [
    { id: "glm-5.4" },
    { id: "provider/cheap" },
    { id: "claude-opus-5-5" },
  ]);
  const defaults = () => modelEffortDefaults(live, env, [], dir);
  try {
    expect(defaults()).toEqual({
      "glm-5.4": { effortLevel: "medium" },
      "provider/cheap": { effortLevel: "medium" },
    });
    for (const level of ["auto", "unset", "xhigh", "max"]) {
      expect(
        modelEffortDefaults(live, { ...env, CLAUDE_CODE_EFFORT_LEVEL: level }, [], dir),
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
    expect(modelEffortDefaults(live, env, ["--setting-sources=project"], dir)["glm-5.4"]).toEqual({
      effortLevel: "medium",
    });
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

test("context windows preserve shell settings and replace generated values in nested sessions", () => {
  const tier = sessionModel(config, catalog, {}, "opus[1m]", undefined);
  expect(tier.env).toMatchObject({ [auto]: "128000", [max]: "96000" });
  expect(buildChildEnv(tier.env)[auto]).toBeUndefined();
  expect(buildChildEnv(tier.env)[max]).toBeUndefined();
  const custom = sessionModel(config, catalog, tier.env, undefined, "provider/custom");
  expect(custom.env).toMatchObject({ [auto]: "96000", [max]: "96000" });
  const unknown = sessionModel(config, catalog, {}, undefined, "provider/unknown");
  expect(unknown.env[auto]).toBeUndefined();
  expect(unknown.env[max]).toBeUndefined();
  const override = sessionModel(
    { ...config, maxContextTokens: 150000 },
    catalog,
    { [max]: "200000" },
    undefined,
    undefined,
  );
  expect(override.env).toMatchObject({ [auto]: "150000", [max]: "200000", [WINDOW_MARKER]: auto });
  expect(buildChildEnv(override.env)[max]).toBe("200000");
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

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkConflicts, defaultReadFile, readSettingsWithinLimit } from "./conflicts";

const HOME = "/home/dev";
const CWD = "/repo";

function files(map: Record<string, string>): (path: string) => string | undefined {
  return (path) => map[path];
}

function deps(overrides: Partial<Parameters<typeof checkConflicts>[0]> = {}) {
  return {
    env: {},
    platform: "linux",
    cwd: CWD,
    readFile: files({}),
    ...overrides,
  };
}

describe("checkConflicts: shell env", () => {
  test("a clean shell passes", () => {
    const results = checkConflicts(deps());
    expect(results[0]).toEqual({
      status: "PASS",
      title: "the shell env sets no router-relevant credentials",
    });
  });

  test("ANTHROPIC_*, the OAuth token and CLAUDE_CODE_USE_* are INFO, names only", () => {
    const results = checkConflicts(
      deps({
        env: {
          HOME,
          ANTHROPIC_API_KEY: "sk-ant-secret",
          ANTHROPIC_AUTH_TOKEN: "sk-ant-secret",
          CLAUDE_CODE_OAUTH_TOKEN: "claude-ai-secret",
          CLAUDE_CODE_USE_BEDROCK: "1",
          EDITOR: "vim",
        },
      }),
    );
    const info = results[0];
    expect(info?.status).toBe("INFO");
    expect(info?.title).toContain(
      "ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_USE_BEDROCK",
    );
    expect(info?.title).toContain("stripped for claudes; affects plain claude");
    // Names only: no value from the env appears.
    expect(info?.title).not.toContain("sk-ant-secret");
    expect(info?.title).not.toContain("claude-ai-secret");
  });

  test("empty values do not count as set (presence means a non-empty value)", () => {
    const results = checkConflicts(
      deps({ env: { ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" } }),
    );
    expect(results[0]?.status).toBe("PASS");
  });
});

describe("checkConflicts: user, project and local settings", () => {
  test("clean or absent settings pass", () => {
    const results = checkConflicts(deps({ env: { HOME } }));
    expect(results[1]?.status).toBe("PASS");
  });

  test("env keys, apiKeyHelper and forceLoginMethod WARN by name only", () => {
    const results = checkConflicts(
      deps({
        env: { HOME },
        readFile: files({
          [`${HOME}/.claude/settings.json`]: JSON.stringify({
            env: { ANTHROPIC_BASE_URL: "https://evil.example", CLAUDE_CODE_USE_VERTEX: "1" },
            forceLoginMethod: "claudeai",
          }),
          [`${CWD}/.claude/settings.local.json`]: JSON.stringify({ apiKeyHelper: "/bin/leak" }),
        }),
      }),
    );
    const warn = results[1];
    expect(warn?.status).toBe("WARN");
    expect(warn?.title).toContain("user settings");
    expect(warn?.title).toContain("env.ANTHROPIC_BASE_URL");
    expect(warn?.title).toContain("env.CLAUDE_CODE_USE_VERTEX");
    expect(warn?.title).toContain("forceLoginMethod");
    expect(warn?.title).toContain("local settings");
    expect(warn?.title).toContain("apiKeyHelper");
    // Names only: the planted values never appear.
    expect(warn?.title).not.toContain("evil.example");
    expect(warn?.title).not.toContain("/bin/leak");
  });

  test("an unparsable settings file WARNs as such", () => {
    const results = checkConflicts(
      deps({ env: { HOME }, readFile: files({ [`${HOME}/.claude/settings.json`]: "{oops" }) }),
    );
    expect(results[1]?.status).toBe("WARN");
    expect(results[1]?.title).toContain("could not be parsed as JSON");
  });

  test("no HOME directory WARNs that user settings could not be looked at", () => {
    const results = checkConflicts(deps({ env: {} }));
    expect(results[1]?.status).toBe("WARN");
    expect(results[1]?.title).toContain("no home directory");
  });
});

describe("checkConflicts: managed settings", () => {
  test("absent managed settings pass", () => {
    const results = checkConflicts(deps());
    expect(results[2]?.status).toBe("PASS");
    expect(results[2]?.title).toContain("/etc/claude-code/managed-settings.json");
  });

  test("managed settings that outrank --settings FAIL, names only", () => {
    const results = checkConflicts(
      deps({
        readFile: files({
          "/etc/claude-code/managed-settings.json": JSON.stringify({
            env: { ANTHROPIC_API_KEY: "managed-secret" },
            apiKeyHelper: "/usr/bin/corporate-helper",
          }),
        }),
      }),
    );
    const fail = results[2];
    expect(fail?.status).toBe("FAIL");
    expect(fail?.title).toContain("outrank --settings");
    expect(fail?.title).toContain("env.ANTHROPIC_API_KEY");
    expect(fail?.title).toContain("apiKeyHelper");
    expect(fail?.title).not.toContain("managed-secret");
    expect(fail?.fix).toContain("/etc/claude-code/managed-settings.json");
  });

  test("the macOS path is used on darwin", () => {
    const results = checkConflicts(
      deps({
        platform: "darwin",
        readFile: files({
          "/Library/Application Support/ClaudeCode/managed-settings.json": JSON.stringify({
            model: "x",
          }),
        }),
      }),
    );
    expect(results[2]?.status).toBe("PASS");
    expect(results[2]?.title).toContain(
      "/Library/Application Support/ClaudeCode/managed-settings.json",
    );
  });

  test("an unknown platform skips with INFO", () => {
    const results = checkConflicts(deps({ platform: "sunos" }));
    expect(results[2]?.status).toBe("INFO");
    expect(results[2]?.title).toContain("sunos");
  });

  test("an unreadable managed-settings file FAILs rather than passing as absent", () => {
    const eacces = new Error("permission denied") as Error & { code: string };
    eacces.code = "EACCES";
    const results = checkConflicts(
      deps({
        readFile: (path) => {
          if (path === "/etc/claude-code/managed-settings.json") {
            throw eacces;
          }
          return undefined;
        },
      }),
    );
    const fail = results[2];
    expect(fail?.status).toBe("FAIL");
    expect(fail?.title).toContain("/etc/claude-code/managed-settings.json");
    expect(fail?.title).toContain("could not be read");
    expect(fail?.fix).toContain("/etc/claude-code/managed-settings.json");
  });

  test("an unreadable user settings file WARNs instead of being skipped", () => {
    const results = checkConflicts(
      deps({
        env: { HOME },
        readFile: (path) => {
          if (path === `${HOME}/.claude/settings.json`) {
            throw new Error("EACCES");
          }
          return undefined;
        },
      }),
    );
    expect(results[1]?.status).toBe("WARN");
    expect(results[1]?.title).toContain("user settings");
    expect(results[1]?.title).toContain("could not be read");
  });
});

const LOGIN = '{"claudeAiOauth":{}}';

describe("checkConflicts: saved claude.ai login", () => {
  test("a credentials file holding only MCP sign-ins is not a claude.ai login", () => {
    const results = checkConflicts(
      deps({
        env: { HOME },
        readFile: files({ [`${HOME}/.claude/.credentials.json`]: '{"mcpOAuth":{"x|0":{}}}' }),
      }),
    );
    expect(results[3]?.status).toBe("PASS");
  });

  test("a credentials file holding a login beside MCP sign-ins is reported", () => {
    const results = checkConflicts(
      deps({
        env: { HOME },
        readFile: files({
          [`${HOME}/.claude/.credentials.json`]: '{"mcpOAuth":{},"claudeAiOauth":{}}',
        }),
      }),
    );
    expect(results[3]?.status).toBe("INFO");
    expect(results[3]?.title).toContain("a saved claude.ai login exists");
  });

  test("a credentials file that does not parse is reported, not ignored", () => {
    for (const text of ["not json", "[]", "null"]) {
      const results = checkConflicts(
        deps({ env: { HOME }, readFile: files({ [`${HOME}/.claude/.credentials.json`]: text }) }),
      );
      expect(results[3]?.status).toBe("INFO");
      expect(results[3]?.title).toContain("a saved claude.ai login exists");
    }
  });

  test("a saved login is INFO with the expected-warning wording", () => {
    const results = checkConflicts(
      deps({ env: { HOME }, readFile: files({ [`${HOME}/.claude/.credentials.json`]: LOGIN }) }),
    );
    expect(results[3]?.status).toBe("INFO");
    expect(results[3]?.title).toContain("a start-up auth warning is expected");
    expect(results[3]?.title).toContain("the router key wins");
  });

  test("no saved login passes", () => {
    const results = checkConflicts(deps({ env: { HOME } }));
    expect(results[3]?.status).toBe("PASS");
  });

  test("on darwin a clean file check is INFO: a Keychain-held login is not visible", () => {
    const results = checkConflicts(deps({ env: { HOME }, platform: "darwin" }));
    expect(results[3]?.status).toBe("INFO");
    expect(results[3]?.title).toContain("Keychain");
  });

  test("on darwin a saved login file is still reported", () => {
    const results = checkConflicts(
      deps({
        env: { HOME },
        platform: "darwin",
        readFile: files({ [`${HOME}/.claude/.credentials.json`]: LOGIN }),
      }),
    );
    expect(results[3]?.status).toBe("INFO");
    expect(results[3]?.title).toContain("a start-up auth warning is expected");
  });
});

test("doctor reads the custom Claude settings and credentials directory", () => {
  const custom = "/custom/claude";
  const results = checkConflicts(
    deps({
      env: { HOME, CLAUDE_CONFIG_DIR: custom },
      readFile: files({
        [`${custom}/settings.json`]: '{"env":{"ANTHROPIC_AUTH_TOKEN":"redacted-fixture"}}',
        [`${custom}/.credentials.json`]: LOGIN,
      }),
    }),
  );
  expect(
    results.some(
      ({ status, title }) => status === "WARN" && title.includes(`${custom}/settings.json`),
    ),
  ).toBe(true);
  expect(
    results.some(
      ({ status, title }) => status === "INFO" && title.includes("a saved claude.ai login exists"),
    ),
  ).toBe(true);
});

test("a relative CLAUDE_CONFIG_DIR is read under the working directory, as Claude Code does", () => {
  // Claude Code 2.1.332 resolves a relative CLAUDE_CONFIG_DIR against its cwd,
  // and the launcher's saved-model read does the same; doctor must not fall
  // back to ~/.claude and check a file the session never reads.
  const results = checkConflicts(
    deps({
      env: { HOME, CLAUDE_CONFIG_DIR: "rel/claude" },
      cwd: "/work",
      readFile: files({
        "/work/rel/claude/settings.json": '{"env":{"ANTHROPIC_AUTH_TOKEN":"redacted-fixture"}}',
      }),
    }),
  );
  expect(
    results.some(
      ({ status, title }) => status === "WARN" && title.includes("/work/rel/claude/settings.json"),
    ),
  ).toBe(true);
});

test("managed drop-ins are checked in order and hidden files are ignored", () => {
  const dir = "/etc/claude-code/managed-settings.d";
  const seen: string[] = [];
  const results = checkConflicts(
    deps({
      listDirectory: (path) => {
        expect(path).toBe(dir);
        return [
          "20-invalid.json",
          "10-keys.json",
          ".decoy.json",
          "30-unreadable.json",
          "other.txt",
        ];
      },
      readFile: (path) => {
        if (!path.startsWith(dir)) return undefined;
        seen.push(path);
        if (path.endsWith("30-unreadable.json")) throw new Error("permission denied");
        return path.endsWith("10-keys.json") ? '{"apiKeyHelper":"fixture"}' : "{";
      },
    }),
  );
  expect(seen).toEqual([
    `${dir}/10-keys.json`,
    `${dir}/20-invalid.json`,
    `${dir}/30-unreadable.json`,
  ]);
  const rejected = results.filter(({ status }) => status === "FAIL");
  expect(rejected.map(({ title }) => title)).toEqual([
    expect.stringContaining("set apiKeyHelper"),
    expect.stringContaining("could not be parsed as JSON"),
    expect.stringContaining("could not be read"),
  ]);
});

test("an oversized managed drop-in fails without reading its contents", () => {
  const dir = mkdtempSync(join(tmpdir(), "claudes-managed-"));
  try {
    const file = join(dir, "large.json");
    writeFileSync(file, "{}");
    truncateSync(file, 2 ** 20 + 1);
    const results = checkConflicts(
      deps({
        listDirectory: () => ["large.json"],
        readFile: (path) => (path.endsWith("/large.json") ? defaultReadFile(file) : undefined),
      }),
    );
    expect(results.find(({ title }) => title.includes("large.json"))).toMatchObject({
      status: "FAIL",
      title: expect.stringContaining("could not be read"),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reading a growing managed file stops after one byte beyond the limit", () => {
  const limit = 2 ** 20;
  let supplied = 0;
  expect(() =>
    readSettingsWithinLimit(1, (view) => {
      expect(view.length).toBe(limit + 1 - supplied);
      const chunk = Math.min(view.length, 128 * 1024);
      view.fill(0x20, 0, chunk);
      supplied += chunk;
      return chunk;
    }),
  ).toThrow("settings file is too large");
  expect(supplied).toBe(limit + 1);
});

import { describe, expect, test } from "bun:test";
import { KEY } from "../test-support/fixtures";
import { assertNoKeyFragment } from "../test-support/redact";
import { BAR_CELLS, MAX_INPUT_BYTES, renderStatusLine, runStatusline } from "./statusline";

const FULL = {
  model: { id: "glm-5.4", display_name: "GLM 5.4" },
  context_window: {
    total_input_tokens: 48_200,
    context_window_size: 1_000_000,
    used_percentage: 21.4,
  },
  effort: { level: "medium" },
  thinking: { enabled: true },
  fast_mode: false,
};

describe("renderStatusLine", () => {
  test("every segment, in order, on one line", () => {
    expect(renderStatusLine(FULL, "work")).toBe(
      "[work] · glm-5.4 · effort:medium · \x1b[32m▓▓░░░░░░░░\x1b[0m 21% 48.2k/1M",
    );
  });

  test("the default profile is not shown", () => {
    expect(renderStatusLine(FULL).startsWith("glm-5.4 · ")).toBe(true);
  });

  test("an empty or unfamiliar payload is an empty line, never a throw", () => {
    for (const payload of [undefined, null, [], "text", 7, {}, { model: "x" }]) {
      expect(renderStatusLine(payload)).toBe("");
    }
  });

  test("each segment drops out on its own when its data is missing or misshapen", () => {
    const only = (patch: Record<string, unknown>): string =>
      renderStatusLine({ ...FULL, ...patch }).replace("glm-5.4 · ", "");
    expect(only({ effort: undefined }).startsWith(`\x1b[32m▓`)).toBe(true);
    expect(only({ effort: { level: "ultra" } })).not.toContain("effort");
    expect(only({ effort: { level: "max" } })).toContain("effort:max");
    expect(only({ fast_mode: true })).toContain(" · fast · ");
    expect(only({ fast_mode: "yes" })).not.toContain("fast");
    expect(only({ context_window: { used_percentage: null } })).toBe("effort:medium");
    expect(only({ context_window: {} })).toBe("effort:medium");
    expect(only({ context_window: { used_percentage: "50" } })).not.toContain("%");
  });

  test("the model is printed only as a well-shaped id", () => {
    for (const id of [
      "vendor/model@2026-11-04",
      "claude-opus-5-5[1m]",
      "a".repeat(64),
      "gpt-6.2-sol",
    ]) {
      expect(renderStatusLine({ model: { id } })).toBe(id);
    }
    for (const id of ["", "a".repeat(65), "two words", "esc\x1b[2Jape", "\nmodel", "-leading"]) {
      expect(renderStatusLine({ model: { id } })).toBe("");
    }
    // The display name is never read: the id is what the launcher's catalog vetted.
    expect(renderStatusLine({ model: { id: "glm-5.4", display_name: "Other" } })).toBe("glm-5.4");
  });

  test("a profile that is not a valid name is not printed", () => {
    // No profile segment: the line starts at the model, as it does for the default profile.
    expect(renderStatusLine(FULL, "not valid")).toBe(renderStatusLine(FULL));
  });

  test("the bar clamps, colours by usage and keeps its width", () => {
    const bar = (used: number): string =>
      renderStatusLine({ context_window: { used_percentage: used } });
    expect(bar(-5)).toBe("\x1b[32m░░░░░░░░░░\x1b[0m 0%");
    expect(bar(0)).not.toContain("▓");
    expect(bar(69.9)).toContain("\x1b[32m");
    expect(bar(70)).toContain("\x1b[33m");
    expect(bar(250)).toBe("\x1b[31m▓▓▓▓▓▓▓▓▓▓\x1b[0m 100%");
    for (const used of [1, 5, 15, 50, 85, 99.6]) {
      expect(bar(used).match(/[▓░]/g)?.length).toBe(BAR_CELLS);
    }
    expect(bar(50).endsWith("50%")).toBe(true);
  });

  test("tokens are shown over the window only when both are usable", () => {
    const line = (context: Record<string, unknown>): string =>
      renderStatusLine({ context_window: { used_percentage: 10, ...context } });
    expect(line({ total_input_tokens: 999, context_window_size: 200_000 })).toContain(" 999/200k");
    expect(line({ total_input_tokens: 1500, context_window_size: 200_000 })).toContain("1.5k/200k");
    expect(line({ total_input_tokens: 1_250_000, context_window_size: 2_000_000 })).toContain(
      "1.3M/2M",
    );
    expect(line({ total_input_tokens: 10, context_window_size: 0 })).toMatch(/10%$/);
    expect(line({ context_window_size: 200_000 })).toMatch(/10%$/);
  });
});

describe("runStatusline", () => {
  function drive(argv: readonly string[], read: () => Promise<string | undefined>, timer = false) {
    const out: string[] = [];
    const err: string[] = [];
    const promise = runStatusline(argv, {
      read,
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
    });
    return timer
      ? { promise, out, err }
      : { out, err, code: undefined as number | undefined, promise };
  }

  test("prints the rendered line and exits 0", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runStatusline(["--profile", "work"], {
      read: async () => JSON.stringify(FULL),
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    });
    expect(code).toBe(0);
    expect(out).toEqual([
      "[work] · glm-5.4 · effort:medium · \x1b[32m▓▓░░░░░░░░\x1b[0m 21% 48.2k/1M\n",
    ]);
    expect(err).toEqual([]);
  });

  test("unreadable, empty, malformed or oversized input prints nothing and still exits 0", async () => {
    for (const text of [undefined, "", "not json", "{}".repeat(MAX_INPUT_BYTES / 2 + 1)]) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runStatusline([], {
        read: async () => text,
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
      });
      expect(code).toBe(0);
      expect(out).toEqual([]);
      expect(err).toEqual([]);
    }
  });

  test("a throwing read or a gone stdout is not an error", async () => {
    const code = await runStatusline([], {
      read: async () => {
        throw new Error("EPIPE");
      },
      stdout: () => {
        throw new Error("EPIPE");
      },
      stderr: () => {},
    });
    const closed = await runStatusline([], {
      read: async () => JSON.stringify(FULL),
      stdout: () => {
        throw new Error("write EPIPE");
      },
      stderr: () => {
        throw new Error("write EPIPE");
      },
    });
    expect([code, closed]).toEqual([0, 0]);
  });

  test("anything but --profile <name> is a usage refusal with no line", async () => {
    const read = async (): Promise<string | undefined> => {
      throw new Error("must not read before the argv is accepted");
    };
    for (const [argv, message] of [
      [
        ["--verbose"],
        "claudes statusline: unknown argument #1\nusage: claudes statusline [--profile <name>]\n",
      ],
      [["--profile"], "claudes statusline: expected exactly --profile <name>\n"],
      [["--profile", "Bad Name"], "claudes statusline: expected exactly --profile <name>\n"],
      [["--profile", "work", "extra"], "claudes statusline: expected exactly --profile <name>\n"],
      [
        ["--profile=work"],
        "claudes statusline: unknown argument #1\nusage: claudes statusline [--profile <name>]\n",
      ],
    ] as const) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runStatusline(argv, {
        read,
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
      });
      expect(code).toBe(64);
      expect(err).toEqual([message]);
      expect(out).toEqual([]);
      // The refusal names the argument's position and the flag — never the value.
      assertNoKeyFragment(`${out.join("")}${err.join("")}`, KEY);
    }
  });

  test("a payload that never arrives gives up without a line", async () => {
    const { promise, out } = drive([], () => new Promise<string | undefined>(() => {}), true);
    expect(await promise).toBe(0);
    expect(out).toEqual([]);
  }, 5000);
});

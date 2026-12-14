import { expect, test } from "bun:test";
import { classify, offRouterOption, restrictedSession, takesMcpConfig } from "./subcommands";

test("recognizes Claude Code first-argument commands", () => {
  for (const word of [
    "attach",
    "logs",
    "stop",
    "kill",
    "rm",
    "respawn",
    "daemon",
    "mcp",
    "plugin",
    "plugins",
    "update",
    "upgrade",
    "install",
    "auth",
    "auto-mode",
    "import",
    "purge",
    "setup-token",
    "gateway",
    "-h",
  ]) {
    expect(classify([word, "--help"])).toBe("manage");
  }
  for (const word of ["agents", "remote-control"]) {
    expect(classify([word, "--help"])).toBe("dispatch");
  }
  expect(classify(["stop the server"])).toBe("session");
  expect(classify(["-p", "stop"])).toBe("session");
});

test("finds off-router modes before the option terminator", () => {
  for (const flag of ["--cloud", "--environment", "--desktop"]) {
    expect(offRouterOption(["-p", "hi", `${flag}=private`])).toBe(flag);
    expect(offRouterOption(["--", flag])).toBeUndefined();
  }
  expect(offRouterOption(["ultrareview", "--help"])).toBe("ultrareview");
  expect(offRouterOption(["--system-prompt", "--cloud", "-p", "hi"])).toBeUndefined();
  expect(offRouterOption(["--unknown", "--cloud"])).toBe("--cloud");
});

test("finds --restricted before the option terminator", () => {
  expect(restrictedSession(["--restricted", "-p", "hi"])).toBe(true);
  expect(restrictedSession(["-p", "hi", "--restricted"])).toBe(true);
  expect(restrictedSession(["-p", "--", "--restricted"])).toBe(false);
  expect(restrictedSession(["--append-system-prompt", "--restricted", "-p", "hi"])).toBe(false);
  expect(restrictedSession(["-p", "hi"])).toBe(false);
});

test("sessions and agents take the router's MCP config; remote-control and management do not", () => {
  for (const args of [[], ["-p", "hi"], ["--model", "opus"], ["agents"], ["agents", "--help"]]) {
    expect(takesMcpConfig(args)).toBe(true);
  }
  for (const args of [
    ["remote-control"],
    ["remote-control", "--help"],
    ["mcp", "list"],
    ["plugin"],
  ]) {
    expect(takesMcpConfig(args)).toBe(false);
  }
});

test("a launch in Claude Code's strict MCP mode never takes the router's MCP config", () => {
  for (const args of [
    ["--strict-mcp-config"],
    ["-p", "hi", "--strict-mcp-config"],
    ["--strict-mcp-config", "--mcp-config=/tmp/mine.json"],
    ["agents", "--strict-mcp-config"],
  ]) {
    expect(takesMcpConfig(args)).toBe(false);
  }
  for (const args of [
    ["--strict-mcp-config=true"],
    ["--strict-mcp-configs"],
    ["--mcp-config=/tmp/mine.json"],
  ]) {
    expect(takesMcpConfig(args)).toBe(true);
  }
});

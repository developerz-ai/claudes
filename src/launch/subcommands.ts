/** Claude Code 2.1.331 first-argument commands that use its standalone environment. */
const MANAGE = new Set([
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
]);

const DISPATCH = new Set(["agents", "remote-control"]);
const OFF_ROUTER_FLAGS = new Set(["--cloud", "--environment", "--desktop"]);

// Only definite single values of these options can mask a flag-shaped token.
const TEXT_OPTIONS = new Set(["--system-prompt", "--append-system-prompt"]);

export function classify(args: readonly string[]): "manage" | "dispatch" | "session" {
  const first = args[0];
  if (first !== undefined && MANAGE.has(first)) return "manage";
  if (first !== undefined && DISPATCH.has(first)) return "dispatch";
  return "session";
}

/**
 * Claude Code's strict MCP mode: only the MCP config files the caller hands
 * it are loaded, so the router's must not be one of them.
 */
const STRICT_MCP_CONFIG = "--strict-mcp-config";

/**
 * True when the launch hands Claude Code the router's MCP config: every
 * session, and of the dispatch commands only `agents` — verified on Claude
 * Code 2.1.346, where `claude agents --help` lists the MCP config option and
 * `claude remote-control --help` does not. Management commands never get it,
 * and neither does a launch whose own argv carries the exact token
 * `--strict-mcp-config`: the caller chose its MCP servers itself.
 */
export function takesMcpConfig(args: readonly string[]): boolean {
  if (args.includes(STRICT_MCP_CONFIG)) return false;
  const launchClass = classify(args);
  return launchClass === "session" || (launchClass === "dispatch" && args[0] === "agents");
}

export function offRouterOption(args: readonly string[]): string | undefined {
  if (args[0] === "ultrareview") return "ultrareview";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    const name = arg.split("=", 1)[0] ?? "";
    if (OFF_ROUTER_FLAGS.has(name)) return name;
    if (TEXT_OPTIONS.has(arg) && args[i + 1] !== "--") i++;
  }
  return undefined;
}

/**
 * True when the session runs in Claude Code's restricted mode, which refuses
 * bypassPermissions outright: the launcher's default mode must then stay off.
 */
export function restrictedSession(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (arg === "--restricted") return true;
    if (TEXT_OPTIONS.has(arg) && args[i + 1] !== "--") i++;
  }
  return false;
}

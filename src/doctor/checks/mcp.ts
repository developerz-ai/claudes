import type { Env } from "../../config/paths";
import type { Config } from "../../config/schema";
import { mcpEnabled, routerMcp, skippedNote, unusableListReason } from "../../launch/mcp-config";
import type { FetchLike } from "../../router/client";
import type { CheckResult } from "../results";

/** The same budget the router check gets; a static file answers far faster. */
const MCP_TIMEOUT_MS = 10_000;

export interface McpDeps {
  readonly config: Config;
  readonly env: Env;
  readonly fetch: FetchLike;
  readonly timeoutMs?: number;
}

/**
 * The router's MCP server list, as a launch would fetch and validate it.
 * Names only, never a URL: doctor output is pasted into public issues. Never
 * FAILs — a session starts whatever becomes of the list.
 */
export async function checkMcp(deps: McpDeps): Promise<CheckResult[]> {
  if (!mcpEnabled(deps.env)) {
    return [{ status: "INFO", title: "the router's MCP servers are turned off by CLAUDES_MCP" }];
  }
  const outcome = await routerMcp(deps.config, deps.fetch, deps.timeoutMs ?? MCP_TIMEOUT_MS);
  if (outcome.kind === "none") {
    return [{ status: "INFO", title: "the router publishes no MCP server list" }];
  }
  if (outcome.kind === "unavailable" || outcome.kind === "invalid") {
    return [
      {
        status: "WARN",
        title: unusableListReason(outcome),
        fix:
          outcome.kind === "unavailable"
            ? "sessions use the last copy, or start without the router's MCP servers; check the router is reachable"
            : "sessions use the last copy, or start without the router's MCP servers; ask the router's operator to fix the list",
      },
    ];
  }
  const names = outcome.servers.map((server) => server.name);
  const results: CheckResult[] = [
    {
      status: "PASS",
      title:
        names.length === 0
          ? "the router publishes an empty MCP server list"
          : `${names.length} MCP ${names.length === 1 ? "server" : "servers"} from the router: ${names.join(", ")}`,
    },
  ];
  for (const skipped of outcome.skipped) {
    results.push({
      status: "WARN",
      title: skippedNote(skipped),
      fix: "ask the router's operator to fix the list; the other servers still load",
    });
  }
  for (const server of outcome.servers) {
    const port = server.oauth?.callbackPort;
    if (port !== undefined) {
      results.push({
        status: "INFO",
        title: `${server.name} signs in through localhost:${port}; that port must be free`,
      });
    }
  }
  return results;
}

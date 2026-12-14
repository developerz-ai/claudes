import { connect } from "node:net";
import type { Env } from "../../config/paths";
import type { Config } from "../../config/schema";
import { mcpEnabled, routerMcp, skippedNote, unusableListReason } from "../../launch/mcp-config";
import type { FetchLike } from "../../router/client";
import type { CheckResult } from "../results";

/** The same budget the router check gets; a static file answers far faster. */
const MCP_TIMEOUT_MS = 10_000;

/** How long a loopback connect may take before the port's state counts as unknown. */
const PORT_PROBE_TIMEOUT_MS = 500;

/** The connect errors that mean nothing listens there (or the address does not exist here). */
const NOTHING_LISTENING: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

/** Doctor's line when the router failed its health check, in place of this check. */
export const MCP_SKIPPED_UNHEALTHY: CheckResult = {
  status: "INFO",
  title: "MCP server list check skipped — the router failed its health check",
};

/** True when something listens on the localhost port, false when nothing does, undefined when unknown. */
export type PortInUse = (port: number) => Promise<boolean | undefined>;

export interface McpDeps {
  readonly config: Config;
  readonly env: Env;
  readonly fetch: FetchLike;
  readonly timeoutMs?: number;
  readonly portInUse?: PortInUse;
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
  // Every distinct port (at most one per server, so at most 32) is probed at
  // once: one after another, ports that time out would cost their sum.
  const probe = deps.portInUse ?? loopbackPortInUse;
  const probes = new Map<number, Promise<boolean | undefined>>();
  const pinned: { readonly name: string; readonly port: number }[] = [];
  for (const server of outcome.servers) {
    const port = server.oauth?.callbackPort;
    if (port === undefined) continue;
    if (!probes.has(port)) {
      const inUse = probe(port).catch(() => undefined);
      probes.set(port, inUse);
    }
    pinned.push({ name: server.name, port });
  }
  const answers = await Promise.all(pinned.map(({ port }) => probes.get(port)));
  pinned.forEach(({ name, port }, index) => {
    results.push(callbackPortLine(name, port, answers[index]));
  });
  return results;
}

/** One line per pinned callback port: WARN when something already listens there. */
function callbackPortLine(name: string, port: number, inUse: boolean | undefined): CheckResult {
  const signsIn = `${name} signs in through localhost:${port}`;
  if (inUse === true) {
    return {
      status: "WARN",
      title: `${signsIn}, and something on this machine is already listening there`,
      fix: `free port ${port} before you sign in to ${name} with /mcp`,
    };
  }
  return {
    status: "INFO",
    title: inUse === false ? `${signsIn}; that port is free` : `${signsIn}; that port must be free`,
  };
}

/**
 * Whether anything listens on the port at 127.0.0.1 or [::1] — the browser's
 * `localhost` may reach either — found by connecting, never by binding, so
 * the probe holds nothing and sees a wildcard listener on every platform.
 */
export async function loopbackPortInUse(port: number): Promise<boolean | undefined> {
  const answers = await Promise.all(
    ["127.0.0.1", "::1"].map((host) => listening(host, port, PORT_PROBE_TIMEOUT_MS)),
  );
  if (answers.includes(true)) return true;
  return answers.includes(undefined) ? undefined : false;
}

function listening(host: string, port: number, timeoutMs: number): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const settle = (answer: boolean | undefined): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => settle(undefined), timeoutMs);
    socket.once("connect", () => settle(true));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      settle(typeof err.code === "string" && NOTHING_LISTENING.has(err.code) ? false : undefined);
    });
  });
}

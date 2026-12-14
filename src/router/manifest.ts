import {
  cancelUnreadBody,
  errorName,
  type FetchLike,
  isRouterError,
  isTimeoutName,
  readBodyCapped,
  request,
} from "./client";

/**
 * The MCP server list a router publishes, fetched from a fixed path on the
 * router's own origin. The request carries no credential — the list is a
 * static file, and the key has no reason to travel to it — and keeps the
 * client's hardening: `redirect: "error"`, the caller's timeout, a body cap,
 * and failures named by shape only. It never throws: a missing or broken
 * list must never stop a launch.
 */

/** Where a router publishes its MCP server list, under its base URL. */
export const MCP_MANIFEST_PATH = "/.well-known/claudes/mcp.json";

/** The largest list accepted: far more than 32 servers need. */
export const MAX_MANIFEST_BYTES = 64 * 1024;

export type ManifestResponse =
  /** HTTP 200: the body, not yet parsed or validated. */
  | { readonly kind: "body"; readonly text: string }
  /** HTTP 404: the router publishes no list. */
  | { readonly kind: "none" }
  /** No usable answer: another status, a network error, a timeout or a redirect. */
  | { readonly kind: "unavailable"; readonly reason: string }
  /** An answer too large to accept. */
  | { readonly kind: "invalid"; readonly reason: string };

/**
 * GET `${baseUrl}/.well-known/claudes/mcp.json` with no credential. Every
 * reason is a fixed phrase or an HTTP status — never the URL, never an
 * underlying message.
 */
export async function fetchManifest(
  baseUrl: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<ManifestResponse> {
  const endpoint = `${baseUrl}${MCP_MANIFEST_PATH}`;
  let res: Response;
  try {
    res = await request(endpoint, { Accept: "application/json" }, fetchImpl, timeoutMs);
  } catch (err) {
    return { kind: "unavailable", reason: unreachableReason(err, endpoint) };
  }
  if (res.status === 404) {
    await cancelUnreadBody(res);
    return { kind: "none" };
  }
  if (res.status !== 200) {
    await cancelUnreadBody(res);
    return { kind: "unavailable", reason: `HTTP ${res.status}` };
  }
  try {
    return { kind: "body", text: await readBodyCapped(endpoint, res, MAX_MANIFEST_BYTES) };
  } catch (err) {
    // readBodyCapped raises a RouterError for one thing only: the cap.
    if (isRouterError(err)) {
      return { kind: "invalid", reason: `it is larger than ${MAX_MANIFEST_BYTES / 1024} KiB` };
    }
    if (isTimeoutName(err)) {
      return { kind: "unavailable", reason: "timed out" };
    }
    return { kind: "unavailable", reason: `the answer could not be read (${errorName(err)})` };
  }
}

/** The client's shape-only diagnostic: an errno, a class name or "refused a redirect". */
const DIAGNOSTIC = /^[A-Za-z][A-Za-z0-9_ ]{0,63}$/;

/**
 * The request's failure without the URL: the RouterError's flags, else the
 * shape-only diagnostic the client put in the parentheses of its own
 * "could not reach <endpoint> (<diagnostic>)" message.
 */
function unreachableReason(err: unknown, endpoint: string): string {
  if (!isRouterError(err)) {
    return `could not connect (${errorName(err)})`;
  }
  if (err.timedOut) {
    return "timed out";
  }
  if (err.tlsVerifyCode !== undefined) {
    return `the TLS certificate was not trusted (${err.tlsVerifyCode})`;
  }
  const prefix = `could not reach ${endpoint} (`;
  const message = err.message;
  if (message.startsWith(prefix) && message.endsWith(")")) {
    const diagnostic = message.slice(prefix.length, -1);
    if (DIAGNOSTIC.test(diagnostic)) {
      return `could not connect (${diagnostic})`;
    }
  }
  return "could not connect";
}

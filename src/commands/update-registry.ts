import { Buffer } from "node:buffer";
import type { FetchLike } from "../router/client";
import { errorName } from "../router/errors";

export const PACKAGE_SCOPE = "@developerz.ai";
/** The one name claudes is published under; the unscoped `claudes` is someone else's. */
export const PACKAGE_NAME = `${PACKAGE_SCOPE}/claudes`;
/** Where the version is read and where the install is pinned to: never two registries. */
export const REGISTRY = "https://registry.npmjs.org/";

const LATEST_URL = `${REGISTRY}${PACKAGE_NAME}/latest`;
const TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 2 ** 20; // one version's manifest is a few KiB
/** Releases are plain x.y.z; the version also becomes an argument of the install. */
const VERSION_PATTERN = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
/** Errno-looking tokens only; never free text. */
const CAUSE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;

export type LatestVersion =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly reason: string };

/**
 * The version npm's `latest` tag points at. The timeout covers the headers and
 * the body; a failure is named by its shape, never by relayed text.
 */
export async function latestVersion(
  fetchImpl: FetchLike,
  timeoutMs: number = TIMEOUT_MS,
): Promise<LatestVersion> {
  let text: string | undefined;
  try {
    const res = await fetchImpl(LATEST_URL, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) return { ok: false, reason: `HTTP ${res.status}` };
    text = await readCapped(res);
  } catch (err) {
    return { ok: false, reason: failureReason(err) };
  }
  if (text === undefined) return { ok: false, reason: "answer too large" };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: "non-JSON answer" };
  }
  const version = (body as { version?: unknown } | null)?.version;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    return { ok: false, reason: "invalid version" };
  }
  return { ok: true, version };
}

/** True when `candidate` is a later release than `current`; both are plain x.y.z. */
export function isNewer(candidate: string, current: string): boolean {
  const theirs = candidate.split(".").map(Number);
  const ours = current.split(".").map(Number);
  for (const [index, field] of theirs.entries()) {
    const own = ours[index] ?? 0;
    if (field !== own) return field > own;
  }
  return false;
}

/** The body as text, or undefined once it exceeds MAX_BODY_BYTES; leaving the loop cancels it. */
async function readCapped(res: Response): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body ?? []) {
    total += chunk.byteLength;
    if (total > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function failureReason(err: unknown): string {
  const name = errorName(err);
  if (name === "TimeoutError" || name === "AbortError") return "timed out";
  const cause = err instanceof Error ? err.cause : undefined;
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && CAUSE_CODE_PATTERN.test(code) ? code : name;
}

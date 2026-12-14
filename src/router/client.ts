import { Buffer } from "node:buffer";
import { keyFragmentOffset, MODEL_ID_PATTERN, ROUTER_KEY_PREFIX } from "../config/schema";
import { errorName, isRouterError, RouterError } from "./errors";

/**
 * Client for the self-hosted, Anthropic-compatible router. The router key only
 * ever travels in the Authorization header — never in a URL, error message, or
 * log. Underlying fetch failures can quote the offending header value verbatim
 * ("…Bearer mar_live_… is an invalid header value"), so no `err.message` is
 * ever interpolated into an error: endpoints are named, statuses are named,
 * error classes are named by their `err.name`, and everything user-facing is
 * passed through `scrub` as a second line of defence.
 */

export { errorName, isRouterError, RouterError, scrub } from "./errors";

export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; redirect: "error"; signal: AbortSignal },
) => Promise<Response>;

const TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 2 ** 20; // 1 MiB is far more than either endpoint returns
const VERSION_PATTERN = /^[0-9A-Za-z.+_-]{1,64}$/;
/** Errno-looking tokens only (`ECONNREFUSED`, `EAI_AGAIN`); never free text. */
const CAUSE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;

/**
 * The errno codes Node puts on `err.cause.code` when TLS certificate
 * verification itself failed (a "fetch failed" TypeError wrapping them): the
 * launcher appends a TLS note to the unreachable message for exactly these —
 * which note is the launcher's call, keyed off the code it reads here. This is
 * the one list; the launcher's note table is tested to cover every entry.
 */
export const TLS_VERIFY_CODES: ReadonlySet<string> = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** GET `${baseUrl}/healthz`; resolves the router's version string. */
export async function health(
  baseUrl: string,
  fetchImpl: FetchLike,
  timeoutMs: number = TIMEOUT_MS,
): Promise<string> {
  const endpoint = `${baseUrl}/healthz`;
  const res = await request(endpoint, {}, fetchImpl, timeoutMs);
  if (res.status !== 200) {
    await cancelUnreadBody(res);
    throw new RouterError(`GET ${endpoint} failed: HTTP ${res.status}`, res.status);
  }
  const body = await parseJson(endpoint, res, timeoutMs, true);
  if (
    typeof body !== "object" ||
    body === null ||
    typeof (body as { version?: unknown }).version !== "string"
  ) {
    throw invalidVersionError(`GET ${endpoint} returned JSON without a string "version"`);
  }
  const version = (body as { version: string }).version;
  if (!VERSION_PATTERN.test(version)) {
    // The version is printed to the user; never relay raw router bytes.
    throw invalidVersionError(`GET ${endpoint}: router returned an invalid version string`);
  }
  return version;
}

/**
 * The router's `billing_class`: the cheapest way this key is served the model
 * right now — `subscription` while a subscription account would take the
 * request, even when a metered account serves the model too.
 */
export const BILLING_CLASSES = ["subscription", "metered", "free"] as const;
export type BillingClass = (typeof BILLING_CLASSES)[number];

/** Claude Code's effort levels. */
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** The row's `reasoning.default`; any other shape or level is dropped, never refused. */
function defaultEffort(reasoning: unknown): EffortLevel | undefined {
  if (typeof reasoning !== "object" || reasoning === null) return undefined;
  const value = (reasoning as { default?: unknown }).default;
  return EFFORT_LEVELS.find((level) => level === value);
}

export interface ModelEntry {
  readonly id: string;
  readonly displayName?: string;
  readonly contextTokens?: number;
  readonly maxOutputTokens?: number;
  readonly resolvedModel?: string;
  /** The provider's own default reasoning effort, when it is one Claude Code has. */
  readonly defaultEffort?: EffortLevel;
  readonly billingClass?: BillingClass;
  /**
   * The router's `billing_classes` (2.92.0 on): every class the model may be
   * billed by for this key, cooling accounts included, in `BILLING_CLASSES`
   * order — what shows a metered fallback behind a subscription.
   */
  readonly billingClasses?: readonly BillingClass[];
}

function safeId(value: unknown, key: string): value is string {
  return (
    typeof value === "string" &&
    MODEL_ID_PATTERN.test(value) &&
    !value.includes(ROUTER_KEY_PREFIX) &&
    keyFragmentOffset(value, key) === undefined
  );
}

function positiveSize(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** A class this client knows, else undefined: an unknown one is shown as nothing, never refused. */
function billingClass(value: unknown): BillingClass | undefined {
  return BILLING_CLASSES.find((known) => known === value);
}

/**
 * The whole set, or undefined when it is not an array of known classes: a set
 * with a member this client does not know would understate the bill, so it is
 * dropped whole rather than trimmed.
 */
function billingClasses(value: unknown): readonly BillingClass[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((member) => billingClass(member) !== undefined)) return undefined;
  return BILLING_CLASSES.filter((known) => value.includes(known));
}

function displayLabel(value: unknown, key: string): string | undefined {
  if (
    typeof value !== "string" ||
    value.includes(ROUTER_KEY_PREFIX) ||
    keyFragmentOffset(value, key) !== undefined
  )
    return undefined;
  const label = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .slice(0, 100);
  return label.length > 0 && keyFragmentOffset(label, key) === undefined ? label : undefined;
}

/** GET `${baseUrl}/v1/models` with the key as a bearer token; resolves safe model entries. */
export async function models(
  baseUrl: string,
  key: string,
  fetchImpl: FetchLike,
  timeoutMs: number = TIMEOUT_MS,
): Promise<ModelEntry[]> {
  const endpoint = `${baseUrl}/v1/models`;
  const res = await request(endpoint, { Authorization: `Bearer ${key}` }, fetchImpl, timeoutMs);
  if (res.status !== 200) {
    await cancelUnreadBody(res);
    throw new RouterError(`GET ${endpoint} failed: HTTP ${res.status}`, res.status);
  }
  const body = await parseJson(endpoint, res, timeoutMs, false);
  if (
    typeof body !== "object" ||
    body === null ||
    !Array.isArray((body as { data?: unknown }).data)
  ) {
    throw new RouterError(`GET ${endpoint} returned JSON without a "data" array`);
  }
  const entries = new Map<string, ModelEntry>();
  for (const raw of (body as { data: unknown[] }).data) {
    if (
      typeof raw !== "object" ||
      raw === null ||
      typeof (raw as { id?: unknown }).id !== "string"
    ) {
      throw new RouterError(`GET ${endpoint} returned a malformed model entry`);
    }
    const row = raw as Record<string, unknown>;
    if (!safeId(row.id, key) || entries.has(row.id)) continue;
    entries.set(row.id, {
      id: row.id,
      displayName: displayLabel(row.display_name, key),
      contextTokens: positiveSize(row.max_input_tokens) ?? positiveSize(row.context_length),
      maxOutputTokens: positiveSize(row.max_tokens) ?? positiveSize(row.max_completion_tokens),
      resolvedModel: safeId(row.resolved_model, key) ? row.resolved_model : undefined,
      defaultEffort: defaultEffort(row.reasoning),
      billingClass: billingClass(row.billing_class),
      billingClasses: billingClasses(row.billing_classes),
    });
  }
  return [...entries.values()];
}

/**
 * One GET with the client's hardening: `redirect: "error"`, the timeout
 * signal, and a failure classified by shape (a RouterError naming the
 * endpoint), never by the underlying message. Exported for the MCP list's
 * fetch (src/router/manifest.ts), which sends no credential through it.
 */
export async function request(
  endpoint: string,
  headers: Record<string, string>,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await fetchImpl(endpoint, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw unreachable(endpoint, err, timeoutMs);
  }
}

/**
 * The abort-shape names a signal-budget expiry can surface as — `TimeoutError`
 * from `AbortSignal.timeout` itself, `AbortError` from an aborted read. Both
 * mean the budget expired, so every timeout classification must accept
 * exactly these two names, together: pre-headers in `unreachable`, mid-body
 * in `parseJson`.
 */
export function isTimeoutName(err: unknown): boolean {
  const name = errorName(err);
  return name === "TimeoutError" || name === "AbortError";
}

/** The one timeout RouterError, so both classification sites stay byte-identical. */
function timeoutError(endpoint: string, timeoutMs: number): RouterError {
  return new RouterError(`GET ${endpoint} timed out after ${timeoutMs / 1000}s`, undefined, true);
}

/**
 * The error for a /healthz answer that carried no usable version: the probe
 * answered, so the launcher refuses it differently from an unreachable
 * router. The version itself is never relayed — it can carry key material.
 */
function invalidVersionError(message: string): RouterError {
  return new RouterError(message, undefined, false, undefined, true);
}

function unreachable(endpoint: string, err: unknown, timeoutMs: number): RouterError {
  if (isTimeoutName(err)) {
    return timeoutError(endpoint, timeoutMs);
  }
  // Flagged by errno only, so no underlying message text decides the hint.
  return new RouterError(
    `could not reach ${endpoint} (${diagnostic(err)})`,
    undefined,
    false,
    tlsVerifyCodeOf(err),
  );
}

/** The failure's certificate-verification errno, when its cause carries one. */
function tlsVerifyCodeOf(err: unknown): string | undefined {
  try {
    if (!(err instanceof Error)) {
      return undefined;
    }
    const code = causeCodeOf(err) ?? "";
    return TLS_VERIFY_CODES.has(code) ? code : undefined;
  } catch {
    return undefined; // an exotic object (prototype trap) decides nothing
  }
}

/**
 * The short token in the parentheses of an unreachable-endpoint error. Only
 * machine-readable shapes are eligible — an errno from `err.cause.code`, or a
 * class name — so no underlying message text can reach the user.
 */
function diagnostic(err: unknown): string {
  try {
    return classify(err);
  } catch {
    return errorName(err); // an exotic object must not escape the RouterError contract
  }
}

function classify(err: unknown): string {
  if (err instanceof Error) {
    // An errno wins: a DNS or TLS failure can mention "redirect" in its text
    // (a hostname, a certificate SAN), and must still be reported by code.
    const code = causeCodeOf(err);
    if (code !== undefined) {
      return code;
    }
    // fetch(…, {redirect: "error"}): Node rejects with TypeError("fetch
    // failed") whose code-less cause is exactly "unexpected redirect"; Bun
    // puts a fixed phrase at the start of err.message. Matched exactly, never
    // printed.
    if (err instanceof TypeError && saysRedirect(err)) {
      return "refused a redirect";
    }
  }
  return errorName(err);
}

/** True only for the runtimes' exact refused-redirect shapes; never throws. */
function saysRedirect(err: Error): boolean {
  try {
    if (causeMessageOf(err) === "unexpected redirect") {
      return true;
    }
    return /^(UnexpectedRedirect\b|redirect mode is set to error\b)/.test(err.message);
  } catch {
    return false;
  }
}

/** Reads `err.cause` defensively: a throwing getter must not escape. */
function causeOf(err: Error): unknown {
  try {
    return (err as { readonly cause?: unknown }).cause;
  } catch {
    return undefined;
  }
}

/** The cause's message, when the cause is an Error; never throws. */
function causeMessageOf(err: Error): string {
  const cause = causeOf(err);
  if (!(cause instanceof Error)) {
    return "";
  }
  try {
    return cause.message;
  } catch {
    return "";
  }
}

/** The cause's errno-looking code, when it has one; never throws. */
function causeCodeOf(err: Error): string | undefined {
  const cause = causeOf(err);
  if (cause === null || typeof cause !== "object") {
    return undefined;
  }
  try {
    const code = (cause as { readonly code?: unknown }).code;
    return typeof code === "string" && CAUSE_CODE_PATTERN.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the body as JSON. `healthProbe` marks the /healthz probe: there an
 * unusable payload means the router answered without a usable version, which
 * the launcher refuses differently from an unreachable router. /v1/models
 * carries no version, so its non-JSON body stays an ordinary refusal.
 */
async function parseJson(
  endpoint: string,
  res: Response,
  timeoutMs: number,
  healthProbe: boolean,
): Promise<unknown> {
  let text: string;
  try {
    text = await readBodyCapped(endpoint, res);
  } catch (err) {
    if (isRouterError(err)) {
      throw err;
    }
    // The signal budget guards the body read too: a stall after the headers
    // is the same timeout as a pre-headers stall — same message, budget and
    // flag — not a degraded "body could not be read".
    if (isTimeoutName(err)) {
      throw timeoutError(endpoint, timeoutMs);
    }
    throw new RouterError(`GET ${endpoint} body could not be read (${errorName(err)})`);
  }
  try {
    return JSON.parse(text);
  } catch {
    const message = `GET ${endpoint} returned a non-JSON body`;
    if (healthProbe) {
      throw invalidVersionError(message);
    }
    throw new RouterError(message);
  }
}

/** Best-effort disposal must never replace the refusal or expose cleanup errors. */
export async function cancelUnreadBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Both synchronous throws and rejected cancellations leave the refusal intact.
  }
}

/**
 * Reads the response body, refusing anything larger than `maxBytes` (the
 * client's own 1 MiB unless the caller sets a tighter cap) with a RouterError;
 * any other failure of the read propagates as the runtime raised it.
 */
export async function readBodyCapped(
  endpoint: string,
  res: Response,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<string> {
  const declared = res.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      await cancelUnreadBody(res);
      throw new RouterError(`GET ${endpoint} response body exceeds ${maxBytes} bytes`);
    }
  }
  // Only null-body statuses (204/205/304) carry a null body, and those never
  // reach here — the 200 gate above already rejected them — so a null body
  // from an off-spec fetch is simply empty, not a second code path.
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (reader !== undefined) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value === undefined) {
      continue;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {
        // the connection is being discarded either way
      });
      throw new RouterError(`GET ${endpoint} response body exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

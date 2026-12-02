import { configDir, type Env, profileFile } from "../config/paths";
import { selectProfile } from "../config/profile";
import {
  baseUrlSchema,
  type Config,
  formatZodIssues,
  keyFragmentOffset,
  ROUTER_KEY_PATTERN,
  ROUTER_KEY_PREFIX,
} from "../config/schema";
import { readConfig, writeConfig } from "../config/store";
import { isTruthyToggle } from "../launch/provider-switches";
import {
  errorName,
  type FetchLike,
  health,
  isRouterError,
  type ModelEntry,
  models,
  scrub,
} from "../router/client";
import {
  type ModelFamily,
  parseTierId,
  pickDefaultModel,
  resolveTiers,
  TIER_FAMILIES,
} from "../tiers";
import { parseLoginArgs, USAGE } from "./login-args";
import {
  InputTooLongError,
  readFirstLine,
  readSecret,
  StdinClosedError,
  type StdinLike,
  type TtyStdin,
} from "./login-input";

/**
 * Every key redacts to exactly the prefix plus an ellipsis — no length hint.
 * scrub() strips anything after the prefix anyway, so a hint could never
 * survive the output path; this way the two can never disagree.
 */
export const REDACTED_KEY = `${ROUTER_KEY_PREFIX}…`;

export interface LoginDeps {
  readonly env: Env;
  readonly fetch: FetchLike;
  readonly stdinIsTTY: boolean;
  /**
   * Prompt with echo off; resolves undefined when the user hits Ctrl-C, and
   * rejects with StdinClosedError/InputTooLongError when stdin closes or
   * overflows.
   */
  readonly readSecret: (prompt: string) => Promise<string | undefined>;
  /** Non-TTY path: the first line of stdin. */
  readonly readStdinLine: () => Promise<string>;
  readonly stdout: (text: string) => void;
  /** Defaults to the real store writer; injected in unit tests. */
  readonly writeConfig?: typeof writeConfig;
}

export type LoginResult =
  | { readonly ok: true; readonly configPath: string; readonly config: Config }
  | { readonly ok: false; readonly exitCode: number; readonly message?: string };

/** Every failure message passes through scrub: no key can survive the output path. */
function failure(exitCode: number, message?: string): LoginResult {
  return { ok: false, exitCode, message: message === undefined ? undefined : scrub(message) };
}

function verboseFetchRefusal(): LoginResult {
  return failure(
    64,
    "claudes login: refusing: BUN_CONFIG_VERBOSE_FETCH is set, so the router key would be printed",
  );
}

/** Orchestrates `claudes login`. Never touches the process directly: all I/O is injected. */
export async function login(argv: readonly string[], deps: LoginDeps): Promise<LoginResult> {
  const parsed = parseLoginArgs(argv, true);
  if (!parsed.ok) {
    return { ok: false, exitCode: parsed.exitCode, message: parsed.message };
  }

  const verboseFetch = isTruthyToggle(deps.env.BUN_CONFIG_VERBOSE_FETCH);
  if (parsed.args.url !== undefined && verboseFetch) return verboseFetchRefusal();

  // Resolve where the config will land before reading the key or touching the
  // network: a broken environment must fail fast, not after the user typed a
  // secret into a prompt that was about to be wasted.
  let dir: string;
  try {
    dir = configDir(deps.env);
  } catch {
    if (parsed.args.url === undefined) return failure(64, USAGE);
    return failure(
      78,
      "claudes login: cannot find the config directory — set $HOME or $XDG_CONFIG_HOME to an absolute path",
    );
  }
  let profile: string;
  try {
    profile = selectProfile(dir, deps.env, parsed.args.profile);
  } catch (error) {
    return failure(78, errorMessage(error));
  }
  const path = profileFile(dir, profile);
  let prior: Config | undefined;
  try {
    prior = readConfig(path);
  } catch {
    // An explicit URL can repair an unreadable or invalid profile.
  }
  const savedUrl = parsed.args.url ?? prior?.baseUrl;
  if (savedUrl === undefined) return failure(64, USAGE);
  if (verboseFetch) return verboseFetchRefusal();
  const url = resolveBaseUrl(savedUrl);
  if (typeof url !== "string") {
    return failure(64, `claudes login: invalid --url (${url.reason})`);
  }

  let raw: string | undefined;
  try {
    raw = deps.stdinIsTTY ? await deps.readSecret("Router key: ") : await deps.readStdinLine();
  } catch (err) {
    if (err instanceof StdinClosedError) {
      return failure(1, "claudes login: stdin closed");
    }
    if (err instanceof InputTooLongError) {
      return failure(64, "claudes login: input too long for a router key");
    }
    return failure(1, `claudes login: could not read the key from stdin: ${errorMessage(err)}`);
  }
  if (raw === undefined) {
    // Ctrl-C at the prompt.
    return failure(130);
  }
  const key = raw.trim();
  if (key === "") {
    return failure(
      64,
      "claudes login: no router key provided — paste it at the prompt or pipe it on stdin",
    );
  }
  // Validated against the exact router shape before any network call: Node's
  // fetch rejects malformed header values by quoting them in the error. The
  // worded message survives scrub() with the prefix rendered as the ellipsis
  // form: the source carries the bare prefix and scrub() adds the "…".
  if (!ROUTER_KEY_PATTERN.test(key)) {
    return failure(
      64,
      `claudes login: that is not a valid router key (expected the ${ROUTER_KEY_PREFIX} prefix followed by 32 characters)`,
    );
  }

  let routerVersion: string;
  try {
    routerVersion = await health(url, deps.fetch);
  } catch (err) {
    return failure(1, `claudes login: health check failed: ${describeRouterError(err, url)}`);
  }

  let served: ModelEntry[];
  try {
    served = await models(url, key, deps.fetch);
  } catch (err) {
    if (isRouterError(err) && (err.status === 401 || err.status === 403)) {
      return failure(1, `claudes login: router rejected the key (HTTP ${err.status})`);
    }
    return failure(1, `claudes login: could not list models: ${describeRouterError(err, url)}`);
  }

  if (served.length === 0) return failure(1, "claudes login: the router listed no usable models");
  const modelIds = served.map(({ id }) => id);

  const pins = { ...prior?.pins };
  for (const [name, value] of Object.entries(parsed.args.overrides)) {
    const tier = name as ModelFamily;
    if (value === "auto") delete pins[tier];
    else pins[tier] = value;
  }
  const fallback = pickDefaultModel(served);
  const tiers = resolveTiers(modelIds, pins, fallback);
  const config: Config = {
    ...prior,
    version: 1,
    baseUrl: url,
    key,
    tiers,
    pins,
  };

  try {
    (deps.writeConfig ?? writeConfig)(path, config);
  } catch (err) {
    return failure(1, `claudes login: could not save the config to ${path}: ${errorMessage(err)}`);
  }

  const report = (text: string): void => {
    const carriesKey =
      keyFragmentOffset(text, key) !== undefined ||
      (prior !== undefined && keyFragmentOffset(text, prior.key) !== undefined);
    deps.stdout(carriesKey ? "(details withheld)" : scrub(text));
  };
  report(`logged in to ${url} (router version ${routerVersion})`);
  deps.stdout(`key ${REDACTED_KEY}`);
  report(`opus   ${tiers.opus}`);
  report(`sonnet ${tiers.sonnet}`);
  report(`haiku  ${tiers.haiku}`);
  if (tiers.fable !== undefined) report(`fable  ${tiers.fable}`);
  if (prior !== undefined && prior.pins === undefined) {
    for (const tier of TIER_FAMILIES) {
      if (tiers[tier] !== prior.tiers[tier]) {
        report(
          `${tier} changed from ${prior.tiers[tier]} to ${tiers[tier]}; keep the previous tier with --${tier} <model-id>`,
        );
      }
    }
  }
  for (const family of TIER_FAMILIES) {
    if (pins[family] === undefined && !modelIds.some((id) => parseTierId(id)?.family === family)) {
      report(
        `the router lists no ${family} tier; using ${tiers[family]} — pin another with --${family} <model-id>`,
      );
    }
  }
  for (const [family, pin] of Object.entries(pins)) {
    if (pin !== undefined && !modelIds.includes(pin)) {
      report(`the --${family} pin is not in the router's model list`);
    }
  }
  report(`config saved to ${path}`);
  return { ok: true, configPath: path, config };
}

/** The schema check plus the origin it implies; the stored URL is always the origin. */
function resolveBaseUrl(value: string): string | { reason: string } {
  const check = baseUrlSchema.safeParse(value);
  if (!check.success) {
    const reason = formatZodIssues(check.error);
    // When the input at least parses, its origin is the URL the user meant —
    // and an origin is scheme+host+port only. The argv scan already refused a
    // key anywhere on the command line; this re-check keeps the hint from ever
    // becoming an echo if that changes. The hint is offered only when the
    // origin is itself a valid baseUrl: for an already-bare-origin-but-http
    // URL it would echo the input back, and for opaque origins (file:, data:,
    // javascript:) the URL parser yields the literal string "null".
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return { reason };
    }
    if (parsed.origin.includes(ROUTER_KEY_PREFIX)) {
      return { reason };
    }
    if (!baseUrlSchema.safeParse(parsed.origin).success) {
      return { reason };
    }
    return { reason: `${reason} — did you mean ${parsed.origin}?` };
  }
  return new URL(value).origin;
}

function describeRouterError(err: unknown, url: string): string {
  return isRouterError(err) ? err.message : `could not reach ${url} (${errorName(err)})`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Injectables for `runLogin`; every one defaults to the real process. */
export interface RunLoginOptions {
  /** Normal-output writer; defaults to console.log. */
  readonly out?: (text: string) => void;
  /** Error writer; defaults to process.stderr.write. */
  readonly err?: (text: string) => void;
  /** Defaults to process.env. */
  readonly env?: Env;
  /** Defaults to the global fetch. */
  readonly fetch?: FetchLike;
  /** Defaults to process.stdin. */
  readonly stdin?: StdinLike;
}

/** Real-process wiring for `claudes login`; returns the process exit code. */
export async function runLogin(
  argv: readonly string[],
  options: RunLoginOptions = {},
): Promise<number> {
  const out = options.out ?? ((text: string) => console.log(text));
  const err = options.err ?? ((text: string) => process.stderr.write(text));
  const stdin = options.stdin ?? process.stdin;
  const deps: LoginDeps = {
    env: options.env ?? process.env,
    fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    stdinIsTTY: stdin.isTTY === true,
    // Only reached when stdin really is a TTY, where it carries setRawMode.
    readSecret: (prompt) => readSecret(stdin as TtyStdin, err, prompt),
    readStdinLine: () => readFirstLine(stdin),
    stdout: (text) => out(scrub(text)),
  };
  const result = await login(argv, deps);
  if (result.ok) {
    return 0;
  }
  if (result.message !== undefined) {
    // The prompt above may be newline-free, but the final write is a whole
    // line: without this the shell prompt would land on the error's tail.
    const text = scrub(result.message);
    err(text.endsWith("\n") ? text : `${text}\n`);
  }
  return result.exitCode;
}

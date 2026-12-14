import type { Env } from "../config/paths";
import { keyFragmentOffset } from "../config/schema";
import { PROVIDER_SWITCHES } from "./provider-switches";

/**
 * Env names the child must never inherit: anything that could make Claude Code
 * authenticate somewhere other than the router — leftover personal Anthropic
 * keys, a claude.ai OAuth token, a provider switch, or the Bedrock bearer
 * credential. The list adapts the router's own strip list semantics (multi-ai-router
 * `apps/api/src/providers/claude-sdk/env.ts`) to the launcher's setting: it is
 * copied, not imported, and deliberately narrower. Generic AWS_*, GOOGLE_* and
 * AZURE_* names are inert without a provider switch, and stripping them would
 * break the developer's own aws, gcloud and terraform, so they survive; the
 * whole CLAUDE_CODE_USE_ prefix is not stripped either, because it also holds
 * benign toggles such as CLAUDE_CODE_USE_POWERSHELL_TOOL — only the switch
 * names on the explicit list go.
 */
const STRIPPED_ENV_PREFIXES = ["ANTHROPIC_", "CLAUDE_CODE_OAUTH_"] as const;

const STRIPPED_ENV_NAMES: readonly string[] = [
  // The one Bedrock-only credential outside the namespaces above.
  "AWS_BEARER_TOKEN_BEDROCK",
  ...PROVIDER_SWITCHES,
];

export function isStripped(name: string): boolean {
  return (
    STRIPPED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    STRIPPED_ENV_NAMES.includes(name)
  );
}

/**
 * The env for the `claude` child: the developer's environment (PATH, SSH
 * agent, EDITOR, git variables, their own cloud tooling credentials) minus
 * everything stripped above. Helper-only credential mode: this function never
 * adds a token — the key travels only through `apiKeyHelper` reading `claudes
 * key`, never through the session env.
 *
 * With the loaded profile's key, the strip is by CONTENT too: a variable whose
 * name or value carries the key, or an eight-character window of its body,
 * is dropped — a key exported under a private name (`ROUTER_KEY=…`) must not
 * reach Claude Code and every subprocess it starts. Without a key nothing is
 * loaded, so the strip stays by name.
 */
export const WINDOW_MARKER = "CLAUDES_GENERATED_WINDOWS";
export const WINDOW_VARS = [
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
] as const;

/**
 * The router's window per model id, as JSON, for `claudes statusline`: Claude
 * Code's status-line payload carries its own assumed window for a model it
 * does not recognise, not the router's.
 */
export const MODEL_WINDOWS_VAR = "CLAUDES_MODEL_WINDOWS";

export function inheritedWindow(
  parentEnv: Env,
  name: (typeof WINDOW_VARS)[number],
): string | undefined {
  return parentEnv[WINDOW_MARKER]?.split(",").includes(name) ? undefined : parentEnv[name];
}

export function buildChildEnv(parentEnv: Env, key?: string): Env {
  const child: Env = {};
  for (const [name, value] of Object.entries(parentEnv)) {
    if (
      value === undefined ||
      (key !== undefined &&
        (keyFragmentOffset(name, key) !== undefined ||
          keyFragmentOffset(value, key) !== undefined)) ||
      isStripped(name) ||
      name === WINDOW_MARKER ||
      WINDOW_VARS.some(
        (window) => window === name && inheritedWindow(parentEnv, window) === undefined,
      )
    ) {
      continue;
    }
    child[name] = value;
  }
  return child;
}

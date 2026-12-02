/**
 * Features the router cannot serve yet, turned off only in claudes sessions —
 * and only on routers older than the release that serves them (`servedFrom`,
 * compared with the version the pre-launch health check reports). Each row
 * names the router issue that will remove it — or records that the router has
 * no open tracker for it — so the table can be emptied as the router catches up.
 */
export type RemovedBy =
  | { readonly kind: "deny"; readonly rule: string }
  | { readonly kind: "env"; readonly name: string; readonly value: string };

export interface UnsupportedFeature {
  /** The Claude Code feature that is turned off. */
  readonly feature: string;
  /** Why — internal documentation only, never quoted into the generated settings. */
  readonly reason: string;
  /** How a claudes session turns the feature off. */
  readonly removedBy: RemovedBy;
  /**
   * The router issue whose fix removes this row, in `owner/repo#number` form.
   *
   * `null` when the router has no open tracker for the gap: the epic that
   * recorded it (multi-ai-router#210) closed on 2026-11-11 and nothing else is
   * open for it. A closed issue is not a tracker, and the README's known-gaps
   * table cites version-pinned source inspection instead — so the source says
   * the same thing here.
   */
  readonly issue: string | null;
  /**
   * The router release that serves the feature: a session on that router or
   * newer keeps it on. Below it, or when the router's version is unknown, the
   * feature stays off.
   */
  readonly servedFrom: string;
}

export const UNSUPPORTED_FEATURES: readonly UnsupportedFeature[] = [
  {
    feature: "WebSearch",
    reason:
      "the router's SDK path rejects non-custom server tools, and claudes turns the tool off in either transport: this is launcher policy, not a router gap",
    removedBy: { kind: "deny", rule: "WebSearch" },
    issue: null,
    // multi-ai-router#633: the SDK refusal fails over to an account that relays server tools.
    servedFrom: "2.84.0",
  },
  {
    feature: "advisor",
    reason:
      "the advisor is a server tool the router's SDK path rejects, and claudes turns it off in either transport: this is launcher policy, not a router gap",
    removedBy: { kind: "env", name: "CLAUDE_CODE_DISABLE_ADVISOR_TOOL", value: "1" },
    issue: null,
    servedFrom: "2.84.0",
  },
];

/** A strict SemVer `major.minor.patch[-pre][+build]`; undefined for anything else. */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * True when the router at `routerVersion` serves a feature that ships in the
 * release `servedFrom`. SemVer precedence: a pre-release of that release
 * (`2.84.0-rc.1`) is below it, a build suffix is ignored, and a version that
 * is not strict SemVer — or unknown — serves nothing.
 */
function serves(routerVersion: string | undefined, servedFrom: string): boolean {
  const have = routerVersion === undefined ? null : SEMVER.exec(routerVersion);
  const need = SEMVER.exec(servedFrom);
  if (have === null || need === null) return false;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(have[i]) - Number(need[i]);
    if (diff !== 0) return diff > 0;
  }
  // Same release triple: only the release itself, never its pre-release, serves it.
  return have[4] === undefined;
}

/** The rows still turned off for a router at `routerVersion` (unknown: all of them). */
function activeFeatures(routerVersion?: string): UnsupportedFeature[] {
  return UNSUPPORTED_FEATURES.filter((f) => !serves(routerVersion, f.servedFrom));
}

/** The `permissions.deny` entries for a router at `routerVersion`. */
export function denyRules(routerVersion?: string): string[] {
  return activeFeatures(routerVersion).flatMap((f) =>
    f.removedBy.kind === "deny" ? [f.removedBy.rule] : [],
  );
}

/** The env overrides for a router at `routerVersion`. */
export function disabledEnv(routerVersion?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const feature of activeFeatures(routerVersion)) {
    if (feature.removedBy.kind === "env") {
      env[feature.removedBy.name] = feature.removedBy.value;
    }
  }
  return env;
}

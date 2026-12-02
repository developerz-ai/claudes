/**
 * Claude Code only applies its full capabilities to model ids it recognises
 * (see developerz-ai/multi-ai-router#211), so a tier resolved from the
 * router's Claude models is always a real
 * `claude-<family>-<major>[-<minor>][-<date>]` id — never a router alias such
 * as "claude-opus", never a `[1m]`-suffixed variant, and never a decorated id
 * like "claude-opus-5-fast". A router that serves other providers' models can
 * fill a tier with one of those instead: a pin, or the served fallback when no
 * Claude family is listed at all.
 */
export type TierName = "opus" | "sonnet" | "haiku";

export type ModelFamily = TierName | "fable";

export const TIER_FAMILIES: readonly TierName[] = ["opus", "sonnet", "haiku"];

/** Used only when the router serves nothing a tier could name. */
export const DEFAULT_TIERS: Readonly<Record<TierName, string>> = Object.freeze({
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  // The router's catalogue serves haiku 4.5, not 5.5.
  haiku: "claude-haiku-4-5",
});

/**
 * `claude-<family>-<major>-<minor>-<date>` with 1-2 digit version segments and
 * an optional minor (missing means 0); the trailing 8-digit segment is a date,
 * used only to break ties. Everything else — `-fast`, `[1m]`, aliases — fails
 * the anchored match and is ignored.
 */
const TIER_ID_PATTERN =
  /^claude-(?<family>opus|sonnet|haiku|fable)-(?<major>\d{1,2})(?:-(?<minor>\d{1,2}))?(?:-(?<date>\d{8}))?$/;

interface ParsedTierId {
  family: ModelFamily;
  major: number;
  minor: number;
  date: number;
  id: string;
}

/** Parses a tier id, or returns undefined for aliases, `[1m]` variants, and foreign ids. */
export function parseTierId(id: string): ParsedTierId | undefined {
  const groups = TIER_ID_PATTERN.exec(id)?.groups;
  if (groups === undefined) {
    return undefined;
  }
  return {
    // The pattern only admits the three family names.
    family: groups.family as ModelFamily,
    major: Number(groups.major),
    // `claude-opus-5` and `claude-opus-5-0` are the same version.
    minor: groups.minor === undefined ? 0 : Number(groups.minor),
    date: groups.date === undefined ? 0 : Number(groups.date),
    id,
  };
}

function isNewer(candidate: ParsedTierId, incumbent: ParsedTierId): boolean {
  if (candidate.major !== incumbent.major) {
    return candidate.major > incumbent.major;
  }
  if (candidate.minor !== incumbent.minor) {
    return candidate.minor > incumbent.minor;
  }
  return candidate.date > incumbent.date;
}

/** A served model, as far as choosing a default needs to know it. */
export interface ServedModel {
  readonly id: string;
  readonly contextTokens?: number;
}

/**
 * The served model a tier falls back to when the router lists no Claude
 * family at all: the largest context window, then the newest version by a
 * numeric-aware id order (`gpt-6.10` after `gpt-6.2`). A model of unknown size
 * ranks below every known size. Pins override it; it only has to be a
 * sensible, served, deterministic choice.
 */
export function pickDefaultModel(models: readonly ServedModel[]): string | undefined {
  let best: ServedModel | undefined;
  for (const model of models) {
    if (best === undefined || compareDefault(model, best) < 0) best = model;
  }
  return best?.id;
}

function compareDefault(a: ServedModel, b: ServedModel): number {
  return (
    (b.contextTokens ?? -1) - (a.contextTokens ?? -1) ||
    b.id.localeCompare(a.id, "en", { numeric: true })
  );
}

/**
 * Picks the newest advertised id per family, with `--opus/--sonnet/--haiku/--fable`
 * overrides winning unconditionally. A family the router does not serve takes
 * another served Claude family (opus, sonnet, haiku, then fable), then
 * `fallback` — the served default for a router with no Claude models — and
 * DEFAULT_TIERS only when nothing is served at all.
 */
export function resolveTiers(
  modelIds: readonly string[],
  overrides: Partial<Record<ModelFamily, string>> = {},
  fallback?: string,
): Record<TierName, string> & { fable?: string } {
  const newest = new Map<ModelFamily, ParsedTierId>();
  for (const id of modelIds) {
    const parsed = parseTierId(id);
    if (parsed === undefined) {
      continue;
    }
    const incumbent = newest.get(parsed.family);
    if (incumbent === undefined || isNewer(parsed, incumbent)) {
      newest.set(parsed.family, parsed);
    }
  }
  const served =
    [...TIER_FAMILIES, "fable" as const].map((family) => newest.get(family)?.id).find(Boolean) ??
    fallback;
  const tiers = {} as Record<TierName, string>;
  for (const family of TIER_FAMILIES) {
    const override = overrides[family];
    tiers[family] =
      override !== undefined && override !== ""
        ? override
        : (newest.get(family)?.id ?? served ?? DEFAULT_TIERS[family]);
  }
  const fable = overrides.fable ?? newest.get("fable")?.id;
  return fable === undefined ? tiers : { ...tiers, fable };
}

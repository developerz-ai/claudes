import { expect, test } from "bun:test";
import { resolveCatalog } from "./catalog";
import { sampleConfig } from "./run-harness";

test("catalog pins served entries, drops covered aliases and replaces removed tiers", () => {
  const result = resolveCatalog(
    sampleConfig({
      pins: { sonnet: "claude-sonnet-4-5", opus: "claude-opus-5-5" },
    }),
    [
      { id: "claude-sonnet-4-6" },
      {
        id: "claude-sonnet-4-5",
        displayName: "Pinned",
        contextTokens: 128000,
        maxOutputTokens: 16000,
      },
      { id: "claude-sonnet", resolvedModel: "claude-sonnet-4-5" },
      { id: "claude-fable-5-2" },
      { id: "provider/custom" },
    ],
  );
  expect(result.tiers).toEqual({
    opus: "claude-sonnet-4-5",
    sonnet: "claude-sonnet-4-5",
    haiku: "claude-sonnet-4-5",
    fable: "claude-fable-5-2",
  });
  expect(result.picker).toEqual([
    { model: "claude-sonnet-4-5", label: "Pinned", description: "128K context · 16K output" },
    { model: "claude-fable-5-2", label: "claude-fable-5-2" },
    { model: "claude-sonnet-4-6", label: "claude-sonnet-4-6" },
    { model: "provider/custom", label: "provider/custom" },
  ]);
  expect(result.notes).toContain(
    "the opus pin is not served; choosing a model from the live catalog",
  );
});

test("a previous config treats its served snapshot as pins until re-login", () => {
  const config = sampleConfig({ pins: undefined });
  const rows = Object.values(config.tiers).map((id) => ({ id }));
  rows.push({ id: "claude-opus-6-0" });
  expect(resolveCatalog(config, rows).tiers.opus).toBe(config.tiers.opus);
  expect(resolveCatalog({ ...config, pins: {} }, rows).tiers.opus).toBe("claude-opus-6-0");
});

test("the catalog can route non-Claude models and falls back on listing failure", () => {
  const config = sampleConfig({ pins: {} });
  const live = resolveCatalog(config, [{ id: "provider/z" }, { id: "provider/a" }]);
  // Equal (unknown) sizes: the newest id by numeric-aware order, no longer the
  // alphabetically first one.
  expect(live.tiers).toEqual({ opus: "provider/z", sonnet: "provider/z", haiku: "provider/z" });
  const offline = resolveCatalog(config);
  expect(offline.picker).toEqual([]);
  expect(offline.tiers).toEqual(config.tiers);
  expect(offline.notes).toContain("the model list is not live; using the stored tier snapshot");
});

test("a served family alias remains a tier candidate even when hidden from the picker", () => {
  const config = sampleConfig({ pins: {} });
  const catalog = resolveCatalog(config, [
    { id: "claude-opus-5-5" },
    { id: "claude-sonnet-4-6", resolvedModel: "provider/model" },
    { id: "provider/model" },
  ]);
  expect(catalog.tiers.sonnet).toBe("claude-sonnet-4-6");
  expect(catalog.picker.map(({ model }) => model)).toEqual(["claude-opus-5-5", "provider/model"]);
});

test("a catalog with no Claude models fills the tiers with the served default", () => {
  const catalog = resolveCatalog(sampleConfig({ pins: {} }), [
    { id: "codex-auto-review", contextTokens: 272_000 },
    { id: "glm-5.3" },
    { id: "gpt-6.1-sol", contextTokens: 500_000 },
    { id: "gpt-6.2-sol", contextTokens: 500_000 },
  ]);
  expect(catalog.tiers).toEqual({
    opus: "gpt-6.2-sol",
    sonnet: "gpt-6.2-sol",
    haiku: "gpt-6.2-sol",
  });
});

test("a pinned foreign model fills its own tier only; the rest follow the served default", () => {
  // Before: a pin became the fallback, so pinning haiku to a small model
  // pulled opus and sonnet down with it (seen live on the Tesote router).
  const catalog = resolveCatalog(
    sampleConfig({ pins: { haiku: "glm-5.3", fable: "gpt-6.1-sol" } }),
    [
      { id: "gpt-6.2-sol", contextTokens: 500_000 },
      { id: "gpt-6.1-sol", contextTokens: 500_000 },
      { id: "glm-5.3" },
    ],
  );
  expect(catalog.tiers).toEqual({
    opus: "gpt-6.2-sol",
    sonnet: "gpt-6.2-sol",
    haiku: "glm-5.3",
    fable: "gpt-6.1-sol",
  });
  expect(catalog.picker.slice(0, 2).map((row) => row.model)).toEqual(["glm-5.3", "gpt-6.1-sol"]);
});

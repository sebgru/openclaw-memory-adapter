import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../index.js";
import { NATIVE_PARTIAL_WARNING, NATIVE_UNAVAILABLE_NOTICE, createNativeSearch, nativeLowConfidence, nativeRoutingSettings } from "../src/native.js";
import { buildReceipt, formatReceiptNotice } from "../src/receipt.js";
import { ROUTED_LOW_CONFIDENCE_NOTICE, ROUTED_NO_MATCH_NOTICE, routedPromptBaseline, routedToolSearch } from "../src/routing.js";

const session = { agentId: "main", trigger: "user", sessionKey: "agent:main:main", sessionId: "s-1" };
const full = { main: "searched", archive: "searched", documents: "searched" };
const QUERY = "warranty certificate for the grand piano";
const ABSENCE = /This is a verified absence/;

const nativeHit = (path, score) => ({
  reference: { providerId: "memory-core", id: path, fragment: "L1-L5" },
  excerpt: `native note ${path}`,
  score,
  source: "memory",
  citations: [{ startLine: 1, endLine: 5 }],
});
const serviceItem = (id, path, extra = {}) => ({ id, text: `service ${id}`, source: "memory", path, line: 1, score: 2, ...extra });
const ok = (payload) => ({ ok: true, json: async () => payload });

function harness(config = {}) {
  let beforePrompt;
  let tool;
  plugin.register({
    pluginConfig: { endpoint: "http://memory.test", ...config },
    logger: { warn: () => {}, debug: () => {} },
    on: (name, handler) => { if (name === "before_prompt_build") beforePrompt = handler; },
    registerTool: (factory, meta) => { if (meta?.name === "unified_memory_search") tool = factory(session); },
  });
  return { beforePrompt, tool };
}

const scoreMode = (extra = {}) => ({ nativeRouting: { enabled: true, lowConfidenceMode: "score", ...extra } });

async function withBackends({ native, nativeCoverage = "complete", service }, run) {
  const previousFetch = globalThis.fetch;
  const previousHost = globalThis.__nativeMemoryHost;
  globalThis.fetch = async () => service();
  globalThis.__nativeMemoryHost = {
    getActiveMemoryProvider: async () => {
      if (native === "unavailable") return { provider: null, error: "memory plugin unavailable" };
      return {
        provider: {
          capabilities: { sources: ["memory"] },
          search: async () => {
            if (native === "error") throw new Error("index broken");
            return { hits: native, coverage: nativeCoverage };
          },
          close: async () => {},
        },
      };
    },
  };
  try { return await run(); } finally {
    globalThis.fetch = previousFetch;
    globalThis.__nativeMemoryHost = previousHost;
  }
}

/** Runs the same turn through the tool, the legacy hook and the receipt hook. */
async function allSurfaces({ native, nativeCoverage, service }, config = scoreMode({ promptServiceScope: "all" })) {
  return withBackends({ native, nativeCoverage, service }, async () => {
    const out = {};
    out.tool = await harness(config).tool.execute("call", { query: QUERY });
    out.legacy = await harness(config).beforePrompt({ prompt: QUERY }, session);
    out.receipt = await harness({ ...config, turnReceipts: true }).beforePrompt({ prompt: QUERY }, session);
    return out;
  });
}

const textOf = (surface) => surface?.prependContext ?? "";

test("native layer: frozen 0.44 score rule, empty counts as 0, lexical mode and off stay unchanged", async () => {
  assert.equal(nativeRoutingSettings({ enabled: true, lowConfidenceMode: "score" }).lowConfidenceScore, 0.44);
  assert.equal(nativeLowConfidence([{ score: 0.43 }], QUERY, { mode: "score" }), true);
  assert.equal(nativeLowConfidence([{ score: 0.45 }], QUERY, { mode: "score" }), false);
  assert.equal(nativeLowConfidence([], QUERY, { mode: "score" }), true);
  assert.equal(nativeLowConfidence([], QUERY, { mode: "score", score: 0 }), false);
  assert.equal(nativeLowConfidence([], QUERY, { mode: "lexical" }), false, "lexical mode needs excerpts to judge");
  assert.equal(nativeLowConfidence([], QUERY), false, "off by default");

  const host = (hits, coverage) => ({
    getActiveMemoryProvider: async () => ({ provider: { capabilities: { sources: ["memory"] }, search: async () => ({ hits, coverage }) } }),
  });
  const ctx = { agentId: "main", sessionKey: "agent:main:main" };
  const empty = await createNativeSearch({}, { loadHost: async () => host([], "complete") })(QUERY, { ctx, lowConfidenceMode: "score" });
  assert.deepEqual(empty, { results: [], warnings: [], lowConfidence: true });
  const partial = await createNativeSearch({}, { loadHost: async () => host([], "partial") })(QUERY, { ctx, lowConfidenceMode: "score" });
  assert.deepEqual(partial.warnings, [NATIVE_PARTIAL_WARNING]);
  const off = await createNativeSearch({}, { loadHost: async () => host([], "complete") })(QUERY, { ctx });
  assert.equal(off.lowConfidence, false);
});

test("low score: results below 0.44 are flagged with the weak-hint notice on every surface", async () => {
  const surfaces = await allSurfaces({
    native: [nativeHit("memory/unrelated.md", 0.4399)],
    service: () => ok({ results: [], coverage: full }),
  });
  assert.equal(surfaces.tool.details.lowConfidence, true);
  assert.equal(surfaces.tool.details.receipt.status, "found");
  assert.ok(surfaces.tool.content[0].text.includes(ROUTED_LOW_CONFIDENCE_NOTICE));
  assert.ok(textOf(surfaces.legacy).includes(ROUTED_LOW_CONFIDENCE_NOTICE));
  assert.ok(textOf(surfaces.receipt).includes(ROUTED_LOW_CONFIDENCE_NOTICE));
  assert.ok(!textOf(surfaces.receipt).includes(ROUTED_NO_MATCH_NOTICE));

  const strong = await allSurfaces({ native: [nativeHit("memory/piano.md", 0.44)], service: () => ok({ results: [], coverage: full }) });
  assert.equal(strong.tool.details.lowConfidence, false, "0.44 itself is not flagged");
  assert.ok(!textOf(strong.receipt).includes(ROUTED_LOW_CONFIDENCE_NOTICE));
});

test("empty native results disclose nothing good found, never a verified absence", async () => {
  const surfaces = await allSurfaces({ native: [], service: () => ok({ results: [], coverage: full }) });
  const toolText = surfaces.tool.content[0].text;
  assert.match(toolText, /No memory results\./);
  assert.ok(toolText.includes(ROUTED_NO_MATCH_NOTICE));
  assert.equal(surfaces.tool.details.lowConfidence, true);
  assert.equal(surfaces.tool.details.receipt.status, "no_match");
  assert.deepEqual(surfaces.tool.details.receipt.sources.absent, ["main", "archive", "documents"]);
  assert.ok(textOf(surfaces.legacy).includes(ROUTED_NO_MATCH_NOTICE));
  const receiptText = textOf(surfaces.receipt);
  assert.ok(receiptText.includes(ROUTED_NO_MATCH_NOTICE));
  assert.doesNotMatch(receiptText, ABSENCE);
  assert.doesNotMatch(receiptText, /weak hints/, "no result list to call weak");
  assert.doesNotMatch(toolText, ABSENCE);

  // Default mode off: unchanged verified-absence receipt and silent legacy hook.
  const off = await allSurfaces({ native: [], service: () => ok({ results: [], coverage: full }) }, { nativeRouting: { enabled: true, promptServiceScope: "all" } });
  assert.equal(off.tool.details.receipt.status, "absent");
  assert.equal(off.tool.details.lowConfidence, false);
  assert.match(textOf(off.receipt), ABSENCE);
  assert.equal(off.legacy, undefined);
  assert.ok(!off.tool.content[0].text.includes(ROUTED_NO_MATCH_NOTICE));

  // Lexical mode cannot judge an empty list and stays quiet.
  const lexical = await allSurfaces({ native: [], service: () => ok({ results: [], coverage: full }) }, { nativeRouting: { enabled: true, lowConfidenceMode: "lexical", promptServiceScope: "all" } });
  assert.equal(lexical.tool.details.receipt.status, "absent");
});

test("unavailable native or service lanes are never relabelled as no-match", async () => {
  for (const native of ["unavailable", "error"]) {
    const surfaces = await allSurfaces({ native, service: () => ok({ results: [], coverage: full }) });
    const status = surfaces.tool.details.receipt.status;
    assert.notEqual(status, "no_match");
    assert.notEqual(status, "absent");
    assert.equal(surfaces.tool.details.lowConfidence, false);
    assert.ok(surfaces.tool.content[0].text.includes(NATIVE_UNAVAILABLE_NOTICE));
    assert.ok(!surfaces.tool.content[0].text.includes(ROUTED_NO_MATCH_NOTICE));
    assert.ok(textOf(surfaces.legacy).includes(NATIVE_UNAVAILABLE_NOTICE));
    assert.ok(!textOf(surfaces.legacy).includes(ROUTED_NO_MATCH_NOTICE));
    assert.ok(textOf(surfaces.receipt).includes(NATIVE_UNAVAILABLE_NOTICE));
    assert.ok(!textOf(surfaces.receipt).includes(ROUTED_NO_MATCH_NOTICE));
    assert.doesNotMatch(textOf(surfaces.receipt), ABSENCE);
  }
  // Native empty but the service lane failed: coverage is unverified.
  const failedService = await allSurfaces({ native: [], service: () => ({ ok: false, status: 503 }) });
  assert.equal(failedService.tool.details.receipt.status, "unverified");
  assert.equal(failedService.tool.details.lowConfidence, false);
  assert.ok(!failedService.tool.content[0].text.includes(ROUTED_NO_MATCH_NOTICE));
  assert.ok(!textOf(failedService.receipt).includes(ROUTED_NO_MATCH_NOTICE));
  assert.doesNotMatch(textOf(failedService.receipt), ABSENCE);
});

test("partial coverage notices win over the no-match disclosure", async () => {
  const cases = {
    "native index partial": { native: [], nativeCoverage: "partial", service: () => ok({ results: [], coverage: full }), status: "unverified" },
    "service source unavailable": { native: [], service: () => ok({ results: [], coverage: { ...full, archive: "unavailable" } }), status: "unavailable" },
    "service warnings without coverage": { native: [], service: () => ok({ results: [], warnings: ["slow shard"] }), status: "unverified" },
  };
  for (const [label, { status, ...backends }] of Object.entries(cases)) {
    const surfaces = await allSurfaces(backends);
    assert.equal(surfaces.tool.details.lowConfidence, false, label);
    assert.equal(surfaces.tool.details.receipt.status, status, label);
    assert.ok(!surfaces.tool.content[0].text.includes(ROUTED_NO_MATCH_NOTICE), label);
    assert.ok(!textOf(surfaces.legacy).includes(ROUTED_NO_MATCH_NOTICE), label);
    assert.ok(!textOf(surfaces.receipt).includes(ROUTED_NO_MATCH_NOTICE), label);
    assert.doesNotMatch(textOf(surfaces.receipt), ABSENCE, label);
  }
  // A service without a coverage map is judged by the receipt: clean means searched, unless coverage is required.
  const noCoverage = await allSurfaces({ native: [], service: () => ok({ results: [] }) });
  assert.equal(noCoverage.tool.details.receipt.status, "no_match");
  const strict = await allSurfaces({ native: [], service: () => ok({ results: [] }) }, { ...scoreMode({ promptServiceScope: "all" }), requireServiceCoverage: true });
  assert.equal(strict.tool.details.receipt.status, "unverified");
  assert.doesNotMatch(textOf(strict.receipt), ABSENCE);
  assert.ok(!textOf(strict.receipt).includes(ROUTED_NO_MATCH_NOTICE));
  assert.ok(!textOf(strict.legacy).includes(ROUTED_NO_MATCH_NOTICE), "legacy hook applies the same coverage precedence");
  assert.equal(strict.tool.details.lowConfidence, false);
  assert.equal(strict.receipt.prependContext.includes(ROUTED_NO_MATCH_NOTICE), false);
  const unavailable = await allSurfaces({ native: [], service: () => ok({ results: [], coverage: { ...full, archive: "unavailable" } }) });
  assert.match(textOf(unavailable.receipt), /Memory retrieval unavailable/);
  const partial = await allSurfaces({ native: [], nativeCoverage: "partial", service: () => ok({ results: [], coverage: full }) });
  assert.match(textOf(partial.receipt), /coverage for this turn is unverified/);
});

test("a strong service hit lifts the low-confidence flag", async () => {
  const strongHit = serviceItem("d1", "documents/piano.md");
  const lifted = await allSurfaces({
    native: [nativeHit("memory/unrelated.md", 0.2)],
    service: () => ok({ results: [strongHit], coverage: full }),
  });
  assert.equal(lifted.tool.details.lowConfidence, false);
  assert.ok(!textOf(lifted.receipt).includes(ROUTED_LOW_CONFIDENCE_NOTICE));

  const liftedEmptyNative = await allSurfaces({
    native: [],
    service: () => ok({ results: [strongHit], coverage: full }),
  });
  assert.equal(liftedEmptyNative.tool.details.lowConfidence, false);
  assert.equal(liftedEmptyNative.tool.details.receipt.status, "found");
  assert.ok(!liftedEmptyNative.tool.content[0].text.includes(ROUTED_NO_MATCH_NOTICE));

  // A strong service hit that merging drops (native-owned path) still counts as strong.
  const dropped = await routedToolSearch({
    query: "which note covers the grand piano", scope: "all", ctx: {}, config: {}, settings: { timeoutMs: 1000, sources: ["memory"] },
    searchNative: async () => ({ results: [], warnings: [], lowConfidence: true }),
    searchService: async () => ({ results: [serviceItem("c", "memory/a.md")], warnings: [], coverage: full }),
  });
  assert.deepEqual(dropped.results, []);
  assert.equal(Object.hasOwn(dropped, "lowConfidence"), false);

  // A weak service hit does not lift it.
  const weakService = await routedToolSearch({
    query: "which note covers the grand piano", scope: "all", ctx: {}, config: {}, settings: { timeoutMs: 1000, sources: ["memory"] },
    searchNative: async () => ({ results: [], warnings: [], lowConfidence: true }),
    searchService: async () => ({ results: [serviceItem("c", "documents/a.md")], warnings: [], coverage: full, lowConfidence: true }),
  });
  assert.equal(weakService.lowConfidence, true);
  assert.equal(weakService.results.length, 1);
});

test("routed merge: empty flagged native alone yields the empty low-confidence flag", async () => {
  const settings = { timeoutMs: 1000, sources: ["memory"], promptServiceScope: "none" };
  const base = await routedPromptBaseline({
    prompt: "plain question here", ctx: {}, config: {}, settings, timeoutMs: 1000,
    searchNative: async () => ({ results: [], warnings: [], lowConfidence: true }),
    searchService: async () => { throw new Error("must not run"); },
  });
  assert.deepEqual(base.results, []);
  assert.equal(base.lowConfidence, true);
  assert.equal(base.nativeUnavailable, false);
  const unflagged = await routedPromptBaseline({
    prompt: "plain question here", ctx: {}, config: {}, settings, timeoutMs: 1000,
    searchNative: async () => ({ results: [], warnings: [] }),
    searchService: async () => { throw new Error("must not run"); },
  });
  assert.equal(Object.hasOwn(unflagged, "lowConfidence"), false);
});

test("routed merge tolerates a native response without warnings", async () => {
  const sparse = await routedToolSearch({
    query: "which note covers the grand piano", scope: "all", ctx: {}, config: {}, settings: { timeoutMs: 1000, sources: ["memory"] },
    searchNative: async () => ({ results: [] }),
    searchService: async () => ({ results: [], coverage: full }),
  });
  assert.deepEqual(sparse.results, []);
  assert.equal(Object.hasOwn(sparse, "lowConfidence"), false);
});

test("receipt: noMatch only replaces the verified-absence status", () => {
  const base = { turnId: "t", scope: "all", startedAt: 1, endedAt: 2, coverage: full };
  const noMatch = buildReceipt({ ...base, noMatch: true });
  assert.equal(noMatch.status, "no_match");
  assert.equal(noMatch.lowConfidence, true);
  const notice = formatReceiptNotice(noMatch);
  assert.ok(notice.includes(ROUTED_NO_MATCH_NOTICE));
  assert.doesNotMatch(notice, ABSENCE);
  assert.equal(buildReceipt(base).status, "absent");
  assert.equal(buildReceipt({ ...base, noMatch: true, error: true }).status, "unavailable");
  assert.equal(buildReceipt({ ...base, noMatch: true, error: true }).lowConfidence, false);
  assert.equal(buildReceipt({ ...base, noMatch: true, coverage: { ...full, archive: "unavailable" } }).status, "unavailable");
  assert.equal(buildReceipt({ ...base, noMatch: true, coverage: { main: "searched" } }).status, "unverified");
  assert.equal(buildReceipt({ ...base, noMatch: true, resultCount: 1, includedCount: 1 }).status, "found");
  assert.equal(buildReceipt({ ...base, noMatch: true, resultCount: 1, includedCount: 1 }).lowConfidence, false);
  assert.equal(buildReceipt({ ...base, conflicts: ["x"], noMatch: true }).status, "conflicting");
});

test("cross-surface agreement: tool, legacy hook and receipt share one no-match verdict", async () => {
  const strictConfig = { ...scoreMode({ promptServiceScope: "all" }), requireServiceCoverage: true };
  const cases = [
    { label: "clean complete empty", backends: { native: [], service: () => ok({ results: [], coverage: full }) }, config: undefined, noMatch: true },
    { label: "no coverage, not required", backends: { native: [], service: () => ok({ results: [] }) }, config: undefined, noMatch: true },
    { label: "no coverage, required", backends: { native: [], service: () => ok({ results: [] }) }, config: strictConfig, noMatch: false, status: "unverified" },
    { label: "coverage reported, required", backends: { native: [], service: () => ok({ results: [], coverage: full }) }, config: strictConfig, noMatch: true },
  ];
  for (const { label, backends, config, noMatch, status } of cases) {
    const surfaces = await allSurfaces(backends, config);
    assert.equal(surfaces.tool.content[0].text.includes(ROUTED_NO_MATCH_NOTICE), noMatch, `tool: ${label}`);
    assert.equal(textOf(surfaces.legacy).includes(ROUTED_NO_MATCH_NOTICE), noMatch, `legacy: ${label}`);
    assert.equal(textOf(surfaces.receipt).includes(ROUTED_NO_MATCH_NOTICE), noMatch, `receipt: ${label}`);
    assert.equal(surfaces.tool.details.receipt.status, status ?? "no_match", label);
  }
});

test("a strong service copy of a native-owned item lifts the flag with weak or empty native results", async () => {
  const settings = { timeoutMs: 1000, sources: ["memory"] };
  const search = (nativeResults, serviceResponse) => routedToolSearch({
    query: "which note covers the grand piano", scope: "all", ctx: {}, config: {}, settings,
    searchNative: async () => ({ results: nativeResults, warnings: [], lowConfidence: true }),
    searchService: async () => serviceResponse,
  });
  const copy = serviceItem("c", "memory/a.md");
  const weakNative = [{ ...nativeHit("memory/other.md", 0.2), lane: "native" }];
  for (const nativeResults of [[], weakNative]) {
    const lifted = await search(nativeResults, { results: [copy], warnings: [], coverage: full });
    assert.equal(lifted.results.length, nativeResults.length);
    assert.equal(Object.hasOwn(lifted, "lowConfidence"), false);
    const weakCopy = await search(nativeResults, { results: [copy], warnings: [], coverage: full, lowConfidence: true });
    assert.equal(weakCopy.lowConfidence, true, "a weak service copy does not lift");
  }
  const unrelated = await search(weakNative, { results: [], warnings: [], coverage: full });
  assert.equal(unrelated.lowConfidence, true, "no service hit at all keeps the flag");
});

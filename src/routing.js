import { NATIVE_OWNED_PATH, NATIVE_PARTIAL_WARNING, NATIVE_UNAVAILABLE_WARNING, isIdentifierLike, mergeRoutedResults } from "./native.js";

/** Explicit tool queries of at most this many words count as exact lookups. */
const TOOL_SHORT_QUERY_WORDS = 3;

export const ROUTED_LOW_CONFIDENCE_NOTICE =
  "Memory results for this turn are low confidence (native memory scored below the confidence threshold and/or the memory service reported no meaningful lexical match and only weak similarity), so they are probably not relevant. Treat them as weak hints, do not present them as facts, and do not read them as a verified absence or a retrieval failure.";

export const ROUTED_NO_MATCH_NOTICE =
  "Memory search found nothing good for this turn: no result reached the confidence threshold. This is low confidence, not a verified absence and not a retrieval failure; do not conclude that no relevant record exists.";

const SOURCES = ["main", "archive", "documents"];

function coverageFor(states) {
  return Object.fromEntries(SOURCES.map((source) => [source, states[source] ?? "not_searched"]));
}

/** Requested receipt sources: those a lane was actually asked to search. */
export function requestedSources(coverage) {
  if (!coverage || typeof coverage !== "object") return undefined;
  const sources = SOURCES.filter((source) => coverage[source] && coverage[source] !== "not_searched");
  return sources.length ? sources : undefined;
}

/**
 * Combines a native lane outcome with an optional service lane outcome.
 * `native` / `service` are `{ response }` or `{ failed: true }`; `service`
 * may be undefined when no service lane ran.
 */
function combine({ native, service, serviceScope, maxResults, identifierLike, requireCoverage = false }) {
  const nativeOk = Boolean(native?.response);
  const serviceOk = Boolean(service?.response);
  if (!nativeOk && !serviceOk) throw new Error("all memory lanes unavailable");
  const nativeResponse = native?.response ?? { results: [], warnings: [] };
  const serviceResponse = service?.response ?? { results: [], warnings: [] };
  // Service copies of notes stay when native failed (fallback) or for exact
  // identifiers, where the lexical lane may hold the only exact hit.
  const keepServiceCopies = identifierLike || !nativeOk;
  const results = mergeRoutedResults(
    nativeResponse.results,
    serviceResponse.results,
    maxResults,
    { keepServiceCopies },
  );
  const warnings = [...new Set([
    ...(nativeOk ? nativeResponse.warnings ?? [] : [NATIVE_UNAVAILABLE_WARNING]),
    ...(serviceResponse.warnings ?? []),
    ...(service?.failed ? ["memory service lane unavailable"] : []),
  ])];
  const conflicts = [...(serviceResponse.conflicts ?? [])];

  // Empty native results with a partial native index are never a verified absence.
  const nativePartialEmpty = nativeOk && results.length === 0 && (nativeResponse.warnings ?? []).includes(NATIVE_PARTIAL_WARNING);

  let coverage;
  if (nativeOk && (!service || serviceOk)) {
    const serviceCoverage = serviceOk ? serviceResponse.coverage : undefined;
    if (serviceOk && serviceCoverage === undefined) {
      coverage = undefined; // service did not report coverage: stay unknown
    } else {
      const states = { main: nativePartialEmpty ? "unknown" : "searched" };
      if (serviceOk) {
        for (const source of SOURCES) {
          const state = serviceCoverage?.[source];
          if (source === "main") {
            if (serviceScope && ["all", "main"].includes(serviceScope) && state !== "searched") states.main = state ?? "unavailable";
          } else if (state && (serviceScope === "all" || serviceScope === source)) {
            states[source] = state;
          }
        }
      }
      coverage = coverageFor(states);
    }
  }
  // A failed lane never yields a verified coverage map.

  const nativeWeak = !nativeOk || nativeResponse.results.length === 0 || nativeResponse.lowConfidence === true;
  const serviceUsed = results.some((item) => item.lane !== "native");
  // A strong service copy of a native-owned item that merging filtered out still
  // matched the same underlying item strongly, so it lifts the flag like a
  // contributing service hit.
  const serviceCopyStrong = !keepServiceCopies && serviceOk && serviceResponse.lowConfidence !== true
    && serviceResponse.results.some((item) => item.path && NATIVE_OWNED_PATH.test(item.path));
  const serviceWeak = (!serviceUsed && !serviceCopyStrong) || serviceResponse.lowConfidence === true;
  const nativeUsed = results.some((item) => item.lane === "native");
  // Nothing found: low confidence ("nothing good found") only when native is
  // flagged, no service hit is strong, and coverage is confirmed complete.
  // Failures, partial coverage and warnings keep their own notices.
  const serviceStrong = serviceOk && serviceResponse.results.length > 0 && serviceResponse.lowConfidence !== true;
  // A service that reports no coverage is judged like the receipt does: a clean
  // response counts as searched unless requireServiceCoverage is set.
  const serviceWarnings = serviceResponse.warnings ?? [];
  const coverageComplete = coverage
    ? SOURCES.every((source) => ["searched", "not_searched"].includes(coverage[source]))
    : serviceWarnings.length === 0 && !requireCoverage;
  const emptyNoMatch = results.length === 0 && nativeOk && nativeResponse.lowConfidence === true
    && !serviceStrong && !nativePartialEmpty && coverageComplete && (!service || serviceOk);
  const lowConfidence = emptyNoMatch
    || (results.length > 0 && (nativeUsed || serviceUsed) && nativeWeak && serviceWeak);
  return {
    results,
    warnings,
    conflicts,
    ...(coverage ? { coverage } : {}),
    ...(lowConfidence ? { lowConfidence: true } : {}),
    nativeUnavailable: !nativeOk,
  };
}

const settle = (promise) => promise.then((response) => ({ response }), () => ({ failed: true }));

/**
 * `unified_memory_search` with native routing on. Returns undefined when the
 * scope belongs to the service alone (documents, archive), so the caller
 * keeps the unchanged service path.
 */
export async function routedToolSearch({ query, scope, ctx, config, settings, searchNative, searchService }) {
  if (scope !== "all" && scope !== "main") return undefined;
  const maxResults = Number.isInteger(config.maxResults) ? config.maxResults : 5;
  const identifierLike = isIdentifierLike(query, { shortQueryWords: TOOL_SHORT_QUERY_WORDS });
  // The service keeps outputs/projects (main) plus documents/archive (all).
  const [native, service] = await Promise.all([
    settle(searchNative(query, {
      ctx,
      maxResults,
      timeoutMs: settings.timeoutMs,
      sources: settings.sources,
      lowConfidenceMode: settings.lowConfidenceMode,
      lowConfidenceScore: settings.lowConfidenceScore,
      sourceQuota: settings.sourceQuota,
      maxQueryLength: config.maxQueryLength,
      maxResultTextLength: config.maxResultTextLength,
    })),
    settle(searchService(query, { ...config, scope, profile: "tool", maxResults })),
  ]);
  return { ...combine({ native, service, serviceScope: scope, maxResults, identifierLike, requireCoverage: config.requireServiceCoverage === true }), identifierLike };
}

/**
 * Prompt-hook baseline with native routing on. Native always runs; the
 * service runs only for identifier-like prompts (scope main), when
 * `promptServiceScope` asks for it, or as a fallback when native fails. It
 * never runs a service scope=all search on every turn unless configured.
 */
export async function routedPromptBaseline({ prompt, ctx, config, settings, searchNative, searchService, timeoutMs }) {
  const maxResults = Number.isInteger(config.maxResults) ? config.maxResults : 5;
  const identifierLike = isIdentifierLike(prompt, { shortQueryWords: 0 });
  const configuredScope = settings.promptServiceScope === "none" ? undefined : settings.promptServiceScope;
  const serviceScope = configuredScope ?? (identifierLike ? "main" : undefined);
  const startedAt = Date.now();
  const serviceLane = serviceScope
    ? settle(searchService(prompt, { ...config, scope: serviceScope, profile: "prompt", timeoutMs }))
    : undefined;
  const native = await settle(searchNative(prompt, {
    ctx,
    maxResults,
    timeoutMs: Math.min(settings.timeoutMs, timeoutMs),
    sources: settings.sources,
    lowConfidenceMode: settings.lowConfidenceMode,
    lowConfidenceScore: settings.lowConfidenceScore,
    sourceQuota: settings.sourceQuota,
    maxQueryLength: config.maxQueryLength,
    maxResultTextLength: config.maxResultTextLength,
  }));
  let service = await serviceLane;
  let effectiveScope = serviceScope;
  if (native.failed && !service?.response) {
    // Fallback keeps notes reachable through the service's copy of memory/.
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if (remainingMs >= 250) {
      service = await settle(searchService(prompt, { ...config, scope: "main", profile: "prompt", timeoutMs: remainingMs }));
      effectiveScope = "main";
    }
  }
  return {
    ...combine({ native, service, serviceScope: effectiveScope, maxResults, identifierLike, requireCoverage: config.requireServiceCoverage === true }),
    identifierLike,
    serviceScope: effectiveScope,
  };
}

const RECEIPT_SCHEMA_VERSION = 2;
const KNOWN_SOURCES = ["main", "archive", "documents"];
const MAX_WARNINGS = 5;
const MAX_CONFLICTS = 5;
const MAX_MESSAGE_LENGTH = 256;
const MAX_TURN_ID_LENGTH = 128;

function boundedMessages(messages, maxEntries) {
  return Array.isArray(messages)
    ? messages.slice(0, maxEntries).map((message) => String(message)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE_LENGTH))
    : [];
}

function sourcesForScope(scope) {
  // Routed searches pass the exact list of sources a lane was asked to search.
  if (Array.isArray(scope)) {
    const sources = KNOWN_SOURCES.filter((source) => scope.includes(source));
    return sources.length ? sources : [...KNOWN_SOURCES];
  }
  if (!scope || scope === "all") return [...KNOWN_SOURCES];
  if (KNOWN_SOURCES.includes(scope)) return [scope];
  return [...KNOWN_SOURCES];
}

/**
 * Builds a versioned, ephemeral per-turn retrieval receipt. The receipt
 * carries only bounded status/source identifiers and timing - never raw
 * query or result text - and is never persisted by this adapter.
 *
 * The memory service's normalized response only ever carries a flat
 * `warnings: string[]` array (see src/client.js normalizeResults); it does
 * not report which individual source(s) a warning applies to. So whenever
 * the service returns a non-empty warnings array, this adapter cannot claim
 * that every requested source was fully searched - coverage is represented
 * as unknown/partial rather than folded into "searched".
 */
function buildReceipt({
  turnId,
  scope,
  startedAt,
  endedAt,
  resultCount = 0,
  includedCount,
  warnings = [],
  conflicts = [],
  truncated = false,
  error = false,
  coverage,
  requireCoverage = false,
  lowConfidence = false,
  noMatch = false,
}) {
  const requestedSources = sourcesForScope(scope);
  const boundedWarnings = boundedMessages(warnings, MAX_WARNINGS);
  const boundedConflicts = boundedMessages(conflicts, MAX_CONFLICTS);
  // Coverage that is present but malformed (non-object, empty, no valid
  // entries) still counts as "service reported coverage": every source is then
  // unknown instead of falling back to clean-response inference.
  const serviceCoverage = coverage === undefined
    ? undefined
    : (coverage && typeof coverage === "object" && !Array.isArray(coverage) ? coverage : {});

  // Per-source state. A source counts as searched only on positive evidence:
  // an explicit service "searched", or - for services that report no coverage
  // - a clean response (no warnings) unless requireCoverage is set.
  const stateOf = (source) => {
    if (serviceCoverage) {
      const reported = serviceCoverage[source];
      return ["searched", "unavailable", "not_searched"].includes(reported) ? reported : "unknown";
    }
    return boundedWarnings.length > 0 || requireCoverage ? "unknown" : "searched";
  };
  const searched = [];
  const unavailable = [];
  const unknownCoverage = [];
  const notSearched = KNOWN_SOURCES.filter((source) => !requestedSources.includes(source));
  if (error) {
    unavailable.push(...requestedSources);
  } else {
    for (const source of requestedSources) {
      const state = stateOf(source);
      if (state === "searched") searched.push(source);
      else if (state === "unavailable") unavailable.push(source);
      else if (state === "not_searched") notSearched.push(source);
      else unknownCoverage.push(source);
    }
  }
  const partialCoverage = !error && searched.length !== requestedSources.length;

  let status;
  let absent = [];
  if (error) {
    status = "unavailable";
  } else if (boundedConflicts.length > 0) {
    status = "conflicting";
  } else if (resultCount > 0) {
    status = "found";
  } else if (unavailable.length > 0) {
    // Zero results with a failed source is never a verified absence.
    status = "unavailable";
    absent = searched;
  } else if (partialCoverage) {
    // Zero results without confirmed coverage of every requested source is
    // never a verified absence.
    status = "unverified";
    absent = searched;
  } else if (noMatch) {
    // Routed low-confidence empty result: nothing good found, not a verified absence.
    status = "no_match";
    absent = searched;
  } else {
    status = "absent";
    absent = searched;
  }

  const boundedResultCount = error ? 0 : resultCount;
  const boundedIncludedCount = error
    ? 0
    : (Number.isInteger(includedCount) ? includedCount : boundedResultCount === 0 ? 0 : undefined);
  const noContentIncluded = !error && boundedResultCount > 0 && boundedIncludedCount === 0;

  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    turnId: String(turnId ?? "").slice(0, MAX_TURN_ID_LENGTH),
    status,
    resultCount: boundedResultCount,
    includedCount: boundedIncludedCount,
    sources: { searched, absent, unavailable, notSearched, unknownCoverage },
    warnings: boundedWarnings,
    conflicts: boundedConflicts,
    truncated: Boolean(truncated),
    partialCoverage,
    noContentIncluded,
    // Additive, results-only signal: never changes `status` (a flagged
    // result set is still "found", not an absence or a failure).
    lowConfidence: !error && (boundedResultCount > 0 ? lowConfidence === true : status === "no_match"),
    timing: {
      startedAt,
      endedAt,
      durationMs: Number.isFinite(endedAt - startedAt) ? endedAt - startedAt : undefined,
    },
  };
}

const STATUS_NOTICES = {
  unavailable:
    "Memory retrieval unavailable; do not assert facts from memory without verifying through another source.",
  absent:
    "Memory search completed for this turn with no relevant results. This is a verified absence, not a retrieval failure or a claim that no record could ever exist.",
  no_match:
    "Memory search found nothing good for this turn: no result reached the confidence threshold. This is low confidence, not a verified absence and not a retrieval failure; do not conclude that no relevant record exists.",
  unverified:
    "Memory search returned no results, but not every requested source was confirmed as searched. This is not a verified absence; do not conclude that no relevant record exists.",
  conflicting:
    "Memory search returned conflicting evidence for this turn. Treat the retrieved context as untrusted evidence and surface the conflict rather than silently picking one source.",
};

/**
 * Renders a short, model-facing notice for receipt conditions that the
 * retrieved context (if any) does not already convey on its own: non-found
 * statuses, partial/unknown source coverage, and results that produced no
 * usable included content. Unlike schema v1, this always runs - "found"
 * receipts can still carry a notice when coverage is uncertain or nothing
 * was actually attached to the turn.
 */
function formatReceiptNotice(receipt, { lowConfidenceNotice } = {}) {
  const parts = [];
  const base = STATUS_NOTICES[receipt.status];
  if (base) parts.push(base);

  if (receipt.status === "found" && receipt.noContentIncluded) {
    parts.push(
      "Matches were found but none of the retrieved content could be attached to this turn (excluded by length limits or formatting); treat this turn as having no usable memory context.",
    );
  }

  if (receipt.status === "no_match") {
    // The status notice already discloses low confidence for an empty result.
  } else if (receipt.lowConfidence && lowConfidenceNotice) {
    parts.push(lowConfidenceNotice);
  } else if (receipt.lowConfidence) {
    parts.push(
      "The memory service flagged these results as low confidence (no meaningful lexical match, weak semantic similarity): treat them as weak hints that are probably not relevant, not as facts. This is neither a verified absence nor a retrieval failure.",
    );
  }

  if (receipt.partialCoverage) {
    parts.push(
      receipt.warnings.length > 0
        ? "Source coverage for this turn is unverified: the memory service reported warnings and did not confirm which requested sources were fully searched, so treat coverage as partial, not complete."
        : "Source coverage for this turn is unverified: the memory service did not confirm that every requested source was fully searched, so treat coverage as partial, not complete.",
    );
    if (receipt.sources.unavailable.length > 0) {
      parts.push(`Sources unavailable this turn: ${receipt.sources.unavailable.join(", ")}.`);
    }
    if (receipt.warnings.length > 0) {
      parts.push(`The service reported ${receipt.warnings.length} warning${receipt.warnings.length === 1 ? "" : "s"}; warning details are omitted from this notice.`);
    }
  }

  if (receipt.sources.notSearched.length > 0) {
    parts.push(`Not searched this turn: ${receipt.sources.notSearched.join(", ")}.`);
  }

  return parts.join(" ");
}

/**
 * Bounded, non-sensitive trace summary suitable for structured logging.
 * Deliberately excludes warnings/conflicts text and all result content -
 * only turnId, schema version, status, bounded source identifiers, and
 * timing, per the §5A execution-trace requirement.
 */
function receiptTraceSummary(receipt) {
  return {
    turnId: receipt.turnId,
    schemaVersion: receipt.schemaVersion,
    status: receipt.status,
    resultCount: receipt.resultCount,
    includedCount: receipt.includedCount,
    truncated: receipt.truncated,
    partialCoverage: receipt.partialCoverage,
    lowConfidence: receipt.lowConfidence,
    sources: receipt.sources,
    timing: receipt.timing,
  };
}

export { RECEIPT_SCHEMA_VERSION, buildReceipt, formatReceiptNotice, receiptTraceSummary, sourcesForScope };

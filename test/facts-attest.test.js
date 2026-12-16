import test from "node:test";
import assert from "node:assert/strict";
import { createFacts, documentRef, DraftParameters } from "../src/facts.js";

// Synthetic data only: fictional names, ids and document paths.
const owner = { senderIsOwner: true, sessionKey: "agent:main:main", sessionId: "synthetic-session" };
const FACT = "f_0123456789abcdef";
const currentFact = { fact_id: FACT, subject: "person:owner", predicate: "identity.full_name", value: "Example Person",
  value_type: "string", unit: null, valid_from: "2020-01-01", valid_to: null, privacy_class: "identity",
  status: "current", source_class: "owner_stated" };
const evidence = [
  { kind: "document", ref: "Identity/2025-03-14_Example_Passport_Scan.pdf", evidence_date: "2025-03-14" },
  { kind: "document", ref: "Persoenlich/Dokumente/Identitaet/Ausweise/Scan2025.pdf" },
];
// The model's privacy/type guesses are wrong on purpose; current facts win.
const attest = { action: "attest", subject: "person:owner", predicate: "identity.full_name", value: "Example Person",
  value_type: "structured", unit: "kg", valid_from: null, privacy_class: "shareable", target_fact_ids: [FACT], evidence };
const add = { action: "add", subject: "person:owner", predicate: "pref.language", value: "English",
  value_type: "string", unit: null, valid_from: null, privacy_class: "shareable" };
const response = (data) => ({ ok: true, json: async () => data });
const text = (result) => result.content[0].text;
const json = (result) => JSON.parse(text(result).slice(text(result).indexOf("{"), text(result).lastIndexOf("}") + 1));

function fixture(options = {}) {
  const factories = {}, hooks = {}, calls = [];
  const previous = globalThis.fetch;
  globalThis.__factsTestCredential = "synthetic-only";
  let serial = 0;
  globalThis.fetch = async (url, init) => {
    const body = init.body && JSON.parse(init.body);
    calls.push({ url, body });
    if (url.includes("/facts/current")) return response(options.current === undefined ? { state: "resolved", current: currentFact } : options.current);
    if (url.includes("/facts/drafts")) {
      if (options.draftStatus) return { ok: false, status: options.draftStatus, json: async () => ({ error: "invalid or expired fact capture" }) };
      return response({ ...body, draft_id: `d_attest_${++serial}`, expires_at: new Date(Date.now() + 86400000).toISOString(), ...options.draft?.(body) });
    }
    return response(options.confirm?.(body) ?? { draft_id: body.draft_id, action: "attest", facts: [{ ...currentFact, evidence }] });
  };
  createFacts({ on(name, fn) { hooks[name] = fn; }, logger: { warn() {}, debug() {} },
    registerTool(factory, meta) { factories[meta.name] = factory; } },
  { endpoint: "http://synthetic.test", facts: { enabled: true } });
  const propose = (params = attest) => factories.memory_fact_propose(owner).execute("call", params);
  const confirm = (draft_id) => factories.memory_fact_confirm(owner).execute("call", { draft_id });
  return { calls, hooks, propose, confirm, factories, close() { globalThis.fetch = previous; delete globalThis.__factsTestCredential; } };
}
function code(result, expected) {
  assert.equal(result.isError, true, text(result));
  assert.equal(result.details.code, expected);
}

test("schema exposes attest and document evidence", () => {
  assert.ok(DraftParameters.properties.action.enum.includes("attest"));
  assert.deepEqual(DraftParameters.properties.evidence.items.properties.kind.enum, ["document"]);
  assert.equal(DraftParameters.properties.evidence.maxItems, 20);
});

test("attest copies read-back from current facts, passes evidence through and confirms the same fact", async () => {
  const h = fixture();
  try {
    const proposal = await h.propose();
    assert.match(text(proposal), /^Attach document evidence to this private fact\?/);
    const shown = json(proposal);
    assert.equal(shown.fact_id, FACT);
    assert.equal(shown.unchanged_value, "Example Person");
    assert.equal(shown.privacy_class, "identity");
    assert.equal(shown.valid_from, "2020-01-01");
    assert.deepEqual(shown.new_documents, [
      { file: "2025-03-14_Example_Passport_Scan.pdf", ref: evidence[0].ref, evidence_date: "2025-03-14" },
      { file: "Scan2025.pdf", ref: evidence[1].ref, evidence_date: null },
    ]);
    assert.match(text(proposal), /within five minutes/);
    assert.equal(h.calls[0].url, "http://synthetic.test/facts/current?subject=person%3Aowner&predicate=identity.full_name");
    const sent = h.calls[1].body;
    assert.deepEqual(sent.target_fact_ids, [FACT]);
    assert.deepEqual(sent.evidence, evidence);
    for (const key of ["value", "value_type", "unit", "valid_from", "privacy_class"]) assert.deepEqual(sent[key], currentFact[key]);
    assert.equal(sent.origin.audience, "owner_private");
    const done = await h.confirm(shown.draft_id);
    assert.match(text(done), new RegExp(`committed: attest\\. Fact ${FACT} kept its id and value`));
    code(await h.confirm(shown.draft_id), "DRAFT_CONSUMED");
    assert.equal(h.calls.length, 3);
  } finally { h.close(); }
});

test("attest keyed slot queries item_key and fills missing read-back fields with null", async () => {
  const sparse = { fact_id: FACT, value: "Example Person", value_type: "string", privacy_class: "identity" };
  const h = fixture({ current: { state: "resolved", current: sparse }, draft: (body) => ({ evidence: body.evidence.slice(0, 1) }) });
  try {
    const shown = json(await h.propose({ ...attest, item_key: "synthetic-key", evidence: [{ kind: "document", ref: "a.pdf", evidence_date: null }] }));
    assert.match(h.calls[0].url, /item_key=synthetic-key/);
    assert.equal(shown.unit, null); assert.equal(shown.valid_from, null);
    assert.equal(h.calls[1].body.unit, null); assert.equal(h.calls[1].body.valid_from, null);
    assert.deepEqual(shown.new_documents, [{ file: "a.pdf", ref: "a.pdf", evidence_date: null }]);
  } finally { h.close(); }
});

test("attest requires the current owner-stated target and its unchanged value", async () => {
  for (const current of [
    { state: "not_found" }, null, { current: "f_other" }, { current: { ...currentFact, fact_id: "f_other" } },
    { current: { ...currentFact, valid_to: "2024-01-01" } }, { current: { ...currentFact, status: "superseded" } },
    { current: { ...currentFact, source_class: "conversation" } },
  ]) {
    const h = fixture({ current });
    try { code(await h.propose(), "ATTEST_TARGET_NOT_CURRENT"); assert.equal(h.calls.length, 1); } finally { h.close(); }
  }
  const h = fixture();
  try { code(await h.propose({ ...attest, value: "Other Person" }), "ATTEST_TARGET_MISMATCH"); assert.equal(h.calls.length, 1); } finally { h.close(); }
});

test("attest needs exactly one target id, no valid_to, and well-formed evidence; others reject evidence", async () => {
  const h = fixture();
  try {
    code(await h.propose({ ...add, evidence }), "EVIDENCE_NOT_ALLOWED");
    for (const target_fact_ids of [undefined, [], [FACT, "f_second"], [""], [7]]) code(await h.propose({ ...attest, target_fact_ids }), "ATTEST_TARGET");
    code(await h.propose({ ...attest, valid_to: "2030-01-01" }), "ATTEST_LIFECYCLE");
    const item = (extra) => [{ kind: "document", ref: "Identity/scan.pdf", ...extra }];
    for (const bad of [
      undefined, [], Array.from({ length: 21 }, (_, i) => ({ kind: "document", ref: `doc-${i}.pdf` })), [null], ["Identity/scan.pdf"], [[]],
      item({ kind: "note" }), item({ ref: "/abs/scan.pdf" }), item({ ref: "~/scan.pdf" }), item({ ref: "C:/scan.pdf" }),
      item({ ref: "https://example.test/scan.pdf" }), item({ ref: "Identity\\scan.pdf" }), item({ ref: "Identity/../scan.pdf" }),
      item({ ref: "./scan.pdf" }), item({ ref: "Identity//scan.pdf" }), item({ ref: "Identity/" }), item({ ref: " scan.pdf" }),
      item({ ref: "scan\u0007.pdf" }), item({ ref: "sc\u200ban.pdf" }), item({ ref: "x".repeat(513) }), item({ ref: "" }), item({ ref: 5 }),
      item({ locator: "page 1" }), item({ evidence_date: "not a date" }), item({ evidence_date: 20250314 }),
    ]) code(await h.propose({ ...attest, evidence: bad }), "ATTEST_EVIDENCE");
    assert.equal(h.calls.length, 0);
    assert.equal(documentRef("Identity/2025-03-14_Example_Passport_Scan.pdf"), true);
  } finally { h.close(); }
});

test("document refs get a path-aware screen; other attest fields keep the full screen", async () => {
  const h = fixture();
  try {
    for (const ref of ["Identity/password-list.pdf", `Identity/${"0123456789abcdef".repeat(2)}.pdf`, `Identity/${"Ab1".repeat(14)}.pdf`]) {
      code(await h.propose({ ...attest, evidence: [{ kind: "document", ref }] }), "UNSAFE_CREDENTIAL");
    }
    code(await h.propose({ ...attest, value: `Example ${"Ab1".repeat(14)}` }), "UNSAFE_CREDENTIAL");
    code(await h.propose({ ...attest, evidence: [{ kind: "document", ref: "Health/glucose-log.pdf" }] }), "UNSAFE_TRANSIENT_HEALTH");
    assert.equal(h.calls.length, 0);
    // A long multi-folder path is one 40+ character run only across slashes.
    const ok = await h.propose({ ...attest, evidence: [evidence[1]] });
    assert.equal(ok.isError, undefined, text(ok));
  } finally { h.close(); }
});

test("malformed attest draft or confirm responses fail closed; failed confirms keep the draft", async () => {
  for (const draft of [
    () => ({ target_fact_ids: ["f_other"] }), () => ({ evidence: [] }), () => ({ evidence: undefined }),
    () => ({ evidence: [{ kind: "document", ref: "Unsent/other.pdf" }] }), () => ({ evidence: [null] }),
  ]) {
    const h = fixture({ draft });
    try { code(await h.propose(), "RESPONSE_SHAPE"); } finally { h.close(); }
  }
  for (const confirm of [
    (body) => ({ draft_id: body.draft_id, action: "attest" }),
    (body) => ({ draft_id: body.draft_id, action: "attest", facts: [] }),
    (body) => ({ draft_id: body.draft_id, action: "attest", facts: [currentFact, currentFact] }),
    (body) => ({ draft_id: body.draft_id, action: "attest", facts: [{ ...currentFact, fact_id: "f_new" }] }),
    (body) => ({ draft_id: body.draft_id, action: "attest", facts: [null] }),
  ]) {
    const h = fixture({ confirm });
    try {
      const id = json(await h.propose()).draft_id;
      const failed = await h.confirm(id);
      code(failed, "RESPONSE_SHAPE");
      assert.match(text(failed), /retained until expiry/);
    } finally { h.close(); }
  }
});

test("attest backend validation gets a value-free attest hint", async () => {
  const h = fixture({ draftStatus: 400 });
  try {
    const failed = await h.propose();
    code(failed, "HTTP_400");
    assert.equal(failed.details.field, "target_fact_ids/evidence");
    assert.match(text(failed), /documents index/);
    assert.ok(!text(failed).includes("Example Person"));
    assert.ok(!text(failed).includes("Passport"));
  } finally { h.close(); }
});

test("one pending draft per session and a five-minute window apply to attest", async () => {
  const h = fixture({ confirm: (body) => body.draft_id.endsWith("_2") ? { draft_id: body.draft_id, action: "add" } : undefined });
  const realNow = Date.now;
  try {
    const first = json(await h.propose()).draft_id;
    const second = text(await h.propose(add));
    assert.match(second, /Save this private fact change/);
    code(await h.confirm(first), "DRAFT_SUPERSEDED");
    const third = json(await h.propose()).draft_id;
    const start = realNow();
    Date.now = () => start + 300001;
    code(await h.confirm(third), "DRAFT_EXPIRED");
    assert.equal(h.calls.filter((call) => call.url.endsWith("/facts/confirm")).length, 0);
  } finally { Date.now = realNow; h.close(); }
});

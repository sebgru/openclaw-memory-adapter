import test from "node:test";
import assert from "node:assert/strict";
import { createFacts, UNAVAILABLE } from "../src/facts.js";

const owner = { senderIsOwner: true, sessionKey: "agent:main:main", sessionId: "synthetic-session" };
const payload = { action: "add", subject: "person:owner", predicate: "pref.language", value: "English",
  value_type: "string", unit: null, valid_from: null, privacy_class: "shareable" };
const response = (data) => ({ ok: true, json: async () => data });
const text = (result) => result.content[0].text;
function fixture() {
  const factories = {}, hooks = {}, calls = [], warnings = [], debug = [];
  const ctx = { ...owner };
  const previous = globalThis.fetch;
  globalThis.__factsTestCredential = "synthetic-only";
  let serial = 0;
  const normal = async (url, init) => {
    calls.push({ url, body: init.body && JSON.parse(init.body) });
    const body = calls.at(-1).body;
    if (url.includes("/drafts")) return response({ ...body, draft_id: `d_synthetic_${++serial}`, expires_at: new Date(Date.now() + 600000).toISOString() });
    return response({ draft_id: body.draft_id, action: body.action ?? "add" });
  };
  globalThis.fetch = normal;
  const facts = createFacts({ on(name, fn) { hooks[name] = fn; },
    logger: { warn: (line) => warnings.push(line), debug: (line) => debug.push(line) },
    registerTool(factory, meta) { factories[meta.name] = factory; } },
  { endpoint: "http://synthetic.test", facts: { enabled: true } });
  const propose = (params = payload, context = ctx) => factories.memory_fact_propose(context).execute("call", params);
  const confirm = (draft_id, context = ctx) => factories.memory_fact_confirm(context).execute("call", { draft_id });
  const ready = async (params, context) => {
    const result = text(await propose(params, context));
    assert.match(result, /Save this private fact change/);
    return JSON.parse(result.slice(result.indexOf("{"), result.lastIndexOf("}") + 1)).draft_id;
  };
  return { ctx, facts, hooks, calls, warnings, debug, propose, confirm, ready, normal,
    close() { globalThis.fetch = previous; delete globalThis.__factsTestCredential; } };
}
function errorCode(result, code) {
  assert.equal(result.isError, true);
  assert.equal(result.details.code, code);
  assert.ok(!text(result).includes(UNAVAILABLE));
}

test("unsafe-content results name only the rule; glucose device descriptions are accepted", async () => {
  const h = fixture();
  try {
    const cases = [
      [{ predicate: "unreviewed.synthetic" }, "UNSAFE_PREDICATE"],
      [{ value: "x".repeat(8001) }, "UNSAFE_SIZE"],
      [{ value: "password: synthetic-sensitive-value" }, "UNSAFE_CREDENTIAL"],
      [{ value: "pa\u200bssword: synthetic-sensitive-value" }, "UNSAFE_CREDENTIAL"],
      [{ value: "synthetic symptom detail" }, "UNSAFE_TRANSIENT_HEALTH"],
      [{ value: "synthetic dosage detail" }, "UNSAFE_TRANSIENT_HEALTH"],
      [{ predicate: "health.condition", value: "synthetic glucose reading" }, "UNSAFE_TRANSIENT_HEALTH"],
      [{ predicate: "health.device", value: "synthetic dosage detail" }, "UNSAFE_TRANSIENT_HEALTH"],
      [{ predicate: "health.device", value: "glucose monitor with password: synthetic-sensitive-value" }, "UNSAFE_CREDENTIAL"],
    ];
    for (const [changes, code] of cases) {
      const result = await h.propose({ ...payload, ...changes });
      errorCode(result, code);
      assert.match(text(result), /unsafe-content rule:/);
      assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive-value|synthetic symptom|synthetic dosage/);
    }
    assert.equal(h.calls.length, 0);
    await h.ready({ ...payload, predicate: "health.device", value: "Continuous glucose monitor", privacy_class: "health" });
    assert.equal(h.calls.length, 1);
  } finally { h.close(); }
});

test("HTTP 400 exposes reviewed backend validation reasons and fields, never arbitrary values", async () => {
  const h = fixture();
  try {
    const cases = [
      ["privacy class below registry/subject policy", "privacy_class"],
      ["set membership requires item_key", "item_key"],
      ["item_key only applies to sets", "item_key"],
      ["registry type or unit mismatch", "value_type/unit"],
      ["draft missing or expired", "draft_id"],
      ["target changed; create a fresh draft", "target_fact_ids"],
      ["replacement changed; create a fresh draft", "target_fact_ids"],
    ];
    for (const [reason, field] of cases) {
      globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: reason, value: "synthetic-private-value" }) });
      const result = await h.propose();
      errorCode(result, "HTTP_400");
      assert.equal(result.details.field, field);
      assert.equal(result.details.reason, reason);
      assert.ok(text(result).includes(reason));
      assert.doesNotMatch(JSON.stringify([result, h.warnings]), /synthetic-private-value/);
    }
    for (const data of [{ error: "synthetic-private-value" }, { error: { value: "synthetic-private-value" } }, null]) {
      globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => data });
      const result = await h.propose();
      errorCode(result, "HTTP_400");
      assert.match(text(result), /did not provide a recognized value-free validation reason/);
      assert.doesNotMatch(JSON.stringify([result, h.warnings]), /synthetic-private-value/);
    }
    globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => { throw new Error("synthetic-private-body"); } });
    const result = await h.propose();
    errorCode(result, "HTTP_400");
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private-body/);
  } finally { h.close(); }
});

test("generic backend 400 preserves the actual reason and labels local schema hints honestly", async () => {
  const h = fixture();
  try {
    const reason = "invalid or expired fact capture";
    globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: reason }) });
    for (const value_type of ["structured", "address"]) {
      for (const value of ["synthetic-private-value", null, []]) {
        const result = await h.propose({ ...payload, value_type, value });
        errorCode(result, "HTTP_400");
        assert.equal(result.details.field, "value");
        assert.equal(result.details.reason, reason);
        assert.match(text(result), /Local schema hint: value must be an object/);
        assert.doesNotMatch(JSON.stringify(result), /synthetic-private-value/);
      }
    }
    for (const subject of ["person:spouse", "person:child_synthetic"]) {
      const result = await h.propose({ ...payload, subject });
      assert.equal(result.details.field, "privacy_class");
      assert.match(text(result), /privacy_class must be family/);
    }
    for (const params of [payload, { ...payload, value_type: "structured", value: {} },
      { ...payload, subject: "person:spouse", privacy_class: "family" },
      { ...payload, subject: "person:spouse", privacy_class: "restricted" }]) {
      const result = await h.propose(params);
      assert.deepEqual(result.details, { code: "HTTP_400", reason });
      assert.doesNotMatch(text(result), /Local schema hint/);
    }
    // A GET while resolving proposal targets can also return HTTP 400.
    globalThis.fetch = async (url, init) => {
      if (url.includes("/drafts")) {
        const draft = await (await h.normal(url, init)).json();
        return response({ ...draft, target_fact_ids: ["synthetic-target"] });
      }
      return { ok: false, status: 400, json: async () => ({ error: reason }) };
    };
    errorCode(await h.propose(), "HTTP_400");
  } finally { h.close(); }
});

for (const failure of ["http", "validation", "network", "timeout", "json", "shape"]) {
  test(`failed confirm (${failure}) retains draft for retry without another proposal`, async () => {
    const h = fixture();
    try {
      const id = await h.ready();
      globalThis.fetch = async () => {
        if (failure === "http") return { ok: false, status: 503 };
        if (failure === "validation") return { ok: false, status: 400, json: async () => ({ error: "invalid or expired fact capture" }) };
        if (failure === "network") throw new Error("synthetic-private-network-error");
        if (failure === "timeout") throw new DOMException("synthetic-private-timeout", "TimeoutError");
        if (failure === "json") return { ok: true, json: async () => { throw new Error("synthetic-private-json-error"); } };
        return response({ draft_id: "mismatch", action: "add" });
      };
      const result = await h.confirm(id);
      errorCode(result, { http: "HTTP_503", validation: "HTTP_400", network: "UNKNOWN", timeout: "TIMEOUT", json: "RESPONSE_SHAPE", shape: "RESPONSE_SHAPE" }[failure]);
      assert.match(text(result), /draft is retained until expiry/);
      assert.match(text(result), /backend outcome is unverified/);
      assert.doesNotMatch(text(result), /Fact operation committed|synthetic-private/);
      globalThis.fetch = h.normal;
      assert.match(text(await h.confirm(id)), /Fact operation committed/);
      assert.equal(h.calls.filter(({ url }) => url.includes("/drafts")).length, 1);
      assert.equal(h.calls.at(-1).body.draft_id, id);
      errorCode(await h.confirm(id), "DRAFT_CONSUMED");
    } finally { h.close(); }
  });
}

test("unknown ids after restart are described as lost, not falsely diagnosed as expired", async () => {
  const first = fixture();
  let id;
  try { id = await first.ready(); } finally { first.close(); }
  const restarted = fixture();
  try {
    const result = await restarted.confirm(id);
    errorCode(result, "DRAFT_LOST");
    assert.match(text(result), /may have been lost after a restart/);
    assert.equal(restarted.calls.length, 0);
  } finally { restarted.close(); }
});

test("retired draft reasons are bounded and never disclosed to a foreign sender", async () => {
  const h = fixture();
  try {
    const first = await h.ready();
    await h.ready();
    errorCode(await h.confirm(first), "DRAFT_SUPERSEDED");
    errorCode(await h.confirm(first, { ...h.ctx, requesterSenderId: "synthetic-other" }), "DRAFT_FOREIGN");
    for (let i = 0; i < 256; i++) await h.ready();
    errorCode(await h.confirm(first), "DRAFT_LOST");
  } finally { h.close(); }
});

test("retraction invalidates other sessions' pending drafts without removing security checks", async () => {
  const h = fixture();
  try {
    const id = await h.ready();
    const other = { ...h.ctx, sessionKey: "agent:main:telegram:direct:synthetic" };
    const retract = await h.ready({ ...payload, action: "retract" }, other);
    globalThis.fetch = async () => response({ draft_id: retract, action: "retract" });
    assert.match(text(await h.confirm(retract, other)), /committed: retract/);
    errorCode(await h.confirm(id), "DRAFT_RESET");
  } finally { h.close(); }
});

test("global proposal generation still invalidates an already in-flight confirmation", async () => {
  const h = fixture();
  try {
    const id = await h.ready();
    let release;
    globalThis.fetch = async (url, init) => {
      if (url.includes("/confirm")) return new Promise((resolve) => { release = () => resolve(response({ draft_id: id, action: "add" })); });
      return h.normal(url, init);
    };
    const work = h.confirm(id);
    await h.ready(payload, { ...h.ctx, sessionKey: "agent:main:telegram:direct:synthetic" });
    release();
    errorCode(await work, "DRAFT_SUPERSEDED");
  } finally { h.close(); }
});

test("missing hook owner flag is debug-only, has no prompt notice and never fetches facts", async () => {
  const h = fixture();
  try {
    delete h.ctx.senderIsOwner;
    assert.equal(await h.facts.current(h.ctx), undefined);
    assert.equal(h.facts.revalidateCurrent(h.ctx, "synthetic-private-state"), undefined);
    assert.equal(h.calls.length, 0);
    assert.equal(h.warnings.length, 0);
    assert.equal(h.debug.length, 1);
    assert.match(h.debug[0], /facts skipped stage=hook-current reason=OWNER_FLAG_MISSING/);
    errorCode(await h.propose(), "OWNER_FLAG_MISSING");
    errorCode(await h.confirm("synthetic-draft"), "OWNER_FLAG_MISSING");
    assert.equal(h.calls.length, 0);
    assert.equal(text(await h.facts.recall(h.ctx, {})), UNAVAILABLE);
  } finally { h.close(); }
});

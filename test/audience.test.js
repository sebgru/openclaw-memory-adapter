import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../index.js";
import { searchUnified } from "../src/client.js";
import { deriveAudience, filterPayloadForAudience, isGroupSessionPath } from "../src/audience.js";

// Synthetic session keys only.
const PRIVATE_KEYS = [
  "agent:main:main",
  "agent:main:dashboard:ae7a4c2c-7c41-447c-8796-d3c656c08127",
  "agent:main:dashboard:d1",
  "agent:main:telegram:direct:u1",
  "agent:main:telegram:acct1:direct:u1",
  "agent:main:telegram:direct:u1:thread:9",
];
const GROUP_KEYS = [
  "agent:main:telegram:group:g1",
  "agent:main:telegram:group:g1:topic:7",
  "agent:main:discord:channel:c1",
  "agent:main:cron:job1",
  "agent:main:subagent:abc",
  "agent:main:hook:h1",
  "agent:main:telegram:direct",
  "garbage",
  "",
];

test("deriveAudience: direct, dashboard and main sessions are private", () => {
  for (const sessionKey of PRIVATE_KEYS) {
    assert.equal(deriveAudience({ sessionKey }), "private", sessionKey);
    assert.equal(deriveAudience({ sessionKey, chatType: "direct" }), "private", sessionKey);
  }
});

test("deriveAudience: group, channel and unknown contexts fail closed to group", () => {
  for (const sessionKey of GROUP_KEYS) assert.equal(deriveAudience({ sessionKey }), "group", sessionKey);
  assert.equal(deriveAudience(undefined), "group");
  assert.equal(deriveAudience(null), "group");
  assert.equal(deriveAudience("x"), "group");
  assert.equal(deriveAudience({}), "group");
  assert.equal(deriveAudience({ sessionKey: 42 }), "group");
  // Either signal saying group wins.
  const key = "agent:main:telegram:direct:u1";
  assert.equal(deriveAudience({ sessionKey: key, chatType: "group" }), "group");
  assert.equal(deriveAudience({ sessionKey: key, chatType: "channel" }), "group");
  assert.equal(deriveAudience({ sessionKey: key, chatType: "unknown-type" }), "group");
  assert.equal(deriveAudience({ sessionKey: "agent:main:telegram:group:g1", chatType: "direct" }), "group");
  for (const trigger of ["cron", "heartbeat", "memory"]) {
    assert.equal(deriveAudience({ sessionKey: "agent:main:main", trigger }), "group", trigger);
  }
  assert.equal(deriveAudience({ sessionKey: "agent:main:main", trigger: "user" }), "private");
});

test("isGroupSessionPath matches group/channel segments only", () => {
  assert.equal(isGroupSessionPath("sessions/2026/agent:main:telegram:group:g1-1.md"), true);
  assert.equal(isGroupSessionPath("sessions/2026/agent:main:discord:channel:c1-1.md"), true);
  assert.equal(isGroupSessionPath("sessions/2026/agent:main:telegram:direct:u1-1.md"), false);
  assert.equal(isGroupSessionPath("sessions/2026/agent:main:telegram:direct:groupie-1.md"), false);
  assert.equal(isGroupSessionPath(undefined), false);
});

const row = (path, source = "archive", extra = {}) => ({ text: `t ${path}`, source, path, ...extra });
const GROUP_ROW = row("sessions/2026/agent:main:telegram:group:g1-1.md");
const DIRECT_ROW = row("sessions/2026/agent:main:telegram:direct:u1-1.md");
const MIXED = {
  results: [
    GROUP_ROW,
    DIRECT_ROW,
    row("memory/note.md", "memory"),
    row("shared/doc.md", "document"),
    row("mail/1.md", "mail"),
    row("sessions/2026/agent:main:telegram:group:g2-1.md", "memory"),
    row("unknown-shape.md", "archive"),
    null,
  ],
  warnings: ["w"],
};

test("filterPayloadForAudience: group keeps only group/channel archive rows", () => {
  const out = filterPayloadForAudience(MIXED, "group");
  assert.deepEqual(out.results, [GROUP_ROW]);
  assert.deepEqual(out.warnings, ["w"]);
  assert.deepEqual(filterPayloadForAudience([GROUP_ROW, DIRECT_ROW], "group"), [GROUP_ROW]);
  assert.deepEqual(filterPayloadForAudience({ warnings: [] }, "group"), { warnings: [], results: [] });
  assert.deepEqual(filterPayloadForAudience(null, "group"), { results: [] });
});

test("filterPayloadForAudience: alternate provenance is limited to group sessions", () => {
  const item = row(GROUP_ROW.path, "archive", {
    provenance: { source: "archive", path: DIRECT_ROW.path },
    alternate_provenance: [{ path: "sessions/x/agent:main:telegram:direct:u1-1.md" }, { path: "sessions/x/agent:main:discord:channel:c1-1.md" }, null],
  });
  const [kept] = filterPayloadForAudience({ results: [item] }, "group").results;
  assert.equal(kept.provenance, undefined);
  assert.deepEqual(kept.alternate_provenance, [{ path: "sessions/x/agent:main:discord:channel:c1-1.md" }]);
});

test("filterPayloadForAudience: private and unspecified audiences are untouched", () => {
  assert.equal(filterPayloadForAudience(MIXED, "private"), MIXED);
  assert.equal(filterPayloadForAudience(MIXED, undefined), MIXED);
});

test("searchUnified sends a valid audience and omits an invalid or missing one", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return { ok: true, json: async () => ({ results: [] }) };
  };
  const base = { endpoint: "http://memory:8080", scope: "all" };
  await searchUnified("q", { ...base, audience: "private" }, fetchImpl);
  await searchUnified("q", { ...base, audience: "group" }, fetchImpl);
  await searchUnified("q", { ...base, audience: "everyone" }, fetchImpl);
  await searchUnified("q", base, fetchImpl);
  assert.equal(new URL(urls[0]).searchParams.get("audience"), "private");
  assert.equal(new URL(urls[1]).searchParams.get("audience"), "group");
  assert.equal(new URL(urls[2]).searchParams.has("audience"), false);
  assert.equal(new URL(urls[3]).searchParams.has("audience"), false);
});

test("searchUnified drops private rows from a group response before applying maxResults", async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ results: [DIRECT_ROW, row("memory/a.md", "memory"), row("shared/d.md", "document"), GROUP_ROW] }),
  });
  const { results } = await searchUnified("q", { endpoint: "http://memory:8080", audience: "group", maxResults: 1 }, fetchImpl);
  assert.deepEqual(results.map((item) => item.path), [GROUP_ROW.path]);
  const all = await searchUnified("q", { endpoint: "http://memory:8080", audience: "private", maxResults: 4 }, fetchImpl);
  assert.equal(all.results.length, 4);
});

function harness(config = {}, toolCtx = {}) {
  let beforePrompt;
  let tool;
  plugin.register({
    pluginConfig: { endpoint: "http://memory.test", ...config },
    logger: { warn: () => { }, debug: () => { } },
    on: (name, handler) => { if (name === "before_prompt_build") beforePrompt = handler; },
    registerTool: (factory, meta) => { if (meta?.name === "unified_memory_search") tool = factory(toolCtx); },
  });
  return { beforePrompt, tool };
}

async function withFetch(payload, run) {
  const previous = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(new URL(url).searchParams);
    return { ok: true, json: async () => payload };
  };
  try { await run(requests); } finally { globalThis.fetch = previous; }
}

const PRIVATE_CTX = { agentId: "main", trigger: "user", sessionKey: "agent:main:telegram:direct:u1", chatType: "direct" };
const GROUP_CTX = { agentId: "main", trigger: "user", sessionKey: "agent:main:telegram:group:g1", chatType: "group" };

test("group prompt and tool output omit private primary provenance", async () => {
  const item = row(GROUP_ROW.path, "archive", { provenance: { source: "archive", path: DIRECT_ROW.path } });
  await withFetch({ results: [item] }, async () => {
    const prompt = await harness().beforePrompt({ prompt: "question" }, GROUP_CTX);
    const tool = await harness({}, GROUP_CTX).tool.execute("c1", { query: "question" });
    assert.doesNotMatch(prompt.prependContext, /direct:u1/);
    assert.doesNotMatch(JSON.stringify(tool), /direct:u1/);
    assert.match(prompt.prependContext, /telegram:group:g1/);
    assert.match(tool.content[0].text, /telegram:group:g1/);
  });
});

test("prompt hook: private context sends audience=private on every request and keeps all rows", async () => {
  await withFetch(MIXED, async (requests) => {
    const { beforePrompt } = harness({});
    const out = await beforePrompt({ prompt: "question" }, PRIVATE_CTX);
    assert.match(out.prependContext, /t memory\/note\.md/);
    assert.ok(requests.length >= 1);
    for (const params of requests) assert.equal(params.get("audience"), "private");
  });
});

test("prompt hook: group context sends audience=group and injects only group transcripts", async () => {
  await withFetch(MIXED, async (requests) => {
    const { beforePrompt } = harness({});
    const out = await beforePrompt({ prompt: "question" }, GROUP_CTX);
    assert.match(out.prependContext, /telegram:group:g1/);
    assert.doesNotMatch(out.prependContext, /direct:u1|memory\/note|shared\/doc|mail\/1/);
    for (const params of requests) assert.equal(params.get("audience"), "group");
  });
});

test("prompt hook: a context without session key is treated as group (fail closed)", async () => {
  await withFetch(MIXED, async (requests) => {
    const { beforePrompt } = harness({});
    const out = await beforePrompt({ prompt: "question" }, { agentId: "main" });
    assert.doesNotMatch(out.prependContext, /memory\/note|direct:u1/);
    assert.equal(requests[0].get("audience"), "group");
  });
});

test("prompt hook: plugin config cannot force the private audience", async () => {
  await withFetch(MIXED, async (requests) => {
    const { beforePrompt } = harness({ audience: "private" });
    const out = await beforePrompt({ prompt: "question" }, GROUP_CTX);
    assert.equal(requests[0].get("audience"), "group");
    assert.doesNotMatch(out.prependContext, /memory\/note/);
  });
});

test("prompt hook: topic documents lane and entity follow-up carry the audience too", async () => {
  await withFetch(MIXED, async (requests) => {
    const { beforePrompt } = harness({ topicTrigger: { enabled: true } });
    await beforePrompt({ prompt: 'Which school does "Quill Sample" attend?' }, GROUP_CTX);
    assert.ok(requests.length >= 2);
    for (const params of requests) assert.equal(params.get("audience"), "group");
  });
});

test("tool: private and group contexts send their audience and filter results", async () => {
  await withFetch(MIXED, async (requests) => {
    const priv = await harness({}, PRIVATE_CTX).tool.execute("c1", { query: "q", maxResults: 10 });
    assert.equal(requests.at(-1).get("audience"), "private");
    assert.match(priv.content[0].text, /memory\/note\.md/);
    const group = await harness({}, GROUP_CTX).tool.execute("c2", { query: "q", maxResults: 10 });
    assert.equal(requests.at(-1).get("audience"), "group");
    assert.match(group.content[0].text, /telegram:group:g1/);
    assert.doesNotMatch(group.content[0].text, /direct:u1|memory\/note|shared\/doc|mail\/1/);
    assert.deepEqual(group.details.results.map((item) => item.path), [GROUP_ROW.path]);
  });
});

test("tool: a missing context is group", async () => {
  await withFetch(MIXED, async (requests) => {
    const result = await harness({}, undefined).tool.execute("c3", { query: "q" });
    assert.equal(requests.at(-1).get("audience"), "group");
    assert.doesNotMatch(result.content[0].text, /memory\/note/);
  });
});

test("native routing: group contexts never reach native memory, private contexts do", async () => {
  const previousHost = globalThis.__nativeMemoryHost;
  let nativeCalls = 0;
  globalThis.__nativeMemoryHost = {
    getActiveMemoryProvider: async () => {
      nativeCalls += 1;
      return { provider: { capabilities: { sources: ["memory"] }, search: async () => ({ hits: [], coverage: "complete" }), close: async () => { } } };
    },
  };
  try {
    await withFetch({ results: [GROUP_ROW] }, async (requests) => {
      const config = { nativeRouting: { enabled: true } };
      const group = await harness(config, GROUP_CTX).tool.execute("c4", { query: "plain words here" });
      assert.equal(nativeCalls, 0);
      assert.ok(requests.every((params) => params.get("audience") === "group"));
      assert.match(group.content[0].text, /unavailable/i);
      const { beforePrompt } = harness(config);
      await beforePrompt({ prompt: "plain words here" }, GROUP_CTX);
      assert.equal(nativeCalls, 0);
      await harness(config, PRIVATE_CTX).tool.execute("c5", { query: "plain words here" });
      assert.equal(nativeCalls, 1);
    });
  } finally {
    globalThis.__nativeMemoryHost = previousHost;
  }
});

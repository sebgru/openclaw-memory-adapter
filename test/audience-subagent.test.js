import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../index.js";
import { deriveAudience } from "../src/audience.js";

// Synthetic session keys only. A subagent is private only when the host mints an
// `owner-private` audience for it (the host validates the whole parent lineage).
const SUBAGENT_KEY = "agent:main:subagent:7b1f2c3d-0000-4000-8000-000000000001";
const NESTED_KEY = "agent:main:subagent:7b1f2c3d-0000-4000-8000-000000000002";

const ownerPrivate = (agentId = "main") => Object.freeze({ kind: "owner-private", agentId });
const conversation = (sessionKey) => Object.freeze({ kind: "conversation", agentId: "main", sessionKey, sessionId: "s1" });
const hostCtx = (audience, extra = {}) => ({
  sessionKey: SUBAGENT_KEY,
  memoryAudience: audience,
  assertMemoryAudienceCurrent: () => { },
  ...extra,
});

test("subagent whose host-resolved root is an owner private chat is private", () => {
  assert.equal(deriveAudience(hostCtx(ownerPrivate())), "private");
  assert.equal(deriveAudience(hostCtx(ownerPrivate(), { trigger: "user", chatType: "direct" })), "private");
});

test("nested subagent (host walked several hops to a private root) is private", () => {
  assert.equal(deriveAudience(hostCtx(ownerPrivate(), { sessionKey: NESTED_KEY })), "private");
});

test("subagent with a group/channel conversation root stays group", () => {
  for (const root of ["agent:main:telegram:group:g1", "agent:main:discord:channel:c1", "agent:main:cron:job1"]) {
    assert.equal(deriveAudience(hostCtx(conversation(root))), "group", root);
  }
  assert.equal(deriveAudience(hostCtx(conversation("agent:main:telegram:group:g1"), { sessionKey: NESTED_KEY })), "group");
});

test("subagent with missing or unproven lineage stays group", () => {
  assert.equal(deriveAudience({ sessionKey: SUBAGENT_KEY }), "group");
  assert.equal(deriveAudience(hostCtx(undefined)), "group");
  assert.equal(deriveAudience(hostCtx(null)), "group");
  assert.equal(deriveAudience(hostCtx("owner-private")), "group");
  assert.equal(deriveAudience(hostCtx({})), "group");
  assert.equal(deriveAudience(hostCtx({ kind: "unknown", agentId: "main" })), "group");
});

test("subagent audience must belong to the session's agent and expose a passing currency guard", () => {
  assert.equal(deriveAudience(hostCtx(ownerPrivate("other"))), "group");
  assert.equal(deriveAudience(hostCtx(Object.freeze({ kind: "owner-private" }))), "group");
  assert.equal(deriveAudience(hostCtx(ownerPrivate(), { assertMemoryAudienceCurrent: undefined })), "group");
  assert.equal(deriveAudience(hostCtx(ownerPrivate(), { assertMemoryAudienceCurrent: "yes" })), "group");
  assert.equal(deriveAudience(hostCtx(ownerPrivate(), {
    assertMemoryAudienceCurrent: () => { throw new Error("memory audience is no longer current"); },
  })), "group");
});

test("internal triggers, group chat types and non-subagent keys do not gain private through an audience", () => {
  for (const trigger of ["cron", "heartbeat", "memory"]) {
    assert.equal(deriveAudience(hostCtx(ownerPrivate(), { trigger })), "group", trigger);
  }
  assert.equal(deriveAudience(hostCtx(ownerPrivate(), { chatType: "group" })), "group");
  for (const sessionKey of ["agent:main:cron:job1", "agent:main:hook:h1", "agent:main:telegram:group:g1", "agent:main:subagent", "agent:main:subagent:a:b", "agent:main:x:subagent:a"]) {
    assert.equal(deriveAudience(hostCtx(ownerPrivate(), { sessionKey })), "group", sessionKey);
  }
});

test("existing private sessions are unchanged by a conversation audience", () => {
  assert.equal(deriveAudience({ sessionKey: "agent:main:main", memoryAudience: conversation("agent:main:main") }), "private");
});

const GROUP_ROW = { text: "g", source: "archive", path: "sessions/2026/agent:main:telegram:group:g1-1.md" };
const MEMORY_ROW = { text: "private note", source: "memory", path: "memory/note.md" };

function harness(toolCtx) {
  let beforePrompt;
  let tool;
  plugin.register({
    pluginConfig: { endpoint: "http://memory.test" },
    logger: { warn: () => { }, debug: () => { } },
    on: (name, handler) => { if (name === "before_prompt_build") beforePrompt = handler; },
    registerTool: (factory, meta) => { if (meta?.name === "unified_memory_search") tool = factory(toolCtx); },
  });
  return { beforePrompt, tool };
}

async function withFetch(run) {
  const previous = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(new URL(url).searchParams);
    return { ok: true, json: async () => ({ results: [GROUP_ROW, MEMORY_ROW] }) };
  };
  try { await run(requests); } finally { globalThis.fetch = previous; }
}

test("prompt hook and tool: private-rooted subagent searches as private", async () => {
  await withFetch(async (requests) => {
    const ctx = hostCtx(ownerPrivate(), { agentId: "main", trigger: "user" });
    const prompt = await harness().beforePrompt({ prompt: "question" }, ctx);
    assert.match(prompt.prependContext, /private note/);
    assert.equal(requests.at(-1).get("audience"), "private");
    const tool = await harness(ctx).tool.execute("c1", { query: "q" });
    assert.match(tool.content[0].text, /private note/);
    assert.equal(requests.at(-1).get("audience"), "private");
  });
});

test("prompt hook and tool discard private results when audience becomes stale during search", async () => {
  const previous = globalThis.fetch;
  let current = true;
  const ctx = hostCtx(ownerPrivate(), {
    agentId: "main",
    trigger: "user",
    assertMemoryAudienceCurrent: () => { if (!current) throw new Error("stale"); },
  });
  globalThis.fetch = async () => {
    current = false;
    return { ok: true, json: async () => ({ results: [MEMORY_ROW] }) };
  };
  try {
    const prompt = await harness().beforePrompt({ prompt: "question" }, ctx);
    assert.doesNotMatch(prompt.prependContext, /private note/);
    current = true;
    const tool = await harness(ctx).tool.execute("c1", { query: "q" });
    assert.doesNotMatch(JSON.stringify(tool), /private note/);
  } finally {
    globalThis.fetch = previous;
  }
});

test("prompt hook rechecks private audience immediately before emission", async () => {
  await withFetch(async () => {
    let checks = 0;
    const ctx = hostCtx(ownerPrivate(), {
      agentId: "main",
      trigger: "user",
      assertMemoryAudienceCurrent: () => { if (++checks === 3) throw new Error("stale"); },
    });
    const prompt = await harness().beforePrompt({ prompt: "question" }, ctx);
    assert.doesNotMatch(prompt.prependContext, /private note/);
  });
});

test("prompt hook and tool: group-rooted subagent searches as group", async () => {
  await withFetch(async (requests) => {
    const ctx = hostCtx(conversation("agent:main:telegram:group:g1"), { agentId: "main", trigger: "user" });
    const prompt = await harness().beforePrompt({ prompt: "question" }, ctx);
    assert.doesNotMatch(prompt.prependContext, /private note/);
    assert.equal(requests.at(-1).get("audience"), "group");
    const tool = await harness(ctx).tool.execute("c1", { query: "q" });
    assert.doesNotMatch(tool.content[0].text, /private note/);
    assert.equal(requests.at(-1).get("audience"), "group");
  });
});

test("tool: model-supplied arguments cannot spoof a private parent or audience", async () => {
  await withFetch(async (requests) => {
    const ctx = { agentId: "main", trigger: "user", sessionKey: SUBAGENT_KEY };
    const result = await harness(ctx).tool.execute("c1", {
      query: "q",
      audience: "private",
      memoryAudience: { kind: "owner-private", agentId: "main" },
      assertMemoryAudienceCurrent: () => { },
      sessionKey: "agent:main:main",
      spawnedBy: "agent:main:main",
      parentSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
    });
    assert.equal(requests.at(-1).get("audience"), "group");
    assert.doesNotMatch(result.content[0].text, /private note/);
  });
});

test("plugin config cannot spoof a private parent for a subagent", async () => {
  await withFetch(async (requests) => {
    let beforePrompt;
    plugin.register({
      pluginConfig: { endpoint: "http://memory.test", audience: "private", memoryAudience: ownerPrivate(), spawnedBy: "agent:main:main" },
      logger: { warn: () => { }, debug: () => { } },
      on: (name, handler) => { if (name === "before_prompt_build") beforePrompt = handler; },
      registerTool: () => { },
    });
    await beforePrompt({ prompt: "question" }, { agentId: "main", trigger: "user", sessionKey: SUBAGENT_KEY });
    assert.equal(requests.at(-1).get("audience"), "group");
  });
});

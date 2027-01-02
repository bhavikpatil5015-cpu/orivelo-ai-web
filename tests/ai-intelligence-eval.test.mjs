import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

import {
  assessEvidenceSufficiency,
  chunkDocument,
  computeBm25Scores,
  cosineSimilarity,
  isNearDuplicate,
  reciprocalRankFusion,
  selectRelevantDocumentChunks,
} from "../src/lib/retrieval.ts";
import { containsPotentialSecret, formatMemoriesForPrompt, retrieveRelevantMemories } from "../src/lib/memory.ts";
import { routeInternalCapabilities } from "../src/lib/internal-router.ts";
import { buildOriveloSystemPrompt } from "../src/lib/system-context.ts";
import { context } from "../src/server/intelligence.ts";
import { classifyAgentToolIntent } from "../src/server/agent-loop.ts";
import { analyzeCodeStatic } from "../src/server/coding-intelligence.ts";
import { verify } from "../src/server/verification.ts";
import { deduplicateEvidence } from "../src/server/research.ts";
import { UniversalToolEngine } from "../src/server/tool-engine.ts";
import { registerBuiltinTools } from "../src/server/builtin-tools.ts";
import { createMcpServer, resetMcpStoreForTests, updateMcpServer } from "../src/server/mcp-store.ts";
import { runWorkersAiEmbedding, setWorkersAiBindingForTests } from "../src/server/workers-ai.ts";

test("chunkDocument and selectRelevantDocumentChunks retrieve deep relevant sections", () => {
  const longDoc = [
    "# Overview\n" + "General history and company milestones without technical details. ".repeat(80),
    "# Operations\n" + "Quarterly budget reviews and logistics schedules. ".repeat(80),
    "# Key Rotation\nSECRET_TOKEN_ROTATION_INTERVAL is 90 days using HKDF-SHA-256 and AES-256-GCM envelopes.",
  ].join("\n\n");

  const chunks = chunkDocument(longDoc, { maxChunkChars: 900, overlapChars: 100 });
  assert.ok(chunks.length >= 3);
  const selected = selectRelevantDocumentChunks(
    longDoc,
    "HKDF-SHA-256 secret token rotation interval",
    { maxChars: 2400 },
  );
  assert.ok(selected.truncated);
  assert.ok(selected.text.includes("SECRET_TOKEN_ROTATION_INTERVAL"));
  assert.equal(selected.selectedChunks[0]?.heading, "Overview");
});

test("BM25, cosineSimilarity, and reciprocalRankFusion fuse lexical + semantic ranks", () => {
  const docs = [
    "Cloudflare Workers edge runtime with OpenNext adapter",
    "PostgreSQL Supabase row level security policies",
    "React markdown streaming syntax highlighter",
  ];
  const bm25 = computeBm25Scores("Supabase row level security", docs);
  assert.ok(bm25[1] > bm25[0] && bm25[1] > bm25[2]);

  assert.equal(Math.round(cosineSimilarity([1, 0, 0], [1, 0, 0]) * 1000) / 1000, 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0);

  const fused = reciprocalRankFusion([
    { ids: ["a", "b", "c"], weight: 1 },
    { ids: ["b", "a", "d"], weight: 1.2 },
  ]);
  assert.ok((fused.get("b") ?? 0) > (fused.get("a") ?? 0));
  assert.ok((fused.get("a") ?? 0) > (fused.get("c") ?? 0));
});

test("retrieveRelevantMemories suppresses near-duplicates, supports hybrid embeddings, and expands secret guard", () => {
  const now = new Date().toISOString();
  const memories = [
    {
      id: "m1",
      userId: "u1",
      kind: "project",
      content: "Database uses PostgreSQL with Supabase RLS enabled on user_memories.",
      tags: ["database"],
      importance: 4,
      source: "user",
      createdAt: now,
      updatedAt: now,
      embedding: [0.1, 0.9, 0.0],
    },
    {
      id: "m1-dup",
      userId: "u1",
      kind: "project",
      content: "Our database runs PostgreSQL with Supabase RLS enabled on user_memories table.",
      tags: ["db"],
      importance: 3,
      source: "user",
      createdAt: now,
      updatedAt: now,
      embedding: [0.1, 0.9, 0.0],
    },
    {
      id: "m2",
      userId: "u1",
      kind: "fact",
      content: "Semantic lookup test memory for vector fusion ranking.",
      tags: [],
      importance: 3,
      source: "user",
      createdAt: now,
      updatedAt: now,
      embedding: [0.95, 0.05, 0.0],
    },
  ];

  const hits = retrieveRelevantMemories(memories, "PostgreSQL Supabase RLS", { maxItems: 5 });
  const ids = hits.map((h) => h.id);
  assert.ok(ids.includes("m1"));
  assert.ok(!ids.includes("m1-dup"), "near-duplicate memory should be suppressed");

  const semHits = retrieveRelevantMemories(memories, "unrelated xyz", {
    maxItems: 3,
    queryEmbedding: [1, 0, 0],
  });
  assert.equal(semHits[0]?.id, "m2");

  assert.equal(containsPotentialSecret("password=supersecretvalue123"), true);
  assert.equal(containsPotentialSecret("github_pat_11ABCDEF01234567890123"), true);
  assert.equal(containsPotentialSecret("AIzaSyA123456789012345678901234567890"), true);
  const formatted = formatMemoriesForPrompt([
    ...memories,
    {
      id: "m-sec",
      userId: "u1",
      kind: "fact",
      content: "client_secret=very_secret_value_abc",
      tags: [],
      importance: 5,
      source: "user",
      createdAt: now,
      updatedAt: now,
    },
  ]);
  assert.ok(!formatted.includes("very_secret_value_abc"));
});

test("multilingual internal routing, dynamic modelLabel, and context near-dedup", () => {
  assert.ok(
    routeInternalCapabilities("is code ka galti dhundo aur theek karo").skills.some(
      (s) => s.id === "debugging",
    ),
  );
  assert.ok(
    routeInternalCapabilities("इस कोड में त्रुटि सुधारो").skills.some(
      (s) => s.id === "debugging",
    ),
  );
  assert.ok(
    routeInternalCapabilities("is app ka architecture review karo").skills.some(
      (s) => s.id === "code_review",
    ),
  );
  assert.ok(
    routeInternalCapabilities("créer un plan étape par étape pour la migration").skills.some(
      (s) => s.id === "planning",
    ),
  );
  assert.ok(
    routeInternalCapabilities("behebe diesen fehler im server").skills.some(
      (s) => s.id === "debugging",
    ),
  );
  assert.equal(routeInternalCapabilities("namaste bhai").kind, "simple");

  const prompt = buildOriveloSystemPrompt({
    mode: "assistant",
    prompt: "hello",
    modelLabel: "Custom Model X",
    tools: { tavilyConfigured: false, browserEnabled: false },
  });
  assert.ok(prompt.includes("Custom Model X"));
  assert.ok(!prompt.includes("Qwen 3.8 27B"));

  const turns = [
    { role: "user", content: "Billing endpoint latency must stay under 200ms at p95." },
    { role: "user", content: "Reminder: billing endpoint latency must stay under 200ms at p95!" },
    ...Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Filler discussion ${i} about weather and schedules. `.repeat(4),
    })),
    { role: "user", content: "What was the billing latency target?" },
  ];
  const packed = context(turns, 1600, "billing latency target");
  const billingCount = packed.filter(
    (t) =>
      t.role === "user" &&
      !t.content.startsWith("Earlier conversation context") &&
      /billing endpoint/i.test(t.content),
  ).length;
  assert.equal(billingCount, 1);
});

test("tool relevance ranking, MCP URL origin credential clear, and agent loop gating", async () => {
  const engine = new UniversalToolEngine();
  registerBuiltinTools(engine, { tavilyConfigured: true, browserEnabled: false });
  for (let i = 1; i <= 18; i++) {
    engine.register({
      descriptor: {
        name: `mcp.crm.lookup_${i}`,
        title: `CRM Lookup ${i}`,
        description: `Look up invoice records in CRM partition ${i}.`,
        source: "mcp",
        capabilities: ["external", "network"],
        riskLevel: "low",
        defaultPermission: "allow",
        inputSchema: { type: "object", properties: {} },
        idempotent: true,
        timeoutMs: 5000,
        maxRetries: 0,
        available: true,
        executesCode: false,
      },
      handler: async () => ({ data: {}, summary: "ok", verified: true }),
    });
  }
  const top16 = engine.selectRelevant("analyze typescript code for SQL injection bugs", { limit: 16 });
  assert.equal(top16.length, 16);
  assert.equal(top16[0]?.name, "code.analyze");

  const unrelated = classifyAgentToolIntent({
    kind: "agent",
    prompt: "What is the time complexity of merge sort?",
    structured: false,
    hasExternalTools: true,
    externalToolNames: ["mcp.crm.lookup_1"],
    hasFiles: false,
  });
  assert.equal(unrelated.shouldLoop, false);

  const related = classifyAgentToolIntent({
    kind: "agent",
    prompt: "Look up invoice 42 in CRM",
    structured: false,
    hasExternalTools: true,
    externalToolNames: ["mcp.crm.lookup_1"],
    hasFiles: false,
  });
  assert.equal(related.shouldLoop, true);

  resetMcpStoreForTests();
  const prevSecret = process.env.ORIVELO_VAULT_KEY;
  process.env.ORIVELO_VAULT_KEY = "test-vault-key-32-chars-minimum-value!!";
  try {
    const created = await createMcpServer("u-mcp", {
      name: "Docs MCP",
      url: "https://one.example.com/rpc",
      transport: "remote-http",
      authType: "bearer",
      authToken: "secret-bearer-token-value",
      defaultPermission: "ask",
      toolPermissions: {},
      enabled: true,
    });
    assert.equal(created.server.hasSecret, true);
    const updated = await updateMcpServer("u-mcp", {
      id: created.server.id,
      url: "https://two.example.com/rpc",
    });
    assert.equal(updated.hasSecret, false, "changing origin must clear stored credentials");
    assert.equal(updated.healthStatus, "auth_required");
  } finally {
    if (prevSecret === undefined) delete process.env.ORIVELO_VAULT_KEY;
    else process.env.ORIVELO_VAULT_KEY = prevSecret;
    resetMcpStoreForTests();
  }
});

test("coding static analysis, verification URL/tool guards, CRAG & near-dup research", () => {
  const tsWithSql = `
    export async function getUser(db: { query: (sql: string) => Promise<unknown> }, id: string) {
      const sql = "SELECT * FROM users WHERE id = '" + id + "'";
      try {
        return await db.query(sql);
      } catch (e) {}
      return eval("1+1");
    }
  `;
  const analysis = analyzeCodeStatic(tsWithSql);
  assert.equal(analysis.language, "typescript");
  assert.ok(analysis.findings.some((f) => /eval/i.test(f.message)));
  assert.ok(analysis.findings.some((f) => /empty catch/i.test(f.message)));
  assert.ok(analysis.findings.some((f) => /sql/i.test(f.message) && f.severity === "critical"));

  // Read-only MCP tool must NOT permit claiming file/DB edits.
  assert.throws(() =>
    verify("I edited the files in your repository and updated the database.", false, undefined, {
      verifiedTools: ["mcp.docs_server.search_docs"],
    }),
  );
  // Fabricated URL rejected; grounded URL allowed.
  assert.throws(() =>
    verify("See [Guide](https://fabricated.example/fake).", false, undefined, {
      allowSearchMentions: true,
      allowedUrls: new Set(["https://official.example/docs"]),
    }),
  );
  assert.doesNotThrow(() =>
    verify("See [Guide](https://official.example/docs).", false, undefined, {
      allowSearchMentions: true,
      allowedUrls: new Set(["https://official.example/docs"]),
    }),
  );

  // Near-duplicate repost collapsed by deduplicateEvidence.
  const evA = {
    url: "https://alpha.example.org/post",
    title: "Post",
    text: "Alpha release guide for Orivelo AI hybrid retrieval pipeline using Reciprocal Rank Fusion and BM25 scoring with strict user isolation guarantees in production.",
  };
  const evB = {
    url: "https://beta.example.org/repost",
    title: "Post Repost",
    text: "Breaking headline! Alpha release guide for Orivelo AI hybrid retrieval pipeline using Reciprocal Rank Fusion and BM25 scoring with strict user isolation guarantees in production.",
  };
  assert.equal(isNearDuplicate(evA.text, evB.text, 0.72), true);
  assert.equal(deduplicateEvidence([evA, evB]).length, 1);

  const lowCov = assessEvidenceSufficiency("PostgreSQL pgvector HNSW cosine distance", [
    { url: "https://example.com/1", text: "Best recipes for chocolate chip cookies and sourdough bread." },
  ]);
  assert.equal(lowCov.status, "insufficient");
  assert.ok(lowCov.refinedQueryHint);
});

test("document.generate CSV handles [null] safely without crashing", async () => {
  const engine = new UniversalToolEngine();
  registerBuiltinTools(engine);
  const res = await engine.executeOne(
    {
      callId: "c-csv",
      toolName: "document.generate",
      args: {
        name: "null-test.csv",
        format: "csv",
        content: "[null]",
      },
    },
    { userId: "u-csv", taskId: "t-csv", signal: new AbortController().signal },
  );
  assert.equal(res.status, "ok");
});

test("runWorkersAiEmbedding fails gracefully when binding is absent", async () => {
  setWorkersAiBindingForTests(null);
  try {
    const out = await runWorkersAiEmbedding(["hello world"]);
    assert.equal(out, null);
  } finally {
    setWorkersAiBindingForTests(undefined);
  }
});

test("adaptive RAG PostgreSQL migration enforces user isolation, FTS RPCs & idempotency", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin bypassrls;
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
    `);
    const agentSql = await readFile(
      new URL("../supabase/migrations/20261231120000_agent_platform_tables.sql", import.meta.url),
      "utf8",
    );
    const ragSql = await readFile(
      new URL("../supabase/migrations/20270102120000_adaptive_rag_hybrid_retrieval.sql", import.meta.url),
      "utf8",
    );
    await db.exec(agentSql);
    await db.exec(ragSql);
    // Verify idempotency by re-applying.
    await db.exec(ragSql);

    const userA = "11111111-1111-4111-8111-111111111111";
    const userB = "22222222-2222-4222-8222-222222222222";
    await db.query("insert into auth.users (id) values ($1), ($2)", [userA, userB]);
    await db.query(
      `insert into public.user_memories (user_id, kind, content, tags, importance, source)
       values ($1, 'project', 'Supabase pgvector hybrid retrieval design', array['rag'], 4, 'user'),
              ($2, 'project', 'Private secret memory about sourdough starter', array['food'], 4, 'user')`,
      [userA, userB],
    );
    await db.query(
      `insert into public.rag_chunks (user_id, source_kind, source_id, chunk_index, heading, content, content_sha256)
       values ($1, 'attachment', 'doc-1', 0, 'Security', 'HKDF-SHA-256 key rotation every 90 days', repeat('a', 64)),
              ($2, 'attachment', 'doc-2', 0, 'Private', 'HKDF-SHA-256 owned by user B only', repeat('b', 64))`,
      [userA, userB],
    );

    // Service-role FTS RPCs isolate strictly by p_user_id.
    const memHits = await db.query(
      "select user_id, content from public.hybrid_search_memories_fts($1, 'pgvector retrieval', 10)",
      [userA],
    );
    assert.equal(memHits.rows.length, 1);
    assert.equal(memHits.rows[0].user_id, userA);

    const chunkHits = await db.query(
      "select source_id, content from public.hybrid_search_rag_chunks_fts($1, 'HKDF key rotation', 'attachment', null, 10)",
      [userA],
    );
    assert.equal(chunkHits.rows.length, 1);
    assert.equal(chunkHits.rows[0].source_id, "doc-1");

    // Authenticated RLS: user A sees only user A's rag_chunks, cannot insert directly.
    await db.exec("set role authenticated");
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userA]);
    const ownChunks = await db.query("select source_id from public.rag_chunks");
    assert.equal(ownChunks.rows.length, 1);
    assert.equal(ownChunks.rows[0].source_id, "doc-1");
    await assert.rejects(() =>
      db.query(
        `insert into public.rag_chunks (user_id, source_kind, source_id, chunk_index, content, content_sha256)
         values ($1, 'note', 'x', 0, 'forged', repeat('c', 64))`,
        [userA],
      ),
    );
    // Authenticated cannot execute service_role-only FTS RPCs.
    await assert.rejects(() =>
      db.query("select * from public.hybrid_search_rag_chunks_fts($1, 'HKDF', null, null, 5)", [userA]),
    );
  } finally {
    await db.close();
  }
});

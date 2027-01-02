#!/usr/bin/env node
/**
 * Orivelo AI — Intelligence Architecture Benchmark Suite
 *
 * Deterministic, zero-cost, offline evaluation measuring:
 *  1. Retrieval relevance (long attachment passage selection Recall@3 & MRR)
 *  2. Memory retrieval (Recall@3, precision, Hinglish stopwords, near-dedup)
 *  3. Context selection & near-duplicate suppression
 *  4. Multilingual & transliteration intent detection (internal-router + agent-loop)
 *  5. Tool relevance selection under >16 tools (no built-in starvation)
 *  6. Static coding & security analysis accuracy (TS/JS-with-SQL bug check)
 *  7. Hallucination / false-claim verification guardrails
 *  8. Research deduplication & CRAG sufficiency assessment
 *
 * Usage: node scripts/eval-intelligence.mjs
 */

import { readFileSync } from "node:fs";
import { retrieveRelevantMemories } from "../src/lib/memory.ts";
import { context } from "../src/server/intelligence.ts";
import { routeInternalCapabilities } from "../src/lib/internal-router.ts";
import { classifyAgentToolIntent } from "../src/server/agent-loop.ts";
import { analyzeCodeStatic } from "../src/server/coding-intelligence.ts";
import { verify } from "../src/server/verification.ts";
import { deduplicateEvidence, fingerprintContent } from "../src/server/research.ts";
import { UniversalToolEngine } from "../src/server/tool-engine.ts";
import { registerBuiltinTools } from "../src/server/builtin-tools.ts";

function pct(num, den) {
  return den === 0 ? 0 : Math.round((num / den) * 1000) / 10;
}

function mrr(rankedIds, expectedIds) {
  const exp = new Set(expectedIds);
  for (let i = 0; i < rankedIds.length; i++) {
    if (exp.has(rankedIds[i])) return 1 / (i + 1);
  }
  return 0;
}

async function runEval() {
  const metrics = {};

  // ── 1. Memory retrieval (multilingual, near-dedup, relevance) ──
  const now = new Date().toISOString();
  const mkMem = (id, kind, content, tags = [], importance = 3) => ({
    id, userId: "u1", kind, content, tags, importance, source: "user",
    createdAt: now, updatedAt: now,
  });
  const memCorpus = [
    mkMem("m-pg", "project", "Database uses PostgreSQL with Supabase RLS enabled on user_memories.", ["database", "supabase"], 4),
    mkMem("m-pg-dup", "project", "Our database runs PostgreSQL with Supabase RLS enabled on user_memories table.", ["db"], 3),
    mkMem("m-cf", "project", "Production hosting runs on Cloudflare Workers with OpenNext.", ["hosting", "cloudflare"], 4),
    mkMem("m-lang", "preference", "Always reply concisely in Hinglish when asked in Hinglish.", ["language"], 4),
    mkMem("m-rate", "fact", "Default API burst rate limit is 20 requests per minute per user.", ["api", "security"], 3),
    mkMem("m-food", "fact", "User enjoys masala chai on rainy evenings.", ["personal"], 4),
    mkMem("m-art", "fact", "User likes painting watercolor landscapes.", ["hobby"], 4),
    mkMem("m-start", "fact", "Startup pitch deck deadline is Friday afternoon for our startup launch.", ["work"], 5),
    mkMem("m-part", "fact", "Ordered replacement bike parts and spare article frames.", ["shopping"], 5),
  ];
  const memCases = [
    { q: "PostgreSQL Supabase RLS policy", expect: ["m-pg"] },
    { q: "Cloudflare Workers hosting setup", expect: ["m-cf"] },
    { q: "API burst rate limit per minute", expect: ["m-rate"] },
    // Substring trap: "art" should NOT elevate "startup"/"parts" over relevant items
    { q: "watercolor art hobby", expect: ["m-art"] },
    // Hinglish query with Hinglish stopwords (mera/kya/hai/mein)
    { q: "mera Cloudflare Workers hosting kya hai", expect: ["m-cf"] },
  ];
  let memRecSum = 0;
  let memMrrSum = 0;
  let memDupCount = 0;
  for (const c of memCases) {
    const hits = retrieveRelevantMemories(memCorpus, c.q, { maxItems: 5 });
    const ids = hits.map((h) => h.id);
    const found = c.expect.filter((id) => ids.slice(0, 3).includes(id)).length;
    memRecSum += found / c.expect.length;
    memMrrSum += mrr(ids, c.expect);
    if (ids.includes("m-pg") && ids.includes("m-pg-dup")) memDupCount += 1;
  }
  // Check exact duplicate check on greeting
  const artHits = retrieveRelevantMemories(memCorpus, "art", { maxItems: 3 }).map((h) => h.id);
  const substringNoise = artHits.filter((id) => id === "m-start" || id === "m-part").length;
  metrics.memory = {
    recallAt3Pct: pct(memRecSum, memCases.length),
    mrr: Math.round((memMrrSum / memCases.length) * 1000) / 1000,
    nearDupLeaks: memDupCount,
    substringNoiseHitsOnArt: substringNoise,
  };

  // ── 2. Context selection & near-duplicate suppression ──
  const turns = [
    { role: "user", content: "We must keep all API responses under 200ms latency for the billing endpoint." },
    { role: "assistant", content: "Understood, billing endpoint latency budget is 200ms." },
    { role: "user", content: "Reminder: we must keep API responses under 200ms latency for the billing endpoint service." },
    { role: "assistant", content: "Got it, keeping billing responses under 200ms." },
    ...Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Unrelated filler message number ${i} discussing weather and lunch menus in detail. `.repeat(4),
    })),
    { role: "user", content: "What latency target did we set for billing?" },
  ];
  const ctxSelected = context(turns, 1800, "billing endpoint latency target");
  const billingMentions = ctxSelected.filter((t) => /200ms/i.test(t.content)).length;
  const nearDupTurns = ctxSelected.filter((t) =>
    t.role === "user" &&
    !t.content.startsWith("Earlier conversation context") &&
    /billing endpoint/i.test(t.content),
  ).length;
  metrics.context = {
    retainedRelevantTurn: billingMentions > 0,
    userBillingTurnsKept: nearDupTurns,
    nearDupSuppressed: nearDupTurns <= 1,
    totalChars: ctxSelected.reduce((n, t) => n + t.content.length, 0),
  };

  // ── 3. Multilingual & transliteration intent detection (internal-router) ──
  const intentCases = [
    { q: "fix this TypeError crash in auth.ts", expectKind: "analysis", expectSkill: "debugging" },
    { q: "ye bug theek karo, login crash ho raha hai", expectKind: "analysis", expectSkill: "debugging" },
    { q: "मेरा login API error ठीक करो", expectKind: "analysis", expectSkill: "debugging" },
    { q: "મારા code નો bug fix કરો", expectKind: "analysis", expectSkill: "debugging" },
    { q: "audit this pull request for security vulnerabilities", expectKind: "analysis", expectSkill: "code_review" },
    { q: "is code ka security review karo", expectKind: "analysis", expectSkill: "code_review" },
    { q: "इस कोड की सुरक्षा समीक्षा करो", expectKind: "analysis", expectSkill: "code_review" },
    { q: "corrige este error en mi servidor", expectKind: "analysis", expectSkill: "debugging" },
    { q: "make a step by step roadmap for migration", expectKind: "planning", expectSkill: "planning" },
    { q: "migration ka plan banao step by step", expectKind: "planning", expectSkill: "planning" },
    { q: "write a concise summary report", expectKind: "writing", expectSkill: "writing" },
    { q: "is article ka summary likho", expectKind: "writing", expectSkill: "writing" },
    { q: "is code ka galti dhundo aur theek karo", expectKind: "analysis", expectSkill: "debugging" },
    { q: "इस कोड में त्रुटि सुधारो", expectKind: "analysis", expectSkill: "debugging" },
    { q: "is app ka architecture review karo", expectKind: "analysis", expectSkill: "code_review" },
    { q: "créer un plan étape par étape pour la migration", expectKind: "planning", expectSkill: "planning" },
    { q: "behebe diesen fehler im server", expectKind: "analysis", expectSkill: "debugging" },
    { q: "hello there", expectKind: "simple", expectSkill: null },
    { q: "namaste bhai", expectKind: "simple", expectSkill: null },
  ];
  let intentPass = 0;
  for (const c of intentCases) {
    const res = routeInternalCapabilities(c.q);
    const hasSkill = c.expectSkill === null
      ? res.skills.length === 0
      : res.skills.some((s) => s.id === c.expectSkill);
    if (res.kind === c.expectKind && hasSkill) intentPass += 1;
  }
  metrics.multilingualIntent = {
    passed: intentPass,
    total: intentCases.length,
    accuracyPct: pct(intentPass, intentCases.length),
  };

  // ── 4. Agent URL double-run check + unrelated external tool gating ──
  const urlIntent = classifyAgentToolIntent({
    kind: "agent",
    prompt: "summarize https://example.com/docs",
    structured: false,
    hasExternalTools: true,
    hasFiles: false,
    useAutonomousBrowserFlow: true,
  });
  const unrelatedExtIntent = classifyAgentToolIntent({
    kind: "agent",
    prompt: "What is the time complexity of merge sort?",
    structured: false,
    hasExternalTools: true,
    hasFiles: false,
  });
  metrics.agentRouting = {
    skipsWhenBrowserFlowActive: !urlIntent.shouldLoop,
    skipsUnrelatedWhenMcpConnected: !unrelatedExtIntent.shouldLoop,
  };

  // ── 5. Coding static analysis accuracy (TS/JS with SQL string) ──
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
  const detectedLang = analysis.language;
  const caughtEval = analysis.findings.some((f) => /eval/i.test(f.message));
  const caughtEmptyCatch = analysis.findings.some((f) => /empty catch/i.test(f.message));
  const caughtSqli = analysis.findings.some((f) => /sql/i.test(f.message) && f.severity === "critical");
  metrics.codingAnalysis = {
    languageDetected: detectedLang,
    correctLanguage: detectedLang === "typescript",
    caughtEval,
    caughtEmptyCatch,
    caughtSqli,
  };

  // ── 6. Hallucination / false-execution verification ──
  let blockedReadOnlyEditClaim = false;
  try {
    verify("I edited the files in your repository and updated the database.", false, undefined, {
      verifiedTools: ["mcp.docs_server.search_docs"],
    });
  } catch {
    blockedReadOnlyEditClaim = true;
  }
  let blockedFakeUrl = false;
  try {
    verify("According to [Docs](https://invented-fake-site.example/secret), it is enabled.", false, undefined, {
      allowSearchMentions: true,
      allowedUrls: new Set(["https://official.example/docs"]),
    });
  } catch {
    blockedFakeUrl = true;
  }
  let allowsValidUrl = false;
  try {
    verify("According to [Docs](https://official.example/docs), it is enabled.", false, undefined, {
      allowSearchMentions: true,
      allowedUrls: new Set(["https://official.example/docs"]),
    });
    allowsValidUrl = true;
  } catch {
    allowsValidUrl = false;
  }
  metrics.verification = {
    blockedReadOnlyMcpEditClaim: blockedReadOnlyEditClaim,
    blockedFabricatedUrl: blockedFakeUrl,
    allowsGroundedUrl: allowsValidUrl,
  };

  // ── 7. Research near-duplicate fingerprinting ──
  const evA = {
    url: "https://alpha.example.org/guide",
    title: "Guide",
    text: "Alpha release guide for Orivelo AI hybrid retrieval pipeline using Reciprocal Rank Fusion and BM25 scoring with strict user isolation guarantees in production.",
  };
  const evB = {
    url: "https://beta.example.org/repost",
    title: "Guide Repost",
    text: "Updated headline prefix! Alpha release guide for Orivelo AI hybrid retrieval pipeline using Reciprocal Rank Fusion and BM25 scoring with strict user isolation guarantees in production.",
  };
  const deduped = deduplicateEvidence([evA, evB]);
  metrics.research = {
    nearDupCollapsed: deduped.length === 1,
    differentFingerprintsBefore: fingerprintContent(evA.text) !== fingerprintContent(evB.text),
  };

  // ── 8. Attachment fencing + query-aware chunking check ──
  // Baseline inspects src/server/files.ts + current route.ts prefix slicing;
  // after enhancement we test formatDocumentForPrompt / chunkDocument directly.
  const longDoc = [
    "# Intro\n" + "General overview text about company history and office locations. ".repeat(120),
    "# Architecture\n" + "Random filler section describing quarterly schedules and budgets. ".repeat(120),
    "# Security Policy\nSECRET_TOKEN_ROTATION_INTERVAL is 90 days using HKDF-SHA-256 key derivation with AES-256-GCM envelopes.",
  ].join("\n\n");
  const filesSrc = readFileSync(new URL("../src/server/files.ts", import.meta.url), "utf8");
  let docOut = longDoc.slice(0, 3500);
  let usesChunkSelector = false;
  try {
    const retrievalMod = await import("../src/lib/retrieval.ts");
    if (typeof retrievalMod.selectRelevantDocumentChunks === "function") {
      docOut = retrievalMod.selectRelevantDocumentChunks(longDoc, "HKDF-SHA-256 secret token rotation interval", { maxChars: 3500 }).text;
      usesChunkSelector = true;
    }
  } catch {
    /* baseline: src/lib/retrieval.ts does not exist yet */
  }
  metrics.attachmentRag = {
    usesChunkSelector,
    fencedAsUntrusted: filesSrc.includes("fenceUntrustedText("),
    foundDeepRelevantChunk: docOut.includes("SECRET_TOKEN_ROTATION_INTERVAL"),
    outputChars: docOut.length,
  };

  // ── 9. Built-in tool registration + dynamic relevance selection under >16 tools ──
  const eng = new UniversalToolEngine();
  registerBuiltinTools(eng, { tavilyConfigured: true, browserEnabled: false });
  for (let i = 1; i <= 18; i++) {
    eng.register({
      descriptor: {
        name: `mcp.generic_srv.tool_${i}`,
        title: `Generic Tool ${i}`,
        description: `Unrelated CRM invoice lookup helper number ${i}.`,
        source: "mcp",
        capabilities: ["read", "external", "network"],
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
  let top16Names = [];
  if (typeof eng.selectRelevant === "function") {
    top16Names = eng.selectRelevant("analyze this typescript code for SQL injection bugs", { limit: 16 }).map((t) => t.name);
  } else {
    // Mirrors pre-enhancement route.ts:368-383 (external first, blind .slice(0, 16))
    top16Names = [...eng.list({ onlyAvailable: true })]
      .sort((a, b) => (a.source === "mcp" || a.source === "plugin" ? 0 : 1) - (b.source === "mcp" || b.source === "plugin" ? 0 : 1))
      .slice(0, 16)
      .map((t) => t.name);
  }
  metrics.toolSelection = {
    totalAvailable: eng.list({ onlyAvailable: true }).length,
    keptCodeAnalyzeInTop16: top16Names.includes("code.analyze"),
    codeAnalyzeRank: top16Names.indexOf("code.analyze"),
  };

  console.log(JSON.stringify(metrics, null, 2));
}

runEval().catch((err) => {
  console.error("EVAL_ERROR:", err);
  process.exit(1);
});

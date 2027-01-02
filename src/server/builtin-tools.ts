/**
 * Orivelo AI — Built-In Tool Adapters for the Universal Tool Engine
 *
 * Wraps EXISTING verified server engines (research, browser-extract, browser-agent,
 * memory-store, coding-intelligence, artifact generation) with zero duplication.
 */

import { generateSafeCsv, compareDocuments, parseCsvRows } from "../lib/file-intelligence.ts";
import { analyzeCodeStatic } from "./coding-intelligence.ts";
import { extractWebpage } from "./browser-extract.ts";
import { runBrowserTask } from "./browser-agent.ts";
import { createUserMemory, searchUserMemories } from "./memory-store.ts";
import {
  cleanSearchQuery,
  computeEvidenceVerification,
  deduplicateEvidence,
  refineSearchQuery,
  search as tavilySearch,
} from "./research.ts";
import { Problem } from "./security.ts";
import { saveGeneratedArtifact } from "./tool-governance-store.ts";
import type { UniversalToolEngine } from "./tool-engine.ts";
import { fenceUntrustedText } from "./ssrf.ts";

export interface BuiltinToolOptions {
  tavilyConfigured?: boolean;
  browserEnabled?: boolean;
  searchQuotaCheck?: () => Promise<void>;
  searchQuotaRecord?: () => Promise<void>;
}

export function registerBuiltinTools(
  engine: UniversalToolEngine,
  options: BuiltinToolOptions = {},
): void {
  const tavilyConfigured = options.tavilyConfigured ?? Boolean(process.env.TAVILY_API_KEY?.trim());
  const browserEnabled = options.browserEnabled ?? process.env.ORIVELO_BROWSER_FREE === "1";

  engine.register({
    descriptor: {
      name: "web.search",
      title: "Web Search",
      description: "Search public web sources using Tavily and return deduplicated, authority-ranked excerpts.",
      source: "builtin",
      capabilities: ["read", "network"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 2, maxLength: 300 },
          maxResults: { type: "integer", minimum: 1, maximum: 6 },
        },
        required: ["query"],
        additionalProperties: false,
      },
      idempotent: true,
      timeoutMs: 15_000,
      maxRetries: 1,
      available: tavilyConfigured,
      unavailableReason: tavilyConfigured ? undefined : "TAVILY_API_KEY is not configured.",
      executesCode: false,
    },
    handler: async (args, ctx) => {
      if (options.searchQuotaCheck) await options.searchQuotaCheck();
      const cleanedQuery = cleanSearchQuery(String(args.query));
      const maxResults = typeof args.maxResults === "number" ? args.maxResults : 5;
      let rawHits;
      try {
        rawHits = await tavilySearch(cleanedQuery, ctx.signal, () => {}, false, { maxResults });
      } catch (err) {
        if (!ctx.signal.aborted && err instanceof Problem && err.status === 422) {
          const refined = refineSearchQuery(cleanedQuery);
          if (refined && refined.toLowerCase() !== cleanedQuery.toLowerCase()) {
            rawHits = await tavilySearch(refined, ctx.signal, () => {}, false, { maxResults });
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
      if (options.searchQuotaRecord) await options.searchQuotaRecord();
      const hits = deduplicateEvidence(rawHits);
      const verification = computeEvidenceVerification(hits);
      const compact = hits.map((h, i) => ({
        index: i + 1,
        title: h.title ?? h.url,
        url: h.url,
        excerpt: h.text.slice(0, 600),
      }));
      return {
        data: { results: compact, verification },
        fencedText: fenceUntrustedText(JSON.stringify({ results: compact, verification }, null, 2), "web.search", 4000),
        summary: `Found ${compact.length} web result(s) (${verification.corroborationLevel}).`,
        verified: compact.length > 0,
      };
    },
  });

  engine.register({
    descriptor: {
      name: "web.extract",
      title: "Webpage Extract",
      description: "Safely fetch and extract readable text from a public HTTPS webpage (SSRF-protected).",
      source: "builtin",
      capabilities: ["read", "network"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", minLength: 8, maxLength: 500 },
        },
        required: ["url"],
        additionalProperties: false,
      },
      idempotent: true,
      timeoutMs: 12_000,
      maxRetries: 1,
      available: true,
      executesCode: false,
    },
    handler: async (args, ctx) => {
      const page = await extractWebpage(String(args.url), { signal: ctx.signal });
      if (page.isError) {
        throw new Error(page.errorMessage ?? `HTTP ${page.status}`);
      }
      const data = {
        url: page.finalUrl,
        title: page.title,
        status: page.status,
        needsBrowser: page.needsBrowser,
        text: page.text.slice(0, 3200),
      };
      return {
        data,
        fencedText: fenceUntrustedText(`${page.title}\nURL: ${page.finalUrl}\n${page.text}`, "web.extract", 4000),
        summary: `Extracted ${page.text.length} chars from ${page.title || page.finalUrl}.`,
        verified: !page.isError && page.text.length > 0,
      };
    },
  });

  engine.register({
    descriptor: {
      name: "browser.task",
      title: "Autonomous Browser Task",
      description: "Run an interactive Cloudflare Browser Run session for JS-rendered sites and multi-page extraction.",
      source: "builtin",
      capabilities: ["read", "network", "browser"],
      riskLevel: "medium",
      defaultPermission: "allow",
      inputSchema: {
        type: "object",
        properties: {
          goal: { type: "string", minLength: 3, maxLength: 500 },
          url: { type: "string", minLength: 8, maxLength: 500 },
        },
        required: ["goal"],
        additionalProperties: false,
      },
      idempotent: false,
      timeoutMs: 35_000,
      maxRetries: 0,
      available: browserEnabled,
      unavailableReason: browserEnabled ? undefined : "ORIVELO_BROWSER_FREE is not enabled.",
      executesCode: false,
    },
    handler: async (args, ctx) => {
      const goal = String(args.goal);
      if (
        /[@`\n]|(?:password|secret|token|api[ _-]?key|bearer|cookie|credential|private key|sk-|eyJ\w+\.|tvly-|sb_secret_)/i.test(
          goal,
        )
      ) {
        throw new Problem(
          400,
          "For your security, do not share credentials, API keys, or passwords in browser prompts.",
        );
      }
      const run = await runBrowserTask({
        taskId: ctx.taskId,
        userId: ctx.userId,
        conversationId: ctx.conversationId ?? ctx.taskId,
        goal,
        startUrls: typeof args.url === "string" ? [args.url] : [],
        maxStepsPerTurn: 3,
        softDeadlineMs: 28_000,
        signal: ctx.signal,
        onProgress: () => {},
      });
      return {
        data: {
          status: run.task.status,
          outcomeKind: run.task.outcomeKind,
          evidenceCount: run.evidence.length,
          markdown: run.markdown,
        },
        fencedText: fenceUntrustedText(run.markdown, "browser.task", 4000),
        summary: `Browser task ${run.task.status} (${run.evidence.length} source(s)).`,
        verified: run.evidence.length > 0,
      };
    },
  });

  engine.register({
    descriptor: {
      name: "code.analyze",
      title: "Static Code Analyzer",
      description: "Run zero-execution static analysis (security checks, syntax balance, dependency extraction, cycle detection).",
      source: "builtin",
      capabilities: ["read", "analysis"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string", minLength: 1, maxLength: 120000 },
          filename: { type: "string", maxLength: 120 },
          language: { type: "string", maxLength: 40 },
        },
        required: ["code"],
        additionalProperties: false,
      },
      idempotent: true,
      timeoutMs: 5_000,
      maxRetries: 0,
      available: true,
      executesCode: false,
    },
    handler: async (args) => {
      const result = analyzeCodeStatic(String(args.code), {
        filename: typeof args.filename === "string" ? args.filename : undefined,
        language: typeof args.language === "string" ? args.language : undefined,
      });
      return {
        data: result,
        fencedText: fenceUntrustedText(JSON.stringify(result, null, 2), "code.analyze", 4000),
        summary: result.summary,
        verified: true,
      };
    },
  });

  engine.register({
    descriptor: {
      name: "document.compare",
      title: "Compare Documents",
      description: "Deterministically compare two text documents and report similarity ratio, additions, and removals.",
      source: "builtin",
      capabilities: ["read", "analysis", "file"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: {
        type: "object",
        properties: {
          nameA: { type: "string", minLength: 1, maxLength: 120 },
          textA: { type: "string", maxLength: 64000 },
          nameB: { type: "string", minLength: 1, maxLength: 120 },
          textB: { type: "string", maxLength: 64000 },
        },
        required: ["nameA", "textA", "nameB", "textB"],
        additionalProperties: false,
      },
      idempotent: true,
      timeoutMs: 5_000,
      maxRetries: 0,
      available: true,
      executesCode: false,
    },
    handler: async (args) => {
      const cmp = compareDocuments(
        { name: String(args.nameA), text: String(args.textA) },
        { name: String(args.nameB), text: String(args.textB) },
      );
      return {
        data: cmp,
        summary: `Similarity ${Math.round(cmp.similarityRatio * 100)}% (+${cmp.addedCount} / -${cmp.removedCount} lines).`,
        verified: true,
      };
    },
  });

  engine.register({
    descriptor: {
      name: "document.generate",
      title: "Generate Downloadable Document",
      description: "Create a secure downloadable Markdown, JSON, or formula-safe CSV artifact for the current user.",
      source: "builtin",
      capabilities: ["write", "document"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1, maxLength: 120 },
          format: { type: "string", enum: ["markdown", "json", "csv"] },
          content: { type: "string", maxLength: 262144 },
        },
        required: ["name", "format", "content"],
        additionalProperties: false,
      },
      idempotent: false,
      timeoutMs: 6_000,
      maxRetries: 0,
      available: true,
      executesCode: false,
    },
    handler: async (args, ctx) => {
      const fmt = String(args.format);
      let finalContent = String(args.content);
      let mimeType = "text/markdown; charset=utf-8";
      let truncatedNotice = false;
      if (fmt === "json") {
        mimeType = "application/json; charset=utf-8";
        let parsed: unknown;
        try {
          parsed = JSON.parse(finalContent);
        } catch (err) {
          throw new Error(
            `Invalid JSON content for document.generate: ${err instanceof Error ? err.message : "parse error"}`,
          );
        }
        finalContent = JSON.stringify(parsed, null, 2);
      } else if (fmt === "csv") {
        mimeType = "text/csv; charset=utf-8";
        const maybeJson = (() => {
          try {
            return JSON.parse(finalContent);
          } catch {
            return null;
          }
        })();
        if (
          Array.isArray(maybeJson) &&
          maybeJson.length > 0 &&
          maybeJson.every((r) => r !== null && typeof r === "object" && !Array.isArray(r))
        ) {
          const headerSet = new Set<string>();
          for (const row of maybeJson) {
            for (const k of Object.keys(row as Record<string, unknown>)) headerSet.add(k);
          }
          const headers = [...headerSet];
          const rows = maybeJson.map((r) =>
            headers.map((h) => (r as Record<string, unknown>)[h] as string | number | null),
          );
          finalContent = generateSafeCsv(headers, rows);
        } else {
          const parsedCsv = parseCsvRows(finalContent, 2000);
          truncatedNotice = parsedCsv.truncated;
          if (parsedCsv.headers.length > 0) {
            finalContent = generateSafeCsv(parsedCsv.headers, parsedCsv.rows);
          }
        }
      }
      const artifact = await saveGeneratedArtifact(ctx.userId, {
        taskId: ctx.taskId,
        name: String(args.name),
        mimeType,
        contentText: finalContent,
      });
      return {
        data: {
          artifactId: artifact.id,
          name: artifact.name,
          format: fmt,
          bytes: artifact.bytes,
          mimeType: artifact.mimeType,
          sha256: artifact.sha256,
          expiresAt: artifact.expiresAt ?? null,
          authenticatedDownload: true,
          ...(truncatedNotice ? { truncated: true, maxRows: 2000 } : {}),
        },
        summary: `Generated downloadable ${fmt.toUpperCase()} artifact "${artifact.name}" (${artifact.bytes} bytes)${truncatedNotice ? " [truncated at 2,000 rows]" : ""}.`,
        verified: true,
      };
    },
  });

  engine.register({
    descriptor: {
      name: "memory.search",
      title: "Search User Memory",
      description: "Retrieve relevant persistent memories owned by the current user.",
      source: "builtin",
      capabilities: ["read", "memory"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 300 },
          maxItems: { type: "integer", minimum: 1, maximum: 12 },
        },
        required: ["query"],
        additionalProperties: false,
      },
      idempotent: true,
      timeoutMs: 5_000,
      maxRetries: 0,
      available: true,
      executesCode: false,
    },
    handler: async (args, ctx) => {
      const hits = await searchUserMemories(ctx.userId, String(args.query), {
        maxItems: typeof args.maxItems === "number" ? args.maxItems : 6,
      });
      const compact = hits.map((h) => ({ id: h.id, kind: h.kind, content: h.content, tags: h.tags }));
      return {
        data: compact,
        summary: `Retrieved ${compact.length} memory item(s).`,
        verified: true,
      };
    },
  });

  engine.register({
    descriptor: {
      name: "memory.save",
      title: "Save User Memory",
      description: "Store a non-sensitive user preference, fact, decision, or project note.",
      source: "builtin",
      capabilities: ["write", "memory"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["fact", "preference", "project", "decision", "constraint"] },
          content: { type: "string", minLength: 2, maxLength: 1000 },
          importance: { type: "integer", minimum: 1, maximum: 5 },
        },
        required: ["content"],
        additionalProperties: false,
      },
      idempotent: false,
      timeoutMs: 5_000,
      maxRetries: 0,
      available: true,
      executesCode: false,
    },
    handler: async (args, ctx) => {
      const saved = await createUserMemory(ctx.userId, {
        kind: (args.kind as "fact") ?? "fact",
        content: String(args.content),
        importance: typeof args.importance === "number" ? args.importance : 3,
        source: "agent",
      });
      return {
        data: { id: saved.id, kind: saved.kind, content: saved.content },
        summary: `Saved ${saved.kind} memory.`,
        verified: true,
      };
    },
  });
}

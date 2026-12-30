import { z } from "zod";
import { bloodValidateText } from "@/lib/blood/runtime";
import { EDITOR_LIMITS } from "@/lib/editor/paths";
import { buildTemplateFiles } from "@/lib/editor/templates";
import { identity } from "@/server/auth";
import { saveEditorFileRecord, uuidSchema } from "@/server/editor";
import { deriveScopedAgentKey } from "@/server/pi-coding-runtime";
import { serverConfig } from "@/server/supabase-config";
import { finish, reserve } from "@/server/usage";
import {
  body,
  checkDistributedRateLimit,
  privateHeaders,
  Problem,
  route,
} from "@/server/security";

const runSchema = z.object({
  runId: z.string().uuid(),
  conversationId: z.string().min(1).max(128),
  projectId: z.string().uuid().optional(),
  prompt: z.string().trim().min(1).max(48_000),
  projectName: z.string().max(120).optional(),
  activeFilePath: z.string().max(240).optional(),
  projectSummary: z.string().max(2500).optional(),
});

function inferProjectFromPrompt(prompt: string): {
  name: string;
  template: "empty" | "typescript" | "python" | "web" | "sql-notes";
} {
  const lower = prompt.toLowerCase();
  const template: "empty" | "typescript" | "python" | "web" | "sql-notes" =
    /\b(?:html|css|web|website|webpage|landing|portfolio|calculator|todo|dashboard)\b/.test(lower)
      ? "web"
      : /\b(?:python|py|flask|fastapi|django)\b/.test(lower)
        ? "python"
        : /\b(?:sql|postgres|database|schema)\b/.test(lower)
          ? "sql-notes"
          : "typescript";
  const named = prompt.match(/\b(?:named|called|titled)\s+["'`]?([a-zA-Z0-9][a-zA-Z0-9 _-]{0,48})["'`]?/i);
  const rawName = named?.[1]
    ? named[1].trim()
    : prompt
        .replace(/^(?:please\s+)?(?:build|create|make|generate|develop|scaffold)\s+(?:a\s+|an\s+|me\s+a\s+)?(?:new\s+)?/i, "")
        .replace(/[^\w\s-]/g, " ")
        .trim()
        .split(/\s+/)
        .slice(0, 4)
        .join(" ");
  return {
    name: (rawName || "Orivelo Project").slice(0, 60),
    template,
  };
}

const cancelSchema = z.object({
  runId: z.string().uuid(),
  conversationId: z.string().min(1).max(128),
  projectId: z.string().uuid(),
});

interface CodingAgentNamespace {
  getByName(name: string): { fetch(req: Request): Promise<Response> };
}

async function resolveCodingAgentBinding(): Promise<CodingAgentNamespace | null> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const env = getCloudflareContext().env as { ORIVELO_CODING_AGENT?: unknown } | undefined;
    const ns = env?.ORIVELO_CODING_AGENT as CodingAgentNamespace | undefined;
    return ns && typeof ns.getByName === "function" ? ns : null;
  } catch {
    return null;
  }
}

export const GET = route(async (req) => {
  const { client, id } = await identity(req);
  const url = new URL(req.url);
  const conversationId = url.searchParams.get("conversationId")?.trim() ?? "";
  const projectId = url.searchParams.get("projectId")?.trim() ?? "";
  const runId = url.searchParams.get("runId")?.trim() || undefined;
  if (!conversationId || !uuidSchema.safeParse(projectId).success) {
    throw new Problem(400, "Provide valid conversationId and projectId.");
  }
  const { data: proj } = await client
    .from("editor_projects")
    .select("id")
    .eq("user_id", id)
    .eq("id", projectId)
    .maybeSingle();
  if (!proj) throw new Problem(404, "Project not found.");

  const ns = await resolveCodingAgentBinding();
  if (!ns) {
    return { available: false, runs: [] };
  }
  const key = await deriveScopedAgentKey({ userId: id, conversationId, projectId });
  const query = new URLSearchParams({ userId: id, conversationId, ...(runId ? { runId } : {}) });
  const res = await ns.getByName(key).fetch(new Request(`https://orivelo-internal.local/status?${query}`));
  if (!res.ok) throw new Problem(503, "Coding agent status unavailable.");
  return { available: true, ...((await res.json()) as Record<string, unknown>) };
});

export const POST = route(async (req) => {
  const { client, id } = await identity(req);
  const rl = await checkDistributedRateLimit("editor-coding-agent", id, 15, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many coding agent runs. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, runSchema, 160 * 1024);
  const check = bloodValidateText(input.prompt, 62_000, {
    rejectEmpty: true,
    rejectControlChars: true,
  });
  if (check.tooLarge) {
    throw new Problem(413, "Prompt exceeds the free-tier UTF-8 context limit.", {
      code: "prompt_too_large",
    });
  }
  if (check.empty || check.hasControlChars) {
    throw new Problem(400, "Prompt is empty or contains invalid characters.", {
      code: "invalid_prompt",
    });
  }

  const ns = await resolveCodingAgentBinding();
  if (!ns) {
    throw new Problem(503, "Durable Coding Agent binding is unavailable in this environment.", {
      code: "unconfigured",
    });
  }
  const cfg = serverConfig();
  const { data: sessionData } = await client.auth.getSession();
  const accessToken = sessionData.session?.access_token;
  if (!cfg || !accessToken || sessionData.session?.user?.id !== id) {
    throw new Problem(401, "Active authenticated session token required.", {
      code: "session_required",
    });
  }

  // Reserve `agent_tasks` row BEFORE invoking project creation / DO so
  // `usage_records(user_id, task_id)` FK and concurrency limits are always enforced.
  await reserve(id, input.runId, "agent");

  let reservedReleased = false;
  const finishOnce = async (status: "done" | "failed" | "cancelled") => {
    if (reservedReleased) return;
    reservedReleased = true;
    await finish(id, input.runId, status).catch(() => {});
  };

  try {
    // Resolve owned project, or atomically create at most ONE project keyed by runId.
    let projectId = input.projectId;
    let projectName = input.projectName ?? "";
    if (projectId) {
      const { data: proj } = await client
        .from("editor_projects")
        .select("id,name")
        .eq("user_id", id)
        .eq("id", projectId)
        .maybeSingle();
      if (!proj) throw new Problem(404, "Project not found.");
      projectName = projectName || String(proj.name ?? "");
    } else {
      const { data: existingIdem } = await client
        .from("editor_projects")
        .select("id,name")
        .eq("user_id", id)
        .filter("metadata->>idempotencyKey", "eq", input.runId)
        .limit(1)
        .maybeSingle();
      if (existingIdem?.id) {
        projectId = String(existingIdem.id);
        projectName = String(existingIdem.name ?? projectName);
      } else {
        const countRes = await client
          .from("editor_projects")
          .select("id", { count: "exact", head: true })
          .eq("user_id", id);
        if ((countRes.count ?? 0) >= EDITOR_LIMITS.MAX_PROJECTS_PER_USER) {
          throw new Problem(413, `Project limit (${EDITOR_LIMITS.MAX_PROJECTS_PER_USER}) reached.`, {
            code: "quota_exceeded",
          });
        }
        const inferred = inferProjectFromPrompt(input.prompt);
        const created = await client
          .from("editor_projects")
          .insert({
            user_id: id,
            name: input.projectName?.trim() || inferred.name,
            description: "Created by Orivelo Coding Agent",
            metadata: { idempotencyKey: input.runId },
          })
          .select("id,name")
          .single();
        if (created.error) {
          if (String((created.error as { code?: string }).code ?? "") === "23505") {
            const { data: winner } = await client
              .from("editor_projects")
              .select("id,name")
              .eq("user_id", id)
              .filter("metadata->>idempotencyKey", "eq", input.runId)
              .limit(1)
              .maybeSingle();
            if (!winner?.id) throw new Problem(409, "Concurrent project creation conflict.");
            projectId = String(winner.id);
            projectName = String(winner.name ?? inferred.name);
          } else {
            throw new Problem(503, "Could not create project for coding run.");
          }
        } else {
          projectId = String(created.data.id);
          projectName = String(created.data.name ?? inferred.name);
          const starter = buildTemplateFiles(inferred.template, projectName);
          for (const f of starter) {
            await saveEditorFileRecord(client, projectId, {
              path: f.path,
              kind: "file",
              content: f.content,
              language: f.language,
              summary: "Initial template",
            });
          }
        }
      }
    }

    const key = await deriveScopedAgentKey({
      userId: id,
      conversationId: input.conversationId,
      projectId,
    });
    const doRes = await ns.getByName(key).fetch(
      new Request("https://orivelo-internal.local/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-orivelo-supabase-token": accessToken,
        },
        body: JSON.stringify({
          runId: input.runId,
          userId: id,
          conversationId: input.conversationId,
          projectId,
          projectName,
          activeFilePath: input.activeFilePath,
          projectSummary: input.projectSummary,
          prompt: input.prompt,
          supabaseUrl: cfg.url,
          supabaseKey: cfg.key,
        }),
        signal: req.signal,
      }),
    );

    if (!doRes.ok || !doRes.body) {
      await finishOnce("failed");
      return new Response(doRes.body, {
        status: doRes.status,
        headers: {
          ...privateHeaders,
          "Content-Type": doRes.headers.get("content-type") ?? "application/json",
          "X-Orivelo-Project-Id": projectId,
        },
      });
    }

    // Track terminal SSE status so `agent_tasks` concurrency slots are ALWAYS released.
    const reader = doRes.body.getReader();
    const decoder = new TextDecoder();
    let tail = "";
    let finalStatus: "done" | "failed" | "cancelled" = "done";
    const wrappedStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            await finishOnce(req.signal.aborted ? "cancelled" : finalStatus);
            controller.close();
            return;
          }
          const chunkText = decoder.decode(value, { stream: true });
          const scan = tail + chunkText;
          if (scan.includes('"event":"task_cancelled"')) finalStatus = "cancelled";
          else if (scan.includes('"event":"task_failed"')) finalStatus = "failed";
          else if (scan.includes('"event":"task_completed"')) finalStatus = "done";
          tail = scan.slice(-256);
          controller.enqueue(value);
        } catch (err) {
          await finishOnce(req.signal.aborted ? "cancelled" : "failed");
          controller.error(err);
        }
      },
      async cancel() {
        await finishOnce("cancelled");
        await reader.cancel().catch(() => {});
      },
    });

    return new Response(wrappedStream, {
      status: doRes.status,
      headers: {
        ...privateHeaders,
        "Content-Type": doRes.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-store, no-transform",
        "X-Accel-Buffering": "no",
        "X-Orivelo-Project-Id": projectId,
      },
    });
  } catch (err) {
    await finishOnce(req.signal.aborted ? "cancelled" : "failed");
    throw err;
  }
});

export const DELETE = route(async (req) => {
  const { client, id } = await identity(req);
  const url = new URL(req.url);
  const ns = await resolveCodingAgentBinding();
  if (!ns) {
    return { ok: true, available: false };
  }
  if (url.searchParams.get("purge") === "1") {
    const conversationId = url.searchParams.get("conversationId")?.trim() ?? "";
    const projectId = url.searchParams.get("projectId")?.trim() ?? "";
    if (!conversationId || !uuidSchema.safeParse(projectId).success) {
      throw new Problem(400, "Provide valid conversationId and projectId.");
    }
    const { data: proj } = await client
      .from("editor_projects")
      .select("id")
      .eq("user_id", id)
      .eq("id", projectId)
      .maybeSingle();
    if (!proj) throw new Problem(404, "Project not found.");
    const key = await deriveScopedAgentKey({ userId: id, conversationId, projectId });
    const q = new URLSearchParams({ userId: id, conversationId });
    const res = await ns
      .getByName(key)
      .fetch(new Request(`https://orivelo-internal.local/purge?${q}`, { method: "DELETE" }));
    if (!res.ok) throw new Problem(503, "Could not purge coding agent session.");
    return res.json();
  }

  const input = await body(req, cancelSchema, 8 * 1024);
  const { data: proj } = await client
    .from("editor_projects")
    .select("id")
    .eq("user_id", id)
    .eq("id", input.projectId)
    .maybeSingle();
  if (!proj) throw new Problem(404, "Project not found.");

  const key = await deriveScopedAgentKey({
    userId: id,
    conversationId: input.conversationId,
    projectId: input.projectId,
  });
  const res = await ns.getByName(key).fetch(
    new Request("https://orivelo-internal.local/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: input.runId,
        userId: id,
        conversationId: input.conversationId,
        projectId: input.projectId,
      }),
    }),
  );
  if (!res.ok) throw new Problem(503, "Could not cancel coding agent run.");
  await finish(id, input.runId, "cancelled").catch(() => {});
  return res.json();
});

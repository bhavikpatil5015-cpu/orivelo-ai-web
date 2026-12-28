import { serverConfig } from "./supabase-config";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@supabase/supabase-js";
import { logDiagnosticEvent } from "./diagnostics";
import { Problem } from "./security";
let cachedDb: {
  url: string;
  key: string;
  client: SupabaseClient;
} | null = null;

export function database() {
  const config = serverConfig();
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!config || !key || config.local)
    throw new Problem(503, "Privileged backend configuration is unavailable.");
  if (cachedDb && cachedDb.url === config.url && cachedDb.key === key) {
    return cachedDb.client;
  }
  const client = createClient(config.url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  cachedDb = { url: config.url, key, client };
  return client;
}
export function checked<T>({ error, data }: { error: unknown; data: T }) {
  if (error) {
    const errObj =
      typeof error === "object" && error !== null
        ? (error as { code?: unknown; message?: unknown })
        : {};
    logDiagnosticEvent("error", {
      scope: "db",
      event: "query_failed",
      errorCode: typeof errObj.code === "string" ? errObj.code : null,
      errorCategory:
        typeof errObj.message === "string" ? errObj.message : "db_error",
    });
    throw new Problem(
      503,
      "Database operation failed. Check the web migration and retry.",
    );
  }
  return data;
}
export const tables = [
  "agent_tasks",
  "agent_execution_events",
  "dev_team_projects",
  "research_projects",
  "automation_workflows",
  "attachments",
  "usage_records",
] as const;
export async function rows(
  db: SupabaseClient,
  id: string,
  table: (typeof tables)[number],
  page: number,
) {
  return (
    checked(
      await db
        .from(table)
        .select("*")
        .eq("user_id", id)
        .order("created_at", { ascending: false })
        .order(
          table === "usage_records" || table === "agent_execution_events"
            ? "task_id"
            : "id",
        )
        .range(page * 49, page * 49 + 48),
    ) ?? []
  );
}

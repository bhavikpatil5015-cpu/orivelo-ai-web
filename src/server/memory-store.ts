/**
 * Orivelo AI — Persistent User Memory Store
 *
 * Strictly user-isolated memory CRUD backed by Supabase (`public.user_memories`)
 * with secret screening and safe isolate-memory fallback.
 */

import {
  containsPotentialSecret,
  retrieveRelevantMemories,
  type MemoryKind,
  type MemoryRecord,
} from "../lib/memory.ts";
import { Problem } from "./security.ts";

const MAX_MEMORIES_PER_USER = 200;
const MEM_STORE = new Map<string, MemoryRecord>();
let dbCooldownUntil = 0;

export function resetMemoryStoreForTests(): void {
  MEM_STORE.clear();
  dbCooldownUntil = 0;
}

function canUseSupabase(): boolean {
  return Boolean(process.env.SUPABASE_SECRET_KEY) && Date.now() >= dbCooldownUntil;
}

async function getDb() {
  const { database } = await import("./database.ts");
  return database();
}

function handleMissingTable(err: unknown): boolean {
  const obj = err && typeof err === "object" ? (err as { code?: string; message?: string }) : {};
  const missing =
    obj.code === "PGRST205" ||
    obj.code === "42P01" ||
    /relation .* does not exist|could not find the table/i.test(obj.message ?? "");
  if (missing) dbCooldownUntil = Date.now() + 5 * 60_000;
  return missing;
}

function rowToMemory(row: Record<string, unknown>): MemoryRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    kind: (row.kind as MemoryKind) ?? "fact",
    content: String(row.content),
    tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    importance: Number(row.importance ?? 3),
    source: (row.source as MemoryRecord["source"]) ?? "user",
    createdAt: String(row.created_at ?? new Date().toISOString()),
    updatedAt: String(row.updated_at ?? new Date().toISOString()),
  };
}

export async function listUserMemories(userId: string): Promise<MemoryRecord[]> {
  if (canUseSupabase()) {
    try {
      const { data, error } = await (await getDb())
        .from("user_memories")
        .select("*")
        .eq("user_id", userId)
        .order("updated_at", { ascending: false })
        .limit(MAX_MEMORIES_PER_USER);
      if (error) {
        if (!handleMissingTable(error)) throw new Problem(503, "Failed to load memories.");
      } else if (Array.isArray(data)) {
        return data.map((r) => rowToMemory(r as Record<string, unknown>));
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  const out: MemoryRecord[] = [];
  for (const m of MEM_STORE.values()) {
    if (m.userId === userId) out.push(m);
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function createUserMemory(
  userId: string,
  input: {
    kind: MemoryKind;
    content: string;
    tags?: string[];
    importance?: number;
    source?: MemoryRecord["source"];
  },
): Promise<MemoryRecord> {
  const clean = input.content.trim();
  if (containsPotentialSecret(clean)) {
    throw new Problem(400, "For security, credentials or secrets cannot be stored in memory.");
  }
  const existing = await listUserMemories(userId);
  if (existing.length >= MAX_MEMORIES_PER_USER) {
    throw new Problem(429, `Memory limit reached (${MAX_MEMORIES_PER_USER}). Delete older memories first.`);
  }
  const norm = clean.toLowerCase().replace(/\s+/g, " ");
  const dup = existing.find((m) => m.content.toLowerCase().replace(/\s+/g, " ") === norm);
  if (dup) return dup;

  const now = new Date().toISOString();
  const record: MemoryRecord = {
    id: crypto.randomUUID(),
    userId,
    kind: input.kind,
    content: clean.slice(0, 1000),
    tags: (input.tags ?? []).slice(0, 8),
    importance: Math.max(1, Math.min(5, input.importance ?? 3)),
    source: input.source ?? "user",
    createdAt: now,
    updatedAt: now,
  };

  if (canUseSupabase()) {
    try {
      const { data, error } = await (await getDb())
        .from("user_memories")
        .insert({
          id: record.id,
          user_id: userId,
          kind: record.kind,
          content: record.content,
          tags: record.tags,
          importance: record.importance,
          source: record.source,
          created_at: now,
          updated_at: now,
        })
        .select("*")
        .single();
      if (!error && data) return rowToMemory(data as Record<string, unknown>);
      if (error && !handleMissingTable(error)) {
        throw new Problem(503, "Failed to save memory.");
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  MEM_STORE.set(record.id, record);
  return record;
}

export async function updateUserMemory(
  userId: string,
  patch: {
    id: string;
    kind?: MemoryKind;
    content?: string;
    tags?: string[];
    importance?: number;
  },
): Promise<MemoryRecord> {
  if (patch.content && containsPotentialSecret(patch.content)) {
    throw new Problem(400, "For security, credentials or secrets cannot be stored in memory.");
  }
  const now = new Date().toISOString();
  if (canUseSupabase()) {
    try {
      const updates: Record<string, unknown> = { updated_at: now };
      if (patch.kind !== undefined) updates.kind = patch.kind;
      if (patch.content !== undefined) updates.content = patch.content.trim().slice(0, 1000);
      if (patch.tags !== undefined) updates.tags = patch.tags.slice(0, 8);
      if (patch.importance !== undefined) {
        updates.importance = Math.max(1, Math.min(5, patch.importance));
      }
      const { data, error } = await (await getDb())
        .from("user_memories")
        .update(updates)
        .eq("user_id", userId)
        .eq("id", patch.id)
        .select("*")
        .maybeSingle();
      if (error) {
        if (!handleMissingTable(error)) throw new Problem(503, "Failed to update memory.");
      } else if (data) {
        return rowToMemory(data as Record<string, unknown>);
      } else {
        throw new Problem(404, "Memory not found.");
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  const existing = MEM_STORE.get(patch.id);
  if (!existing || existing.userId !== userId) throw new Problem(404, "Memory not found.");
  const next: MemoryRecord = {
    ...existing,
    ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
    ...(patch.content !== undefined ? { content: patch.content.trim().slice(0, 1000) } : {}),
    ...(patch.tags !== undefined ? { tags: patch.tags.slice(0, 8) } : {}),
    ...(patch.importance !== undefined
      ? { importance: Math.max(1, Math.min(5, patch.importance)) }
      : {}),
    updatedAt: now,
  };
  MEM_STORE.set(next.id, next);
  return next;
}

export async function deleteUserMemory(userId: string, id: string): Promise<boolean> {
  if (canUseSupabase()) {
    try {
      const { error } = await (await getDb())
        .from("user_memories")
        .delete()
        .eq("user_id", userId)
        .eq("id", id);
      if (!error) {
        const local = MEM_STORE.get(id);
        if (local && local.userId === userId) MEM_STORE.delete(id);
        return true;
      }
      if (!handleMissingTable(error)) throw new Problem(503, "Failed to delete memory.");
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  const existing = MEM_STORE.get(id);
  if (!existing || existing.userId !== userId) return false;
  return MEM_STORE.delete(id);
}

export async function clearUserMemories(userId: string): Promise<number> {
  let deleted = 0;
  if (canUseSupabase()) {
    try {
      const { error, count } = await (await getDb())
        .from("user_memories")
        .delete({ count: "exact" })
        .eq("user_id", userId);
      if (!error) deleted = count ?? 0;
      else if (!handleMissingTable(error)) throw new Problem(503, "Failed to clear memories.");
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  for (const [id, m] of MEM_STORE) {
    if (m.userId === userId) {
      MEM_STORE.delete(id);
      deleted += 1;
    }
  }
  return deleted;
}

export async function searchUserMemories(
  userId: string,
  query: string,
  options: { maxItems?: number; maxChars?: number } = {},
) {
  const all = await listUserMemories(userId);
  return retrieveRelevantMemories(all, query, options);
}

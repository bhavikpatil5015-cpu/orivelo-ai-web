import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { checked } from "./database";
import { Problem } from "./security";
import { initialState, type OriveloState } from "@/lib/workspace";
const id = z.string().min(1).max(128);
const message = z.object({
  id,
  role: z.enum(["assistant", "user"]),
  content: z.string().max(64000),
  createdAt: z.int().nonnegative(),
  attachments: z.array(z.string().max(255)).max(20).optional(),
  fileIds: z.array(z.uuid()).max(3).optional(),
  replyTo: id.optional(),
});
const conversation = z.object({
  id,
  title: z.string().min(1).max(512),
  updatedAt: z.int().nonnegative(),
  mode: z.enum(["assistant", "agent"]),
  project: z.string().trim().max(80).optional(),
  pinned: z.boolean().optional(),
  messages: z.array(message).max(2000),
});
export type ConversationContract = z.infer<typeof conversation>;
export type WorkspaceContract = z.infer<typeof saveSchema>;
export const saveSchema = z.object({
  revision: z.int().nonnegative(),
  importing: z.boolean(),
  state: z.object({
    name: z.string().max(100),
    theme: z.enum(["light", "dark"]),
    shareContext: z.boolean().optional(),
    language: z.string().max(48).optional(),
    instructions: z.string().max(1200).optional(),
    tasks: z
      .array(
        z.object({
          id,
          title: z.string().min(1).max(512),
          owner: z.string().max(100),
          done: z.boolean(),
        }),
      )
      .max(500),
    conversations: z.array(conversation).max(500),
  }),
});
export async function readWorkspace(
  client: SupabaseClient,
  id: string,
  known = -1,
  name = "",
) {
  const data = checked(await client.rpc("forge_read", { u: id, known }));
  if (data?.state) {
    const parsed = saveSchema.safeParse({
      revision: data.revision,
      state: data.state,
      importing: false,
    });
    if (!parsed.success)
      throw new Problem(502, "Saved workspace records could not be validated.");
    data.state = parsed.data.state;
  }
  return (data ?? {
    revision: 0,
    imported: false,
    state: { ...initialState, name: name.slice(0, 100) || "Member" },
  }) as { revision: number; imported: boolean; state: OriveloState };
}

/**
 * Lightweight indexed loader for `/api/run`: fetches only the active
 * conversation, its ordered messages, and user preferences instead of
 * deserializing and Zod-validating up to 500 conversations (avoids Worker CPU 1102).
 * Falls back cleanly to `readWorkspace` if any table query unexpectedly errors.
 */
export async function readConversationForRun(
  client: SupabaseClient,
  id: string,
  conversationId: string,
): Promise<{
  conversation: ConversationContract | undefined;
  preferences: {
    shareContext: boolean;
    language?: string;
    instructions?: string;
  };
}> {
  try {
    const [convRes, msgRes, prefRes] = await Promise.all([
      client
        .from("conversations")
        .select("id,title,mode,updated_at,project,pinned")
        .eq("user_id", id)
        .eq("id", conversationId)
        .maybeSingle(),
      client
        .from("messages")
        .select("body")
        .eq("user_id", id)
        .eq("conversation_id", conversationId)
        .order("position", { ascending: true }),
      client
        .from("preferences")
        .select("language,instructions,share_context")
        .eq("user_id", id)
        .maybeSingle(),
    ]);
    if (convRes.error || msgRes.error || prefRes.error) {
      throw convRes.error ?? msgRes.error ?? prefRes.error;
    }
    const prefRow = prefRes.data as
      | { language?: unknown; instructions?: unknown; share_context?: unknown }
      | null;
    const preferences = {
      shareContext:
        typeof prefRow?.share_context === "boolean"
          ? prefRow.share_context
          : true,
      language:
        typeof prefRow?.language === "string" ? prefRow.language : undefined,
      instructions:
        typeof prefRow?.instructions === "string"
          ? prefRow.instructions
          : undefined,
    };
    const convRow = convRes.data as
      | {
          id: string;
          title: string;
          mode: "assistant" | "agent";
          updated_at: number | string;
          project?: string | null;
          pinned?: boolean | null;
        }
      | null;
    if (!convRow) {
      return { conversation: undefined, preferences };
    }
    const rawMessages = Array.isArray(msgRes.data)
      ? msgRes.data.map((r) => (r as { body: unknown }).body)
      : [];
    const parsed = conversation.safeParse({
      id: convRow.id,
      title: convRow.title,
      mode: convRow.mode,
      updatedAt: Number(convRow.updated_at),
      ...(convRow.project ? { project: convRow.project } : {}),
      ...(typeof convRow.pinned === "boolean" ? { pinned: convRow.pinned } : {}),
      messages: rawMessages,
    });
    if (!parsed.success) {
      throw parsed.error;
    }
    return { conversation: parsed.data, preferences };
  } catch {
    const { state } = await readWorkspace(client, id);
    return {
      conversation: state.conversations.find((c) => c.id === conversationId),
      preferences: {
        shareContext: state.shareContext !== false,
        language: state.language,
        instructions: state.instructions,
      },
    };
  }
}

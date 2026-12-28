/**
 * Orivelo AI — Account-Isolated Data Controls
 *
 * Keeps destructive cleanup isolated to the signed-in `userId` while:
 * - Preserving authentication sessions/cookies
 * - Never resetting genuine AI provider usage quotas
 */

import {
  clearOfflineSnapshot,
  recordClearedConversations,
  recordDeletedConversation,
} from "./cloud.ts";

export const DEFAULT_PREFERENCES = {
  theme: "light" as const,
  language: "English",
  instructions: "",
  shareContext: true,
};

function removeLocalKey(key: string) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(key);
  } catch {
    /* Ignore restricted storage */
  }
}

function removeSessionKey(key: string) {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* Ignore restricted storage */
  }
}

export function onConversationDeletedLocal(userId: string, conversationId: string) {
  recordDeletedConversation(userId, conversationId);
  clearOfflineSnapshot(userId);
}

export function clearAllConversationsLocal(userId: string) {
  recordClearedConversations(userId);
  clearOfflineSnapshot(userId);
  removeSessionKey(`forge:${userId}:current`);
  try {
    const selKey = `forge:${userId}:selection`;
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(selKey) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      localStorage.setItem(
        selKey,
        JSON.stringify({ ...parsed, chat: "", assistantChat: "", agentChat: "" }),
      );
    }
  } catch {
    /* Ignore */
  }
}

export function clearUserLocalCacheLocal(userId: string) {
  clearOfflineSnapshot(userId);
  removeLocalKey(`forge:chat-execution:${userId}`);
  removeLocalKey(`orivelo:runtime:${userId}`);
}

export function resetUserPreferencesLocal(userId: string) {
  removeLocalKey(`forge:${userId}:model:assistant`);
  removeLocalKey(`forge:${userId}:model:agent`);
  removeLocalKey(`forge:${userId}:selection`);
  removeSessionKey(`forge:${userId}:current`);
  removeSessionKey(`forge:${userId}:mode`);
}

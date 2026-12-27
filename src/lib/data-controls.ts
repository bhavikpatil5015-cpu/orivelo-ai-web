/**
 * Orivelo AI — Account-Isolated Data Controls (Phase 2.6.8)
 *
 * Synchronizes destructive cleanup across localStorage, sessionStorage,
 * IndexedDB, OPFS, Cache Storage, and in-memory runtimes while strictly:
 * - Isolating deletions to the signed-in `userId`
 * - Preserving authentication sessions/cookies
 * - Never resetting genuine AI provider usage quotas
 */

import {
  clearLocalExecution,
  clearOfflineSnapshot,
  pruneLocalExecution,
  recordClearedConversations,
  recordDeletedConversation,
} from "./cloud.ts";
import { getSharedSandboxFilesystem } from "./sandbox/filesystem.ts";
import { LINUX_ASSET_CACHE_NAME } from "./linux-engine/assets.ts";

export const DEFAULT_PREFERENCES = {
  theme: "light" as const,
  language: "English",
  instructions: "",
  shareContext: true,
};

function safeScopePrefix(userId: string): string {
  return userId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "anon";
}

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

function removeLocalKeysMatching(predicate: (key: string) => boolean) {
  if (typeof localStorage === "undefined") return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && predicate(k)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* Ignore restricted storage */
  }
}

async function deleteIdbRecordsByPredicate(
  dbName: string,
  storeName: string,
  shouldDeleteKey: (key: string) => boolean,
): Promise<number> {
  if (typeof indexedDB === "undefined") return 0;
  return new Promise<number>((resolve) => {
    let settled = false;
    const finish = (n: number) => {
      if (!settled) {
        settled = true;
        resolve(n);
      }
    };
    try {
      const req = indexedDB.open(dbName);
      req.onerror = () => finish(0);
      req.onupgradeneeded = () => {
        // Do not create empty DBs/stores just to clear them.
        try {
          req.transaction?.abort();
        } catch {
          /* Ignore */
        }
        finish(0);
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          finish(0);
          return;
        }
        try {
          const tx = db.transaction(storeName, "readwrite");
          const store = tx.objectStore(storeName);
          const keysReq = store.getAllKeys();
          let deleted = 0;
          keysReq.onsuccess = () => {
            const keys = Array.isArray(keysReq.result) ? keysReq.result : [];
            for (const rawKey of keys) {
              const strKey = String(rawKey);
              if (shouldDeleteKey(strKey)) {
                store.delete(rawKey);
                deleted += 1;
              }
            }
          };
          tx.oncomplete = () => {
            db.close();
            finish(deleted);
          };
          tx.onerror = () => {
            db.close();
            finish(deleted);
          };
        } catch {
          db.close();
          finish(0);
        }
      };
    } catch {
      finish(0);
    }
  });
}

async function clearUserOpfsScopes(parentDirName: string, userPrefix: string): Promise<number> {
  if (typeof navigator === "undefined") return 0;
  const nav = navigator as {
    storage?: {
      getDirectory?: () => Promise<{
        getDirectoryHandle(
          name: string,
          opts?: { create?: boolean },
        ): Promise<{
          entries?(): AsyncIterable<[string, unknown]>;
          removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>;
        }>;
      }>;
    };
  };
  if (typeof nav.storage?.getDirectory !== "function") return 0;
  let removed = 0;
  try {
    const root = await nav.storage.getDirectory();
    const parent = await root.getDirectoryHandle(parentDirName, { create: false });
    if (typeof parent.entries !== "function") return 0;
    const toRemove: string[] = [];
    for await (const [name] of parent.entries()) {
      if (
        name === userPrefix ||
        name.startsWith(`${userPrefix}__`) ||
        name.includes(`!${userPrefix}__`)
      ) {
        toRemove.push(name);
      }
    }
    for (const name of toRemove) {
      try {
        await parent.removeEntry(name, { recursive: true });
        removed += 1;
      } catch {
        /* Skip locked entry */
      }
    }
  } catch {
    /* Directory may not exist */
  }
  return removed;
}

export function onConversationDeletedLocal(userId: string, conversationId: string) {
  recordDeletedConversation(userId, conversationId);
  pruneLocalExecution(userId, conversationId);
  clearOfflineSnapshot(userId);
}

export function clearAllConversationsLocal(userId: string) {
  recordClearedConversations(userId);
  clearLocalExecution(userId);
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

export async function deleteAllUserProjectsLocal(userId: string): Promise<{
  clearedLocalProjects: boolean;
  clearedOpfs: number;
  clearedIdb: number;
}> {
  const safeUser = safeScopePrefix(userId);
  removeLocalKey(`forge:dev-projects:${userId}`);
  removeLocalKey(`forge:ide-open:${userId}`);
  removeLocalKey(`orivelo:dev-agent:${userId}`);
  removeLocalKey(`forge:studio-task:${userId}`);
  removeLocalKey(`forge:studio-task:${userId}:stop`);
  removeLocalKeysMatching((key) => {
    if (key.startsWith(`orivelo:ide-state:${userId}:`)) return true;
    try {
      const parsed = JSON.parse(key);
      if (Array.isArray(parsed) && parsed[1] === userId && (parsed[0] === "runtime" || parsed[0] === "references")) {
        return true;
      }
    } catch {
      /* Not a JSON array key */
    }
    return false;
  });

  try {
    const fs = getSharedSandboxFilesystem(userId);
    const list = fs.listProjects?.() ?? [];
    for (const p of list) {
      if (typeof fs.deleteProject === "function") {
        fs.deleteProject(p.id);
      }
    }
  } catch {
    /* Best effort in-memory/sandbox cleanup */
  }

  const clearedOpfs =
    (await clearUserOpfsScopes("orivelo-sandbox", safeUser)) +
    (await clearUserOpfsScopes("orivelo-linux-v1", safeUser));
  const clearedIdb = await deleteIdbRecordsByPredicate(
    "orivelo-linux-fs-v1",
    "files",
    (k) => k.startsWith(`${safeUser}__`) || k.includes(`!${safeUser}__`),
  );

  return { clearedLocalProjects: true, clearedOpfs, clearedIdb };
}

export function clearUserArtifactsLocal(userId: string) {
  clearLocalExecution(userId);
  removeLocalKey(`orivelo:dev-agent:${userId}`);
  removeLocalKey(`forge:studio-task:${userId}`);
  removeLocalKey(`forge:studio-task:${userId}:stop`);
  removeLocalKey(`orivelo:runtime:${userId}`);
}

function matchesScopedUserKey(rawKey: string, userId: string, safeUser: string): boolean {
  return (
    rawKey === safeUser ||
    rawKey.startsWith(`${safeUser}__`) ||
    rawKey.includes(`!${safeUser}__`) ||
    rawKey.includes(`:${userId}:`) ||
    rawKey.endsWith(`:${userId}`)
  );
}

export async function clearUserLocalCacheLocal(userId: string): Promise<{
  cachesDeleted: boolean;
  idbEntriesRemoved: number;
}> {
  const safeUser = safeScopePrefix(userId);
  clearOfflineSnapshot(userId);
  let cachesDeleted = false;
  if (typeof caches !== "undefined" && typeof caches.delete === "function") {
    try {
      cachesDeleted = await caches.delete(LINUX_ASSET_CACHE_NAME);
    } catch {
      cachesDeleted = false;
    }
  }
  const pkgDel = await deleteIdbRecordsByPredicate(
    "orivelo-linux-pkg-cache-v1",
    "packages",
    (k) => matchesScopedUserKey(k, userId, safeUser),
  );
  return { cachesDeleted, idbEntriesRemoved: pkgDel };
}

export async function clearUserLinuxRuntimeLocal(userId: string): Promise<{
  idbEntriesRemoved: number;
  opfsEntriesRemoved: number;
}> {
  const safeUser = safeScopePrefix(userId);
  removeLocalKey(`orivelo:runtime:${userId}`);
  const matchUser = (k: string) => matchesScopedUserKey(k, userId, safeUser);
  const [fsDel, diskDel] = await Promise.all([
    deleteIdbRecordsByPredicate("orivelo-linux-fs-v1", "files", matchUser),
    deleteIdbRecordsByPredicate("orivelo-alpine-disk-v1", "blocks", matchUser),
  ]);
  const opfsEntriesRemoved =
    (await clearUserOpfsScopes("orivelo-linux-v1", safeUser)) +
    (await clearUserOpfsScopes("orivelo-disks-v2", safeUser));
  return {
    idbEntriesRemoved: fsDel + diskDel,
    opfsEntriesRemoved,
  };
}

export async function clearUserCacheAndRuntimeLocal(userId: string): Promise<{
  cachesDeleted: boolean;
  idbEntriesRemoved: number;
  opfsEntriesRemoved: number;
}> {
  const [cacheRes, linuxRes] = await Promise.all([
    clearUserLocalCacheLocal(userId),
    clearUserLinuxRuntimeLocal(userId),
  ]);
  return {
    cachesDeleted: cacheRes.cachesDeleted,
    idbEntriesRemoved: cacheRes.idbEntriesRemoved + linuxRes.idbEntriesRemoved,
    opfsEntriesRemoved: linuxRes.opfsEntriesRemoved,
  };
}

export function resetUserPreferencesLocal(userId: string) {
  removeLocalKey(`forge:${userId}:model:assistant`);
  removeLocalKey(`forge:${userId}:model:agent`);
  removeLocalKey(`forge:${userId}:selection`);
  removeSessionKey(`forge:${userId}:current`);
  removeSessionKey(`forge:${userId}:mode`);
}

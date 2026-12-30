/**
 * Orivelo AI — Per-User Isolated IndexedDB Local Cache for Editor Projects
 *
 * Provides instant project/file loads, offline editing, and unsaved draft
 * recovery across reloads while gracefully degrading to in-memory storage
 * when IndexedDB is unavailable.
 */

import type { EditorCheckpoint, EditorFileEntry, EditorProject } from "./types.ts";
import type { AgentRunCheckpoint } from "./agent-controller.ts";

const DB_NAME = "orivelo-editor-v1";
const DB_VERSION = 3;
const STORE_PROJECTS = "projects";
const STORE_FILES = "files";
const STORE_CHECKPOINTS = "checkpoints";
const STORE_AGENT_RUNS = "agent_runs";

type StoredProject = EditorProject & { _key: string };
type StoredFile = EditorFileEntry & { _key: string; userId: string };
type StoredCheckpoint = EditorCheckpoint & { _key: string };
type StoredAgentRun = AgentRunCheckpoint & { _key: string; conversationId: string };

const memoryProjects = new Map<string, StoredProject>();
const memoryFiles = new Map<string, StoredFile>();
const memoryCheckpoints = new Map<string, StoredCheckpoint>();
const memoryAgentRuns = new Map<string, StoredAgentRun>();

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
          const ps = db.createObjectStore(STORE_PROJECTS, { keyPath: "_key" });
          ps.createIndex("by_user", "userId", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_FILES)) {
          const fs = db.createObjectStore(STORE_FILES, { keyPath: "_key" });
          fs.createIndex("by_user_project", ["userId", "projectId"], { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_CHECKPOINTS)) {
          const cs = db.createObjectStore(STORE_CHECKPOINTS, { keyPath: "_key" });
          cs.createIndex("by_user_project", ["userId", "projectId"], { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_AGENT_RUNS)) {
          const rs = db.createObjectStore(STORE_AGENT_RUNS, { keyPath: "_key" });
          rs.createIndex("by_user_conversation", ["userId", "conversationId"], { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function projKey(userId: string, projectId: string): string {
  return `${userId}::${projectId}`;
}

function fileKey(userId: string, projectId: string, path: string): string {
  return `${userId}::${projectId}::${path}`;
}

function stripProjectMeta(record: StoredProject): EditorProject {
  const copy: Partial<StoredProject> = { ...record };
  delete copy._key;
  return copy as EditorProject;
}

function stripFileMeta(record: StoredFile): EditorFileEntry {
  const copy: Partial<StoredFile> = { ...record };
  delete copy._key;
  delete copy.userId;
  return copy as EditorFileEntry;
}

export async function idbListProjects(userId: string): Promise<EditorProject[]> {
  const db = await openDb();
  if (!db) {
    return Array.from(memoryProjects.values())
      .filter((p) => p.userId === userId)
      .map(stripProjectMeta)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_PROJECTS, "readonly");
      const idx = tx.objectStore(STORE_PROJECTS).index("by_user");
      const req = idx.getAll(userId);
      req.onsuccess = () => {
        const list = ((req.result ?? []) as StoredProject[]).map(stripProjectMeta);
        list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        resolve(list);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function idbPutProject(project: EditorProject): Promise<void> {
  const record: StoredProject = {
    ...project,
    _key: projKey(project.userId, project.id),
  };
  const db = await openDb();
  if (!db) {
    memoryProjects.set(record._key, record);
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_PROJECTS, "readwrite");
      tx.objectStore(STORE_PROJECTS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function idbDeleteProject(
  userId: string,
  projectId: string,
): Promise<void> {
  const pk = projKey(userId, projectId);
  const db = await openDb();
  if (!db) {
    memoryProjects.delete(pk);
    for (const [k, v] of memoryFiles) {
      if (v.userId === userId && v.projectId === projectId) {
        memoryFiles.delete(k);
      }
    }
    for (const [k, v] of memoryCheckpoints) {
      if (v.userId === userId && v.projectId === projectId) {
        memoryCheckpoints.delete(k);
      }
    }
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([STORE_PROJECTS, STORE_FILES, STORE_CHECKPOINTS], "readwrite");
      tx.objectStore(STORE_PROJECTS).delete(pk);
      const fs = tx.objectStore(STORE_FILES);
      const req = fs.index("by_user_project").getAllKeys([userId, projectId]);
      req.onsuccess = () => {
        for (const key of req.result ?? []) fs.delete(key);
      };
      const cs = tx.objectStore(STORE_CHECKPOINTS);
      const cReq = cs.index("by_user_project").getAllKeys([userId, projectId]);
      cReq.onsuccess = () => {
        for (const key of cReq.result ?? []) cs.delete(key);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function idbListFiles(
  userId: string,
  projectId: string,
): Promise<EditorFileEntry[]> {
  const db = await openDb();
  if (!db) {
    return Array.from(memoryFiles.values())
      .filter((f) => f.userId === userId && f.projectId === projectId)
      .map(stripFileMeta);
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_FILES, "readonly");
      const req = tx
        .objectStore(STORE_FILES)
        .index("by_user_project")
        .getAll([userId, projectId]);
      req.onsuccess = () => {
        const list = ((req.result ?? []) as StoredFile[]).map(stripFileMeta);
        resolve(list);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function idbPutFile(
  userId: string,
  file: EditorFileEntry,
): Promise<void> {
  const record: StoredFile = {
    ...file,
    userId,
    _key: fileKey(userId, file.projectId, file.path),
  };
  const db = await openDb();
  if (!db) {
    memoryFiles.set(record._key, record);
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_FILES, "readwrite");
      tx.objectStore(STORE_FILES).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function idbPutFiles(
  userId: string,
  files: ReadonlyArray<EditorFileEntry>,
): Promise<void> {
  if (!files.length) return;
  const db = await openDb();
  if (!db) {
    for (const file of files) {
      const k = fileKey(userId, file.projectId, file.path);
      memoryFiles.set(k, { ...file, userId, _key: k });
    }
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_FILES, "readwrite");
      const store = tx.objectStore(STORE_FILES);
      for (const file of files) {
        store.put({
          ...file,
          userId,
          _key: fileKey(userId, file.projectId, file.path),
        });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function idbDeleteFile(
  userId: string,
  projectId: string,
  path: string,
): Promise<void> {
  const fk = fileKey(userId, projectId, path);
  const db = await openDb();
  if (!db) {
    memoryFiles.delete(fk);
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_FILES, "readwrite");
      tx.objectStore(STORE_FILES).delete(fk);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function idbClearProjectFiles(
  userId: string,
  projectId: string,
): Promise<void> {
  const db = await openDb();
  if (!db) {
    for (const [k, v] of memoryFiles) {
      if (v.userId === userId && v.projectId === projectId) {
        memoryFiles.delete(k);
      }
    }
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_FILES, "readwrite");
      const store = tx.objectStore(STORE_FILES);
      const req = store.index("by_user_project").getAllKeys([userId, projectId]);
      req.onsuccess = () => {
        for (const key of req.result ?? []) store.delete(key);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function checkpointKey(userId: string, projectId: string, checkpointId: string): string {
  return `${userId}::${projectId}::${checkpointId}`;
}

function stripCheckpointMeta(record: StoredCheckpoint): EditorCheckpoint {
  const copy: Partial<StoredCheckpoint> = { ...record };
  delete copy._key;
  return copy as EditorCheckpoint;
}

export async function idbListCheckpoints(
  userId: string,
  projectId: string,
): Promise<EditorCheckpoint[]> {
  const db = await openDb();
  if (!db) {
    return Array.from(memoryCheckpoints.values())
      .filter((c) => c.userId === userId && c.projectId === projectId)
      .map(stripCheckpointMeta)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_CHECKPOINTS, "readonly");
      const idx = tx.objectStore(STORE_CHECKPOINTS).index("by_user_project");
      const req = idx.getAll([userId, projectId]);
      req.onsuccess = () => {
        const list = ((req.result ?? []) as StoredCheckpoint[]).map(stripCheckpointMeta);
        list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        resolve(list);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function idbPutCheckpoint(checkpoint: EditorCheckpoint): Promise<void> {
  const record: StoredCheckpoint = {
    ...checkpoint,
    _key: checkpointKey(checkpoint.userId, checkpoint.projectId, checkpoint.id),
  };
  const db = await openDb();
  if (!db) {
    memoryCheckpoints.set(record._key, record);
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_CHECKPOINTS, "readwrite");
      tx.objectStore(STORE_CHECKPOINTS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function idbDeleteCheckpoint(
  userId: string,
  projectId: string,
  checkpointId: string,
): Promise<void> {
  const ck = checkpointKey(userId, projectId, checkpointId);
  const db = await openDb();
  if (!db) {
    memoryCheckpoints.delete(ck);
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_CHECKPOINTS, "readwrite");
      tx.objectStore(STORE_CHECKPOINTS).delete(ck);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function agentRunKey(userId: string, conversationId: string): string {
  return `${userId}::${conversationId}`;
}

export async function idbPutAgentRunCheckpoint(
  conversationId: string,
  checkpoint: AgentRunCheckpoint,
): Promise<void> {
  const record: StoredAgentRun = {
    ...checkpoint,
    conversationId,
    _key: agentRunKey(checkpoint.userId, conversationId),
  };
  const db = await openDb();
  if (!db) {
    memoryAgentRuns.set(record._key, record);
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_AGENT_RUNS, "readwrite");
      tx.objectStore(STORE_AGENT_RUNS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function idbGetAgentRunCheckpoint(
  userId: string,
  conversationId: string,
): Promise<AgentRunCheckpoint | null> {
  const rk = agentRunKey(userId, conversationId);
  const db = await openDb();
  if (!db) {
    const found = memoryAgentRuns.get(rk);
    if (!found) return null;
    const copy: Partial<StoredAgentRun> = { ...found };
    delete copy._key;
    delete copy.conversationId;
    return copy as AgentRunCheckpoint;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_AGENT_RUNS, "readonly");
      const req = tx.objectStore(STORE_AGENT_RUNS).get(rk);
      req.onsuccess = () => {
        const found = req.result as StoredAgentRun | undefined;
        if (!found) return resolve(null);
        const copy: Partial<StoredAgentRun> = { ...found };
        delete copy._key;
        delete copy.conversationId;
        resolve(copy as AgentRunCheckpoint);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function idbDeleteAgentRunCheckpoint(
  userId: string,
  conversationId: string,
): Promise<void> {
  const rk = agentRunKey(userId, conversationId);
  const db = await openDb();
  if (!db) {
    memoryAgentRuns.delete(rk);
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_AGENT_RUNS, "readwrite");
      tx.objectStore(STORE_AGENT_RUNS).delete(rk);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function idbListAgentRunCheckpoints(
  userId: string,
): Promise<Array<{ conversationId: string; checkpoint: AgentRunCheckpoint }>> {
  const prefix = `${userId}::`;
  const db = await openDb();
  if (!db) {
    const out: Array<{ conversationId: string; checkpoint: AgentRunCheckpoint }> = [];
    for (const [k, found] of memoryAgentRuns.entries()) {
      if (!k.startsWith(prefix)) continue;
      const copy: Partial<StoredAgentRun> = { ...found };
      const conversationId = found.conversationId;
      delete copy._key;
      delete copy.conversationId;
      out.push({ conversationId, checkpoint: copy as AgentRunCheckpoint });
    }
    return out.sort((a, b) =>
      b.checkpoint.recordedAt.localeCompare(a.checkpoint.recordedAt),
    );
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_AGENT_RUNS, "readonly");
      const req = tx.objectStore(STORE_AGENT_RUNS).getAll();
      req.onsuccess = () => {
        const list = ((req.result ?? []) as StoredAgentRun[])
          .filter((r) => r.userId === userId)
          .map((found) => {
            const conversationId = found.conversationId;
            const copy: Partial<StoredAgentRun> = { ...found };
            delete copy._key;
            delete copy.conversationId;
            return { conversationId, checkpoint: copy as AgentRunCheckpoint };
          })
          .sort((a, b) =>
            b.checkpoint.recordedAt.localeCompare(a.checkpoint.recordedAt),
          );
        resolve(list);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

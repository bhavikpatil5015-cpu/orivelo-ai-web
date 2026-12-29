/**
 * Orivelo AI — Per-User Isolated IndexedDB Local Cache for Editor Projects
 *
 * Provides instant project/file loads, offline editing, and unsaved draft
 * recovery across reloads while gracefully degrading to in-memory storage
 * when IndexedDB is unavailable.
 */

import type { EditorCheckpoint, EditorFileEntry, EditorProject } from "./types.ts";

const DB_NAME = "orivelo-editor-v1";
const DB_VERSION = 2;
const STORE_PROJECTS = "projects";
const STORE_FILES = "files";
const STORE_CHECKPOINTS = "checkpoints";

type StoredProject = EditorProject & { _key: string };
type StoredFile = EditorFileEntry & { _key: string; userId: string };
type StoredCheckpoint = EditorCheckpoint & { _key: string };

const memoryProjects = new Map<string, StoredProject>();
const memoryFiles = new Map<string, StoredFile>();
const memoryCheckpoints = new Map<string, StoredCheckpoint>();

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
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([STORE_PROJECTS, STORE_FILES], "readwrite");
      tx.objectStore(STORE_PROJECTS).delete(pk);
      const fs = tx.objectStore(STORE_FILES);
      const req = fs.index("by_user_project").getAllKeys([userId, projectId]);
      req.onsuccess = () => {
        for (const key of req.result ?? []) fs.delete(key);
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

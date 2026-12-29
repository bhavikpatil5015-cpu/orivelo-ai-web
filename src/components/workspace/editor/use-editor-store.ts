"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EDITOR_LIMITS,
  computeContentHash,
  detectLanguageFromPath,
  isDescendantPath,
  remapMovedPath,
  utf8ByteLength,
  validateEditorPath,
} from "@/lib/editor/paths";
import {
  idbClearProjectFiles,
  idbDeleteFile,
  idbDeleteProject,
  idbListFiles,
  idbListProjects,
  idbPutFile,
  idbPutFiles,
  idbPutProject,
} from "@/lib/editor/indexeddb";
import { buildTemplateFiles, type ProjectTemplateId } from "@/lib/editor/templates";
import { exportProjectToZip, importProjectFromZip } from "@/lib/editor/zip";
import type {
  EditorFileEntry,
  EditorFileRevision,
  EditorProject,
} from "@/lib/editor/types";
import { makeId } from "@/lib/workspace";

export type EditorSyncMode = "cloud" | "local" | "syncing" | "offline" | "error";

const AUTOSAVE_DELAY_MS = 1400;

export function useEditorStore(
  userId: string,
  activeProjectId: string | null,
  onFlash?: (message: string) => void,
) {
  const [projects, setProjects] = useState<EditorProject[]>([]);
  const [files, setFiles] = useState<EditorFileEntry[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [syncMode, setSyncMode] = useState<EditorSyncMode>("local");
  const [cloudNotice, setCloudNotice] = useState<string>("");
  const [revisions, setRevisions] = useState<EditorFileRevision[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const saveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const draftTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const filesRef = useRef<EditorFileEntry[]>([]);
  const projectsRef = useRef<EditorProject[]>([]);
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  const cloudAvailableRef = useRef<boolean | null>(null);

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  useEffect(() => {
    activeProjectIdRef.current = activeProjectId;
  }, [activeProjectId]);

  const headers = useMemo(
    () => ({
      "Content-Type": "application/json",
      "x-forge-user": userId,
    }),
    [userId],
  );

  const loadProjects = useCallback(async () => {
    setLoadingProjects(true);
    // 1. Instant local cache load
    const localProjects = await idbListProjects(userId);
    if (localProjects.length > 0) setProjects(localProjects);

    // 2. Refresh from Supabase if reachable
    try {
      const res = await fetch("/api/editor/projects", {
        headers: { "x-forge-user": userId },
      });
      if (res.ok) {
        const data = (await res.json()) as { projects: EditorProject[] };
        cloudAvailableRef.current = true;
        setSyncMode("cloud");
        setCloudNotice("");
        const remote = data.projects ?? [];
        const remoteIds = new Set(remote.map((p) => p.id));
        const localOnly = localProjects.filter((p) => p.localOnly && !remoteIds.has(p.id));
        const merged = [...remote, ...localOnly].sort((a, b) =>
          b.updatedAt.localeCompare(a.updatedAt),
        );
        setProjects(merged);
        for (const p of remote) await idbPutProject(p);
      } else {
        const body = (await res.json().catch(() => ({}))) as {
          code?: string;
          error?: string;
        };
        if (body.code === "migration_pending") {
          cloudAvailableRef.current = false;
          setSyncMode("local");
          setCloudNotice("Local mode — database migration pending.");
        } else if (res.status >= 500) {
          setSyncMode("offline");
          setCloudNotice(body.error || "Cloud sync temporarily unavailable.");
        }
      }
    } catch {
      setSyncMode("offline");
      setCloudNotice("Offline — editing from local cache.");
    } finally {
      setLoadingProjects(false);
    }
  }, [userId]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadProjects();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadProjects]);

  const loadProjectFiles = useCallback(
    async (projectId: string) => {
      setLoadingFiles(true);
      const localFiles = await idbListFiles(userId, projectId);
      if (activeProjectIdRef.current !== projectId) return;
      if (localFiles.length > 0) {
        filesRef.current = localFiles;
        setFiles(localFiles);
      } else {
        filesRef.current = [];
        setFiles([]);
      }

      const project = projectsRef.current.find((p) => p.id === projectId);
      if (project?.localOnly || cloudAvailableRef.current === false) {
        setLoadingFiles(false);
        return;
      }

      try {
        const res = await fetch(`/api/editor/projects/${projectId}`, {
          headers: { "x-forge-user": userId },
        });
        if (activeProjectIdRef.current !== projectId) return;
        if (res.ok) {
          const data = (await res.json()) as {
            project: EditorProject;
            files: EditorFileEntry[];
          };
          if (activeProjectIdRef.current !== projectId) return;
          cloudAvailableRef.current = true;
          setSyncMode("cloud");
          setCloudNotice("");
          const dirtyMap = new Map(
            localFiles.filter((f) => f.dirty).map((f) => [f.path, f]),
          );
          const cachedContentMap = new Map(
            localFiles.filter((f) => f.loaded).map((f) => [f.path, f]),
          );
          const merged: EditorFileEntry[] = (data.files ?? []).map((remote) => {
            const dirty = dirtyMap.get(remote.path);
            if (dirty) {
              return { ...remote, content: dirty.content, byteSize: dirty.byteSize, dirty: true, loaded: true, syncStatus: "dirty" };
            }
            const cached = cachedContentMap.get(remote.path);
            if (cached && cached.contentHash === remote.contentHash && cached.revision === remote.revision) {
              return { ...remote, content: cached.content, loaded: true, dirty: false, syncStatus: "synced" };
            }
            return { ...remote, dirty: false, syncStatus: "synced" };
          });
          // Preserve unsaved brand-new local drafts not yet on server
          for (const [path, df] of dirtyMap) {
            if (!merged.some((m) => m.path === path)) {
              merged.push(df);
            }
          }
          filesRef.current = merged;
          setFiles(merged);
          await idbPutProject(data.project);
          await idbPutFiles(userId, merged);
        }
      } catch {
        setSyncMode("offline");
      } finally {
        if (activeProjectIdRef.current === projectId) {
          setLoadingFiles(false);
        }
      }
    },
    [userId],
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      if (!activeProjectId) {
        setFiles([]);
        return;
      }
      void loadProjectFiles(activeProjectId);
    }, 0);
    return () => clearTimeout(timer);
  }, [activeProjectId, loadProjectFiles]);

  const ensureFileLoaded = useCallback(
    async (projectId: string, path: string): Promise<EditorFileEntry | null> => {
      const existing = filesRef.current.find(
        (f) => f.projectId === projectId && f.path === path,
      );
      if (existing && (existing.loaded || existing.kind === "folder" || existing.dirty)) {
        return existing;
      }
      const project = projectsRef.current.find((p) => p.id === projectId);
      if (project?.localOnly || cloudAvailableRef.current === false) {
        return existing ?? null;
      }
      try {
        const res = await fetch(
          `/api/editor/projects/${projectId}/files?path=${encodeURIComponent(path)}`,
          { headers: { "x-forge-user": userId } },
        );
        if (!res.ok) return existing ?? null;
        const data = (await res.json()) as { file: EditorFileEntry };
        const hydrated: EditorFileEntry = {
          ...data.file,
          loaded: true,
          dirty: false,
          syncStatus: "synced",
        };
        setFiles((prev) =>
          prev.map((f) =>
            f.projectId === projectId && f.path === path && !f.dirty ? hydrated : f,
          ),
        );
        await idbPutFile(userId, hydrated);
        return hydrated;
      } catch {
        return existing ?? null;
      }
    },
    [userId],
  );

  const persistFileNow = useCallback(
    async (
      projectId: string,
      path: string,
    ): Promise<{
      ok: boolean;
      file?: EditorFileEntry;
      mode?: "cloud" | "local";
      error?: string;
    }> => {
      const timerKey = `${projectId}::${path}`;
      const existingTimer = saveTimersRef.current.get(timerKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
        saveTimersRef.current.delete(timerKey);
      }
      const existingDraftTimer = draftTimersRef.current.get(timerKey);
      if (existingDraftTimer) {
        clearTimeout(existingDraftTimer);
        draftTimersRef.current.delete(timerKey);
      }
      const target = filesRef.current.find(
        (f) => f.projectId === projectId && f.path === path,
      );
      if (!target) {
        return { ok: false, error: `File "${path}" not found.` };
      }

      const saveLocalCopy = async (nextSyncStatus: EditorFileEntry["syncStatus"] = "local") => {
        const hash =
          target.kind === "folder" ? "" : await computeContentHash(target.content);
        const savedLocal: EditorFileEntry = {
          ...target,
          byteSize: target.kind === "folder" ? 0 : utf8ByteLength(target.content),
          contentHash: hash,
          revision: target.revision + (target.dirty ? 1 : 0),
          dirty: false,
          loaded: true,
          syncStatus: nextSyncStatus,
          updatedAt: new Date().toISOString(),
        };
        filesRef.current = filesRef.current.map((f) =>
          f.projectId === projectId && f.path === path ? savedLocal : f,
        );
        setFiles((prev) =>
          prev.map((f) => (f.projectId === projectId && f.path === path ? savedLocal : f)),
        );
        await idbPutFile(userId, savedLocal);
        return savedLocal;
      };

      const project = projectsRef.current.find((p) => p.id === projectId);
      if (project?.localOnly || cloudAvailableRef.current === false) {
        const savedLocal = await saveLocalCopy("local");
        return { ok: true, file: savedLocal, mode: "local" };
      }

      setFiles((prev) =>
        prev.map((f) =>
          f.projectId === projectId && f.path === path
            ? { ...f, syncStatus: "saving" }
            : f,
        ),
      );
      setSyncMode("syncing");

      try {
        const res = await fetch(`/api/editor/projects/${projectId}/files`, {
          method: "PUT",
          headers,
          body: JSON.stringify({
            path: target.path,
            kind: target.kind,
            content: target.content,
            language: target.language,
            expectedRevision: target.revision > 0 ? target.revision : null,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            file: {
              id: string;
              byteSize: number;
              contentHash: string;
              revision: number;
              projectRevision: number;
              updatedAt: string;
            };
          };
          const synced: EditorFileEntry = {
            ...target,
            id: data.file.id,
            byteSize: data.file.byteSize,
            contentHash: data.file.contentHash,
            revision: data.file.revision,
            updatedAt: data.file.updatedAt,
            dirty: false,
            loaded: true,
            syncStatus: "synced",
          };
          filesRef.current = filesRef.current.map((f) =>
            f.projectId === projectId && f.path === path
              ? f.content === target.content
                ? synced
                : { ...f, id: synced.id, revision: synced.revision }
              : f,
          );
          setFiles((prev) =>
            prev.map((f) =>
              f.projectId === projectId && f.path === path
                ? f.content === target.content
                  ? synced
                  : { ...f, id: synced.id, revision: synced.revision }
                : f,
            ),
          );
          setProjects((prev) =>
            prev.map((p) =>
              p.id === projectId
                ? { ...p, revision: data.file.projectRevision, updatedAt: data.file.updatedAt }
                : p,
            ),
          );
          setSyncMode("cloud");
          await idbPutFile(userId, synced);
          return { ok: true, file: synced, mode: "cloud" };
        } else {
          const body = (await res.json().catch(() => ({}))) as {
            code?: string;
            error?: string;
          };
          if (body.code === "revision_conflict") {
            setFiles((prev) =>
              prev.map((f) =>
                f.projectId === projectId && f.path === path
                  ? { ...f, syncStatus: "conflict" }
                  : f,
              ),
            );
            setSyncMode("error");
            const msg = "File changed elsewhere. Refresh before overwriting.";
            onFlash?.(msg);
            return { ok: false, error: msg };
          } else if (body.code === "migration_pending") {
            cloudAvailableRef.current = false;
            setSyncMode("local");
            setCloudNotice("Local mode — database migration pending.");
            const savedLocal = await saveLocalCopy("local");
            return { ok: true, file: savedLocal, mode: "local" };
          } else {
            setSyncMode("error");
            setFiles((prev) =>
              prev.map((f) =>
                f.projectId === projectId && f.path === path
                  ? { ...f, syncStatus: "dirty" }
                  : f,
              ),
            );
            const msg = body.error || "Could not save file to cloud. Kept locally.";
            onFlash?.(msg);
            return { ok: false, error: msg };
          }
        }
      } catch {
        setSyncMode("offline");
        setFiles((prev) =>
          prev.map((f) =>
            f.projectId === projectId && f.path === path
              ? { ...f, syncStatus: "dirty" }
              : f,
          ),
        );
        return { ok: false, error: "Offline — changes kept in local browser storage." };
      }
    },
    [headers, userId, onFlash],
  );

  const updateFileContent = useCallback(
    (projectId: string, path: string, content: string) => {
      const byteSize = utf8ByteLength(content);
      if (byteSize > EDITOR_LIMITS.MAX_FILE_BYTES) {
        onFlash?.("File exceeds the 512 KiB size limit.");
        return;
      }
      let updatedEntry: EditorFileEntry | null = null;
      filesRef.current = filesRef.current.map((f) => {
        if (f.projectId !== projectId || f.path !== path) return f;
        updatedEntry = {
          ...f,
          content,
          byteSize,
          dirty: true,
          loaded: true,
          syncStatus: "dirty",
          updatedAt: new Date().toISOString(),
        };
        return updatedEntry;
      });
      if (updatedEntry) {
        const entryToRender = updatedEntry;
        setFiles((prev) =>
          prev.map((f) =>
            f.projectId === projectId && f.path === path ? entryToRender : f,
          ),
        );
      }
      const timerKey = `${projectId}::${path}`;
      const oldDraft = draftTimersRef.current.get(timerKey);
      if (oldDraft) clearTimeout(oldDraft);
      if (updatedEntry) {
        const draftSnapshot = updatedEntry;
        draftTimersRef.current.set(
          timerKey,
          setTimeout(() => {
            draftTimersRef.current.delete(timerKey);
            void idbPutFile(userId, draftSnapshot);
          }, 250),
        );
      }
      const old = saveTimersRef.current.get(timerKey);
      if (old) clearTimeout(old);
      saveTimersRef.current.set(
        timerKey,
        setTimeout(() => {
          void persistFileNow(projectId, path);
        }, AUTOSAVE_DELAY_MS),
      );
    },
    [userId, onFlash, persistFileNow],
  );

  const createProject = useCallback(
    async (
      name: string,
      template: ProjectTemplateId = "typescript",
      description = "",
    ): Promise<{ project: EditorProject; initialFile: string | null } | null> => {
      const cleanName = name.trim();
      if (!cleanName) return null;

      // Try cloud first
      if (cloudAvailableRef.current !== false) {
        try {
          const res = await fetch("/api/editor/projects", {
            method: "POST",
            headers,
            body: JSON.stringify({ name: cleanName, template, description }),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              project: EditorProject;
              files: EditorFileEntry[];
            };
            cloudAvailableRef.current = true;
            setSyncMode("cloud");
            projectsRef.current = [data.project, ...projectsRef.current];
            filesRef.current = data.files ?? [];
            setProjects((prev) => [data.project, ...prev]);
            setFiles(data.files ?? []);
            await idbPutProject(data.project);
            await idbPutFiles(userId, data.files ?? []);
            onFlash?.(`Created project "${cleanName}"`);
            return {
              project: data.project,
              initialFile: data.files?.[1]?.path ?? data.files?.[0]?.path ?? null,
            };
          }
          const body = (await res.json().catch(() => ({}))) as { code?: string };
          if (body.code === "migration_pending") {
            cloudAvailableRef.current = false;
            setSyncMode("local");
            setCloudNotice("Local mode — database migration pending.");
          }
        } catch {
          setSyncMode("offline");
        }
      }

      // Seamless local IndexedDB fallback
      const now = new Date().toISOString();
      const project: EditorProject = {
        id: makeId(),
        userId,
        name: cleanName,
        description,
        defaultBranch: "main",
        revision: 1,
        createdAt: now,
        updatedAt: now,
        localOnly: true,
      };
      const starter = buildTemplateFiles(template, cleanName);
      const entries: EditorFileEntry[] = [];
      for (const sf of starter) {
        entries.push({
          id: makeId(),
          projectId: project.id,
          path: sf.path,
          kind: "file",
          language: sf.language,
          content: sf.content,
          byteSize: utf8ByteLength(sf.content),
          contentHash: await computeContentHash(sf.content),
          revision: 1,
          updatedAt: now,
          dirty: false,
          loaded: true,
          syncStatus: "local",
        });
      }
      projectsRef.current = [project, ...projectsRef.current];
      filesRef.current = entries;
      setProjects((prev) => [project, ...prev]);
      setFiles(entries);
      await idbPutProject(project);
      await idbPutFiles(userId, entries);
      onFlash?.(`Created local project "${cleanName}"`);
      return {
        project,
        initialFile: entries[1]?.path ?? entries[0]?.path ?? null,
      };
    },
    [headers, userId, onFlash],
  );

  const deleteProject = useCallback(
    async (projectId: string) => {
      const target = projectsRef.current.find((p) => p.id === projectId);
      if (!target) return;
      if (!target.localOnly && cloudAvailableRef.current !== false) {
        try {
          await fetch(`/api/editor/projects/${projectId}`, {
            method: "DELETE",
            headers: { "x-forge-user": userId },
          });
        } catch {
          onFlash?.("Could not delete project from cloud. Removed locally.");
        }
      }
      setProjects((prev) => prev.filter((p) => p.id !== projectId));
      setFiles((prev) => prev.filter((f) => f.projectId !== projectId));
      await idbDeleteProject(userId, projectId);
      onFlash?.(`Deleted "${target.name}"`);
    },
    [userId, onFlash],
  );

  const createEntry = useCallback(
    async (
      projectId: string,
      rawPath: string,
      kind: "file" | "folder",
      content = "",
    ): Promise<EditorFileEntry | null> => {
      const check = validateEditorPath(rawPath);
      if (!check.ok) {
        onFlash?.(check.reason);
        return null;
      }
      if (
        filesRef.current.some(
          (f) => f.projectId === projectId && f.path.toLowerCase() === check.path.toLowerCase(),
        )
      ) {
        onFlash?.(`"${check.path}" already exists.`);
        return null;
      }
      if (filesRef.current.filter((f) => f.projectId === projectId).length >= EDITOR_LIMITS.MAX_FILES_PER_PROJECT) {
        onFlash?.(`Maximum ${EDITOR_LIMITS.MAX_FILES_PER_PROJECT} files per project.`);
        return null;
      }

      const now = new Date().toISOString();
      const language = kind === "folder" ? "plaintext" : detectLanguageFromPath(check.path);
      const entry: EditorFileEntry = {
        id: makeId(),
        projectId,
        path: check.path,
        kind,
        language,
        content: kind === "folder" ? "" : content,
        byteSize: kind === "folder" ? 0 : utf8ByteLength(content),
        contentHash: kind === "folder" ? "" : await computeContentHash(content),
        revision: 0,
        updatedAt: now,
        dirty: true,
        loaded: true,
        syncStatus: "dirty",
      };
      filesRef.current = [...filesRef.current, entry];
      setFiles((prev) => [...prev, entry]);
      await idbPutFile(userId, entry);
      const saved = await persistFileNow(projectId, check.path);
      return saved.ok && saved.file ? saved.file : entry;
    },
    [userId, onFlash, persistFileNow],
  );

  const renamePath = useCallback(
    async (projectId: string, oldPath: string, rawNewPath: string): Promise<string | null> => {
      const check = validateEditorPath(rawNewPath);
      if (!check.ok) {
        onFlash?.(check.reason);
        return null;
      }
      const newPath = check.path;
      if (oldPath === newPath) return newPath;
      if (isDescendantPath(newPath, oldPath)) {
        onFlash?.("Cannot move a folder into itself.");
        return null;
      }
      const target = filesRef.current.find(
        (f) => f.projectId === projectId && f.path === oldPath,
      );
      if (!target) return null;

      const collision = filesRef.current.some(
        (f) =>
          f.projectId === projectId &&
          f.path !== oldPath &&
          !isDescendantPath(f.path, oldPath) &&
          f.path.toLowerCase() === newPath.toLowerCase(),
      );
      if (collision) {
        onFlash?.(`"${newPath}" already exists.`);
        return null;
      }

      const project = projectsRef.current.find((p) => p.id === projectId);
      if (!project?.localOnly && cloudAvailableRef.current !== false) {
        try {
          const res = await fetch(`/api/editor/projects/${projectId}/files`, {
            method: "POST",
            headers,
            body: JSON.stringify({ action: "rename", oldPath, newPath }),
          });
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as { error?: string };
            onFlash?.(body.error || "Could not rename path.");
            return null;
          }
        } catch {
          setSyncMode("offline");
        }
      }

      const affected = filesRef.current.filter(
        (f) =>
          f.projectId === projectId &&
          (f.path === oldPath || isDescendantPath(f.path, oldPath)),
      );
      for (const item of affected) {
        await idbDeleteFile(userId, projectId, item.path);
      }

      const remapped: EditorFileEntry[] = [];
      setFiles((prev) =>
        prev.map((f) => {
          if (f.projectId !== projectId) return f;
          const nextPath = remapMovedPath(f.path, oldPath, newPath);
          if (nextPath === f.path) return f;
          const updated: EditorFileEntry = {
            ...f,
            path: nextPath,
            language: f.kind === "folder" ? "plaintext" : detectLanguageFromPath(nextPath),
            updatedAt: new Date().toISOString(),
          };
          remapped.push(updated);
          return updated;
        }),
      );
      await idbPutFiles(userId, remapped);
      return newPath;
    },
    [headers, userId, onFlash],
  );

  const deletePath = useCallback(
    async (projectId: string, path: string) => {
      const project = projectsRef.current.find((p) => p.id === projectId);
      if (!project?.localOnly && cloudAvailableRef.current !== false) {
        try {
          const res = await fetch(
            `/api/editor/projects/${projectId}/files?path=${encodeURIComponent(path)}`,
            { method: "DELETE", headers: { "x-forge-user": userId } },
          );
          if (!res.ok && res.status !== 404) {
            onFlash?.("Cloud delete failed — removed locally.");
          }
        } catch {
          setSyncMode("offline");
        }
      }
      const removed = filesRef.current.filter(
        (f) =>
          f.projectId === projectId &&
          (f.path === path || isDescendantPath(f.path, path)),
      );
      for (const item of removed) {
        const tk = `${projectId}::${item.path}`;
        const t = saveTimersRef.current.get(tk);
        if (t) {
          clearTimeout(t);
          saveTimersRef.current.delete(tk);
        }
        await idbDeleteFile(userId, projectId, item.path);
      }
      setFiles((prev) =>
        prev.filter(
          (f) =>
            !(
              f.projectId === projectId &&
              (f.path === path || isDescendantPath(f.path, path))
            ),
        ),
      );
    },
    [userId, onFlash],
  );

  const importZip = useCallback(
    async (projectId: string, file: File) => {
      const buffer = new Uint8Array(await file.arrayBuffer());
      const result = await importProjectFromZip(buffer);
      if (!result.files.length) {
        onFlash?.(
          result.skipped.length
            ? `No text files imported (${result.skipped.length} skipped).`
            : "ZIP archive contained no supported text files.",
        );
        return { imported: 0, skipped: result.skipped.length };
      }

      const now = new Date().toISOString();
      const entries: EditorFileEntry[] = [];
      for (const item of result.files) {
        entries.push({
          id: makeId(),
          projectId,
          path: item.path,
          kind: "file",
          language: item.language,
          content: item.content,
          byteSize: item.byteSize,
          contentHash: await computeContentHash(item.content),
          revision: 1,
          updatedAt: now,
          dirty: false,
          loaded: true,
          syncStatus:
            cloudAvailableRef.current === false ? "local" : "synced",
        });
      }

      const project = projectsRef.current.find((p) => p.id === projectId);
      if (!project?.localOnly && cloudAvailableRef.current !== false) {
        // Upload in bounded chunks of 25 files to stay well under Worker CPU limits
        for (let i = 0; i < entries.length; i += 25) {
          const chunk = entries.slice(i, i + 25);
          const res = await fetch(`/api/editor/projects/${projectId}/files`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              action: "batch_import",
              files: chunk.map((f) => ({
                path: f.path,
                kind: "file",
                content: f.content,
                language: f.language,
              })),
            }),
          });
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as { error?: string };
            throw new Error(body.error || "Failed to upload imported ZIP files.");
          }
        }
      }

      // Merge into current state & cache
      const byPath = new Map(
        filesRef.current.filter((f) => f.projectId === projectId).map((f) => [f.path.toLowerCase(), f]),
      );
      for (const e of entries) byPath.set(e.path.toLowerCase(), e);
      const merged = Array.from(byPath.values());
      setFiles(merged);
      await idbClearProjectFiles(userId, projectId);
      await idbPutFiles(userId, merged);
      onFlash?.(
        `Imported ${result.files.length} file${result.files.length === 1 ? "" : "s"}${result.skipped.length ? ` (${result.skipped.length} skipped)` : ""}.`,
      );
      return { imported: result.files.length, skipped: result.skipped.length };
    },
    [headers, userId, onFlash],
  );

  const exportZip = useCallback(
    async (projectId: string) => {
      const project = projectsRef.current.find((p) => p.id === projectId);
      if (!project) return;
      const projectFiles = filesRef.current.filter(
        (f) => f.projectId === projectId && f.kind === "file",
      );
      const hydrated: Array<{ path: string; content: string }> = [];
      for (const f of projectFiles) {
        if (f.loaded || f.dirty) {
          hydrated.push({ path: f.path, content: f.content });
        } else {
          const loaded = await ensureFileLoaded(projectId, f.path);
          hydrated.push({ path: f.path, content: loaded?.content ?? "" });
        }
      }
      const archive = await exportProjectToZip(hydrated);
      const blob = new Blob([new Uint8Array(archive)], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const slug = project.name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "project";
      const a = document.createElement("a");
      a.href = url;
      a.download = `${slug}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onFlash?.(`Exported ${slug}.zip (${hydrated.length} files)`);
    },
    [ensureFileLoaded, onFlash],
  );

  const loadRevisions = useCallback(
    async (projectId: string, path: string) => {
      setLoadingRevisions(true);
      setRevisions([]);
      const project = projectsRef.current.find((p) => p.id === projectId);
      if (project?.localOnly || cloudAvailableRef.current === false) {
        setLoadingRevisions(false);
        return;
      }
      try {
        const res = await fetch(
          `/api/editor/projects/${projectId}/revisions?path=${encodeURIComponent(path)}`,
          { headers: { "x-forge-user": userId } },
        );
        if (res.ok) {
          const data = (await res.json()) as { revisions: EditorFileRevision[] };
          setRevisions(data.revisions ?? []);
        }
      } finally {
        setLoadingRevisions(false);
      }
    },
    [userId],
  );

  const restoreRevision = useCallback(
    async (projectId: string, path: string, revision: number) => {
      try {
        const res = await fetch(`/api/editor/projects/${projectId}/revisions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ path, revision }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          onFlash?.(body.error || "Could not restore revision.");
          return false;
        }
        const data = (await res.json()) as { file: EditorFileEntry };
        const restored: EditorFileEntry = {
          ...data.file,
          projectId,
          loaded: true,
          dirty: false,
          syncStatus: "synced",
        };
        setFiles((prev) =>
          prev.map((f) => (f.projectId === projectId && f.path === path ? restored : f)),
        );
        await idbPutFile(userId, restored);
        onFlash?.(`Restored ${path} from revision r${revision}.`);
        return true;
      } catch {
        onFlash?.("Could not restore revision while offline.");
        return false;
      }
    },
    [headers, userId, onFlash],
  );

  const hasDirtyFiles = useMemo(() => files.some((f) => f.dirty), [files]);

  // Unsaved-changes protection on tab close/reload
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasDirtyFiles) {
        e.preventDefault();
        e.returnValue = true;
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasDirtyFiles]);

  // Cleanup timers on unmount
  useEffect(() => {
    const timers = saveTimersRef.current;
    const draftTimers = draftTimersRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const t of draftTimers.values()) clearTimeout(t);
      draftTimers.clear();
    };
  }, []);

  const flushAllDirty = useCallback(async () => {
    const dirty = filesRef.current.filter((f) => f.dirty);
    const savedPaths: string[] = [];
    const errors: string[] = [];
    for (const f of dirty) {
      const res = await persistFileNow(f.projectId, f.path);
      if (res.ok) savedPaths.push(f.path);
      else if (res.error) errors.push(`${f.path}: ${res.error}`);
    }
    return { savedPaths, errors, ok: errors.length === 0 };
  }, [persistFileNow]);

  return {
    projects,
    files,
    loadingProjects,
    loadingFiles,
    syncMode,
    cloudNotice,
    hasDirtyFiles,
    revisions,
    loadingRevisions,
    loadProjects,
    ensureFileLoaded,
    updateFileContent,
    persistFileNow,
    flushAllDirty,
    createProject,
    deleteProject,
    createEntry,
    renamePath,
    deletePath,
    importZip,
    exportZip,
    loadRevisions,
    restoreRevision,
  };
}

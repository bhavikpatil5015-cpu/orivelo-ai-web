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
  idbDeleteCheckpoint,
  idbDeleteFile,
  idbDeleteProject,
  idbListCheckpoints,
  idbListFiles,
  idbListProjects,
  idbPutCheckpoint,
  idbPutFile,
  idbPutFiles,
  idbPutProject,
} from "@/lib/editor/indexeddb";
import { buildTemplateFiles, type ProjectTemplateId } from "@/lib/editor/templates";
import { exportProjectToZip, importProjectFromZip } from "@/lib/editor/zip";
import { ProjectCodeGraph } from "@/lib/editor/codegraph";
import {
  isSensitiveFilePath,
  prepareMultiFileProposal,
  validatePreparedChanges,
} from "@/lib/editor/patch-engine";
import { createBrowserIsolatedExecutor } from "@/lib/editor/browser-test-runner";
import { buildRegressionPlan, runRegressionPlan } from "@/lib/editor/regression-runner";
import type {
  EditorCheckpoint,
  EditorCheckpointEntry,
  EditorFileEntry,
  EditorFileRevision,
  EditorProject,
  MultiFileApplyProgress,
  MultiFileEditProposal,
  ProposalChangeInput,
} from "@/lib/editor/types";
import { makeId } from "@/lib/workspace";

export type EditorSyncMode =
  | "cloud"
  | "local"
  | "syncing"
  | "offline"
  | "conflict"
  | "error";

const AUTOSAVE_DELAY_MS = 1400;

export function useEditorStore(
  userId: string,
  activeProjectId: string | null,
  onFlash?: (message: string) => void,
  options?: {
    enabled?: boolean;
    onProjectIdReplaced?: (oldId: string, newId: string) => void;
  },
) {
  const enabled = options?.enabled ?? true;
  const onProjectIdReplacedRef = useRef(options?.onProjectIdReplaced);
  useEffect(() => {
    onProjectIdReplacedRef.current = options?.onProjectIdReplaced;
  }, [options?.onProjectIdReplaced]);

  const [projects, setProjects] = useState<EditorProject[]>([]);
  const [files, setFiles] = useState<EditorFileEntry[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [syncMode, setSyncMode] = useState<EditorSyncMode>("local");
  const [cloudNotice, setCloudNotice] = useState<string>("");
  const [revisions, setRevisions] = useState<EditorFileRevision[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [checkpoints, setCheckpoints] = useState<EditorCheckpoint[]>([]);
  const [applyProgress, setApplyProgress] = useState<MultiFileApplyProgress | null>(null);
  const saveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const draftTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const dirtyCacheRef = useRef<Map<string, EditorFileEntry>>(new Map());
  const syncingLocalIdsRef = useRef<Set<string>>(new Set());
  const inflightCreatesRef = useRef<
    Map<string, Promise<{ project: EditorProject; initialFile: string | null } | null>>
  >(new Map());
  const codeGraphRef = useRef<ProjectCodeGraph>(new ProjectCodeGraph());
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

  const syncLocalProjectToCloud = useCallback(
    async (localProjectId: string): Promise<EditorProject | null> => {
      if (syncingLocalIdsRef.current.has(localProjectId)) return null;
      const localProj = projectsRef.current.find(
        (p) => p.id === localProjectId && p.localOnly,
      );
      if (!localProj || cloudAvailableRef.current === false) return null;
      syncingLocalIdsRef.current.add(localProjectId);
      try {
        const localFiles = await idbListFiles(userId, localProjectId);
        const createRes = await fetch("/api/editor/projects", {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: localProj.name,
            description: localProj.description,
            template: "empty",
          }),
        });
        if (!createRes.ok) return null;
        const createdData = (await createRes.json()) as {
          project: EditorProject;
          files: EditorFileEntry[];
        };
        const cloudProj = createdData.project;
        const uploadables = localFiles.map((f) => ({
          path: f.path,
          kind: f.kind,
          content: f.kind === "folder" ? "" : f.content,
          language: f.language,
        }));
        for (let i = 0; i < uploadables.length; i += 25) {
          const chunk = uploadables.slice(i, i + 25);
          const upRes = await fetch(`/api/editor/projects/${cloudProj.id}/files`, {
            method: "POST",
            headers,
            body: JSON.stringify({ action: "batch_import", files: chunk }),
          });
          if (!upRes.ok) {
            throw new Error("batch_sync_failed");
          }
        }
        const migratedFiles: EditorFileEntry[] = localFiles.map((f) => ({
          ...f,
          projectId: cloudProj.id,
          dirty: false,
          syncStatus: "synced",
        }));
        await idbDeleteProject(userId, localProjectId);
        await idbPutProject(cloudProj);
        await idbPutFiles(userId, migratedFiles);

        projectsRef.current = [
          cloudProj,
          ...projectsRef.current.filter((p) => p.id !== localProjectId),
        ];
        setProjects(projectsRef.current);
        if (activeProjectIdRef.current === localProjectId) {
          filesRef.current = migratedFiles;
          setFiles(migratedFiles);
        }
        onProjectIdReplacedRef.current?.(localProjectId, cloudProj.id);
        return cloudProj;
      } catch {
        return null;
      } finally {
        syncingLocalIdsRef.current.delete(localProjectId);
      }
    },
    [headers, userId],
  );

  const loadProjects = useCallback(async () => {
    setLoadingProjects(true);
    // 1. Instant local cache load
    const localProjects = await idbListProjects(userId);
    if (localProjects.length > 0) {
      projectsRef.current = localProjects;
      setProjects(localProjects);
    }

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
        projectsRef.current = merged;
        setProjects(merged);
        for (const p of remote) await idbPutProject(p);
        // Safely migrate any localOnly projects created while offline/pending
        for (const lp of localOnly) {
          void syncLocalProjectToCloud(lp.id);
        }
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
  }, [userId, syncLocalProjectToCloud]);

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => {
      void loadProjects();
    }, 0);
    return () => clearTimeout(timer);
  }, [enabled, loadProjects]);

  const loadProjectFiles = useCallback(
    async (projectId: string) => {
      setLoadingFiles(true);
      const localFiles = await idbListFiles(userId, projectId);
      if (activeProjectIdRef.current !== projectId) return;
      if (localFiles.length > 0) {
        filesRef.current = localFiles;
        setFiles(localFiles);
        void codeGraphRef.current.indexProject(projectId, localFiles);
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
          // Also preserve any keystrokes typed while the network request was in flight.
          for (const f of filesRef.current) {
            if (f.projectId === projectId && f.dirty) {
              dirtyMap.set(f.path, f);
            }
          }
          for (const [k, f] of dirtyCacheRef.current.entries()) {
            if (k.startsWith(`${projectId}::`) && f.dirty) {
              dirtyMap.set(f.path, f);
            }
          }
          const cachedContentMap = new Map(
            localFiles.filter((f) => f.loaded).map((f) => [f.path, f]),
          );
          const merged: EditorFileEntry[] = (data.files ?? []).map((remote) => {
            const dirty = dirtyMap.get(remote.path);
            if (dirty) {
              // Never silently stamp remote.revision onto stale local dirty content —
              // preserve the user's base revision and flag conflict so remote edits aren't lost.
              const hasRemoteDrift =
                dirty.revision > 0 &&
                dirty.revision !== remote.revision &&
                dirty.contentHash !== remote.contentHash;
              if (hasRemoteDrift) {
                setSyncMode("conflict");
                return {
                  ...remote,
                  content: dirty.content,
                  byteSize: dirty.byteSize,
                  revision: dirty.revision,
                  dirty: true,
                  loaded: true,
                  syncStatus: "conflict",
                };
              }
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
          void codeGraphRef.current.indexProject(projectId, merged);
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
        setCheckpoints([]);
        return;
      }
      void loadProjectFiles(activeProjectId);
      void idbListCheckpoints(userId, activeProjectId).then((cps) => {
        if (activeProjectIdRef.current === activeProjectId) {
          setCheckpoints(cps);
        }
      });
    }, 0);
    return () => clearTimeout(timer);
  }, [activeProjectId, loadProjectFiles, userId]);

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
        if (!res.ok) return null;
        const data = (await res.json()) as { file: EditorFileEntry };
        const current = filesRef.current.find(f => f.projectId === projectId && f.path === path);
        if (!current || data.file.projectId !== projectId || data.file.path !== path) return null;
        if (current.dirty || current.revision > data.file.revision) return current.loaded || current.dirty ? current : null;
        const hydrated: EditorFileEntry = {
          ...data.file,
          loaded: true,
          dirty: false,
          syncStatus: "synced",
        };
        filesRef.current = filesRef.current.map((f) =>
          f.projectId === projectId && f.path === path && !f.dirty ? hydrated : f,
        );
        setFiles(filesRef.current);
        void codeGraphRef.current.indexFile(projectId, path, hydrated.content);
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
      opts?: { forceOverwrite?: boolean },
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
      const target =
        filesRef.current.find((f) => f.projectId === projectId && f.path === path) ??
        dirtyCacheRef.current.get(timerKey);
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
        dirtyCacheRef.current.delete(timerKey);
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
            expectedRevision: opts?.forceOverwrite
              ? null
              : target.revision > 0
                ? target.revision
                : null,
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
          dirtyCacheRef.current.delete(timerKey);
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
          projectsRef.current = projectsRef.current.map((p) =>
            p.id === projectId
              ? { ...p, revision: data.file.projectRevision, updatedAt: data.file.updatedAt }
              : p,
          );
          setProjects(projectsRef.current);
          setSyncMode("cloud");
          await idbPutFile(userId, synced);
          return { ok: true, file: synced, mode: "cloud" };
        } else {
          const body = (await res.json().catch(() => ({}))) as {
            code?: string;
            error?: string;
          };
          if (body.code === "revision_conflict") {
            filesRef.current = filesRef.current.map((f) =>
              f.projectId === projectId && f.path === path
                ? { ...f, syncStatus: "conflict" }
                : f,
            );
            setFiles(filesRef.current);
            setSyncMode("conflict");
            const msg = "File changed elsewhere. Review conflict before saving.";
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
        dirtyCacheRef.current.set(`${projectId}::${path}`, entryToRender);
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
            void codeGraphRef.current.indexFile(projectId, path, content);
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
      idempotencyKey?: string,
    ): Promise<{ project: EditorProject; initialFile: string | null } | null> => {
      const cleanName = name.trim();
      if (!cleanName) return null;

      // Deduplicate concurrent identical create_project calls (double-click / retry race).
      const dedupKey = idempotencyKey?.trim() || `${userId}::${cleanName.toLowerCase()}::${template}`;
      const existingInflight = inflightCreatesRef.current.get(dedupKey);
      if (existingInflight) return existingInflight;

      const task = (async (): Promise<{ project: EditorProject; initialFile: string | null } | null> => {
      // Try cloud first
      if (cloudAvailableRef.current !== false) {
        try {
          const reqHeaders: Record<string, string> = { ...headers };
          if (idempotencyKey?.trim()) {
            reqHeaders["Idempotency-Key"] = idempotencyKey.trim().slice(0, 128);
          }
          const res = await fetch("/api/editor/projects", {
            method: "POST",
            headers: reqHeaders,
            body: JSON.stringify({
              name: cleanName,
              template,
              description,
              ...(idempotencyKey?.trim() ? { idempotencyKey: idempotencyKey.trim().slice(0, 128) } : {}),
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              project: EditorProject;
              files: EditorFileEntry[];
            };
            cloudAvailableRef.current = true;
            setSyncMode("cloud");
            projectsRef.current = [
              data.project,
              ...projectsRef.current.filter((p) => p.id !== data.project.id),
            ];
            filesRef.current = data.files ?? [];
            setProjects((prev) => [
              data.project,
              ...prev.filter((p) => p.id !== data.project.id),
            ]);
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
      })();

      inflightCreatesRef.current.set(dedupKey, task);
      try {
        return await task;
      } finally {
        inflightCreatesRef.current.delete(dedupKey);
      }
    },
    [headers, userId, onFlash],
  );

  const renameProject = useCallback(
    async (projectId: string, rawName: string): Promise<boolean> => {
      const cleanName = rawName.trim().slice(0, 120);
      if (!cleanName) return false;
      const target = projectsRef.current.find((p) => p.id === projectId);
      if (!target) return false;
      if (target.name === cleanName) return true;

      let updatedProject: EditorProject = {
        ...target,
        name: cleanName,
        updatedAt: new Date().toISOString(),
      };
      if (!target.localOnly && cloudAvailableRef.current !== false) {
        try {
          const res = await fetch(`/api/editor/projects/${projectId}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ name: cleanName }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project: EditorProject };
            updatedProject = data.project;
          } else {
            const body = (await res.json().catch(() => ({}))) as { error?: string };
            onFlash?.(body.error || "Could not rename project.");
            return false;
          }
        } catch {
          setSyncMode("offline");
        }
      }
      projectsRef.current = projectsRef.current.map((p) =>
        p.id === projectId ? updatedProject : p,
      );
      setProjects(projectsRef.current);
      await idbPutProject(updatedProject);
      onFlash?.(`Renamed project to "${cleanName}"`);
      return true;
    },
    [headers, onFlash],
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
      for (const k of Array.from(dirtyCacheRef.current.keys())) {
        if (k.startsWith(`${projectId}::`)) dirtyCacheRef.current.delete(k);
      }
      projectsRef.current = projectsRef.current.filter((p) => p.id !== projectId);
      setProjects(projectsRef.current);
      if (activeProjectIdRef.current === projectId) {
        filesRef.current = [];
        setFiles([]);
      }
      await idbDeleteProject(userId, projectId);
      onFlash?.(`Deleted "${target.name}"`);
    },
    [userId, onFlash],
  );

  const createEntryVerified = useCallback(
    async (
      projectId: string,
      rawPath: string,
      kind: "file" | "folder",
      content = "",
    ): Promise<{
      ok: boolean;
      entry: EditorFileEntry | null;
      mode?: "cloud" | "local";
      error?: string;
    }> => {
      const check = validateEditorPath(rawPath);
      if (!check.ok) {
        onFlash?.(check.reason);
        return { ok: false, entry: null, error: check.reason };
      }
      if (
        filesRef.current.some(
          (f) => f.projectId === projectId && f.path.toLowerCase() === check.path.toLowerCase(),
        )
      ) {
        const msg = `"${check.path}" already exists.`;
        onFlash?.(msg);
        return { ok: false, entry: null, error: msg };
      }
      if (filesRef.current.filter((f) => f.projectId === projectId).length >= EDITOR_LIMITS.MAX_FILES_PER_PROJECT) {
        const msg = `Maximum ${EDITOR_LIMITS.MAX_FILES_PER_PROJECT} files per project.`;
        onFlash?.(msg);
        return { ok: false, entry: null, error: msg };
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
      if (filesRef.current.some(f => f.projectId === projectId && f.path.toLowerCase() === entry.path.toLowerCase())) {
        const msg = `"${entry.path}" already exists.`;
        onFlash?.(msg);
        return { ok: false, entry: null, error: msg };
      }
      filesRef.current = [...filesRef.current, entry];
      setFiles((prev) => [...prev, entry]);
      if (kind === "file") {
        void codeGraphRef.current.indexFile(projectId, check.path, content);
      }
      await idbPutFile(userId, entry);
      const saved = await persistFileNow(projectId, check.path);
      if (saved.ok && saved.file) {
        return { ok: true, entry: saved.file, mode: saved.mode };
      }
      return {
        ok: false,
        entry,
        error: saved.error ?? `Could not verify save for "${check.path}".`,
      };
    },
    [userId, onFlash, persistFileNow],
  );

  const createEntry = useCallback(
    async (
      projectId: string,
      rawPath: string,
      kind: "file" | "folder",
      content = "",
    ): Promise<EditorFileEntry | null> => {
      const res = await createEntryVerified(projectId, rawPath, kind, content);
      return res.entry;
    },
    [createEntryVerified],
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
          onFlash?.("Cloud operation could not be verified. Refresh before retrying.");
          return null;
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
      const nextFiles = filesRef.current.map((f) => {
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
        const oldKey = `${projectId}::${f.path}`;
        const cached = dirtyCacheRef.current.get(oldKey);
        if (cached) {
          dirtyCacheRef.current.delete(oldKey);
          dirtyCacheRef.current.set(`${projectId}::${nextPath}`, updated);
        }
        return updated;
      });
      filesRef.current = nextFiles;
      setFiles(nextFiles);
      void codeGraphRef.current.renamePath(projectId, oldPath, newPath);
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
            onFlash?.("Cloud delete failed. Local file preserved.");
            return false;
          }
        } catch {
          setSyncMode("offline");
          onFlash?.("Cloud delete could not be verified. Local file preserved; refresh before retrying.");
          return false;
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
        const dt = draftTimersRef.current.get(tk);
        if (dt) {
          clearTimeout(dt);
          draftTimersRef.current.delete(tk);
        }
        dirtyCacheRef.current.delete(tk);
        void codeGraphRef.current.removeFile(projectId, item.path);
        await idbDeleteFile(userId, projectId, item.path);
      }
      filesRef.current = filesRef.current.filter(
        (f) =>
          !(
            f.projectId === projectId &&
            (f.path === path || isDescendantPath(f.path, path))
          ),
      );
      setFiles(filesRef.current);
      return true;
    },
    [userId, onFlash],
  );

  const buildUniqueCopyPath = useCallback(
    (projectId: string, desiredPath: string, isFolder: boolean): string => {
      const existing = new Set(
        filesRef.current
          .filter((f) => f.projectId === projectId)
          .map((f) => f.path.toLowerCase()),
      );
      if (!existing.has(desiredPath.toLowerCase())) return desiredPath;
      const slashIdx = desiredPath.lastIndexOf("/");
      const dir = slashIdx === -1 ? "" : desiredPath.slice(0, slashIdx);
      const name = slashIdx === -1 ? desiredPath : desiredPath.slice(slashIdx + 1);
      const dotIdx = !isFolder ? name.lastIndexOf(".") : -1;
      const stem = dotIdx > 0 ? name.slice(0, dotIdx) : name;
      const ext = dotIdx > 0 ? name.slice(dotIdx) : "";
      for (let i = 1; i <= 99; i++) {
        const suffix = i === 1 ? ".copy" : `.copy.${i}`;
        const candidateName = `${stem}${suffix}${ext}`;
        const candidate = dir ? `${dir}/${candidateName}` : candidateName;
        if (!existing.has(candidate.toLowerCase())) return candidate;
      }
      return `${desiredPath}.${Date.now().toString().slice(-4)}`;
    },
    [],
  );

  const duplicateEntry = useCallback(
    async (projectId: string, sourcePath: string): Promise<string | null> => {
      const source = filesRef.current.find(
        (f) => f.projectId === projectId && f.path === sourcePath,
      );
      if (!source) return null;
      const targetPath = buildUniqueCopyPath(
        projectId,
        sourcePath,
        source.kind === "folder",
      );
      if (source.kind === "file") {
        const hydrated = await ensureFileLoaded(projectId, sourcePath);
        const created = await createEntry(
          projectId,
          targetPath,
          "file",
          hydrated?.content ?? source.content,
        );
        if (created) onFlash?.(`Duplicated "${sourcePath}" → "${created.path}"`);
        return created?.path ?? null;
      }
      const createdFolder = await createEntry(projectId, targetPath, "folder");
      if (!createdFolder) return null;
      const descendants = filesRef.current.filter(
        (f) => f.projectId === projectId && isDescendantPath(f.path, sourcePath),
      );
      for (const child of descendants) {
        const destChild = `${targetPath}${child.path.slice(sourcePath.length)}`;
        if (child.kind === "folder") {
          await createEntry(projectId, destChild, "folder");
        } else {
          const loaded = await ensureFileLoaded(projectId, child.path);
          await createEntry(projectId, destChild, "file", loaded?.content ?? child.content);
        }
      }
      onFlash?.(`Duplicated folder "${sourcePath}" → "${targetPath}"`);
      return targetPath;
    },
    [buildUniqueCopyPath, createEntry, ensureFileLoaded, onFlash],
  );

  const copyEntryTo = useCallback(
    async (
      projectId: string,
      sourcePath: string,
      targetFolder: string,
    ): Promise<string | null> => {
      const source = filesRef.current.find(
        (f) => f.projectId === projectId && f.path === sourcePath,
      );
      if (!source) return null;
      if (
        source.kind === "folder" &&
        (targetFolder === sourcePath || isDescendantPath(targetFolder, sourcePath))
      ) {
        onFlash?.("Cannot copy a folder into itself.");
        return null;
      }
      const base = sourcePath.split("/").pop() ?? sourcePath;
      const desired = targetFolder ? `${targetFolder}/${base}` : base;
      const targetPath = buildUniqueCopyPath(
        projectId,
        desired,
        source.kind === "folder",
      );
      if (source.kind === "file") {
        const hydrated = await ensureFileLoaded(projectId, sourcePath);
        const created = await createEntry(
          projectId,
          targetPath,
          "file",
          hydrated?.content ?? source.content,
        );
        if (created) onFlash?.(`Copied to "${created.path}"`);
        return created?.path ?? null;
      }
      const createdFolder = await createEntry(projectId, targetPath, "folder");
      if (!createdFolder) return null;
      const descendants = filesRef.current.filter(
        (f) => f.projectId === projectId && isDescendantPath(f.path, sourcePath),
      );
      for (const child of descendants) {
        const destChild = `${targetPath}${child.path.slice(sourcePath.length)}`;
        if (child.kind === "folder") {
          await createEntry(projectId, destChild, "folder");
        } else {
          const loaded = await ensureFileLoaded(projectId, child.path);
          await createEntry(projectId, destChild, "file", loaded?.content ?? child.content);
        }
      }
      onFlash?.(`Copied folder to "${targetPath}"`);
      return targetPath;
    },
    [buildUniqueCopyPath, createEntry, ensureFileLoaded, onFlash],
  );

  const resolveConflictLoadCloud = useCallback(
    async (projectId: string, path: string): Promise<boolean> => {
      try {
        const res = await fetch(
          `/api/editor/projects/${projectId}/files?path=${encodeURIComponent(path)}`,
          { headers: { "x-forge-user": userId } },
        );
        if (!res.ok) return false;
        const data = (await res.json()) as { file: EditorFileEntry };
        const fresh: EditorFileEntry = {
          ...data.file,
          loaded: true,
          dirty: false,
          syncStatus: "synced",
        };
        dirtyCacheRef.current.delete(`${projectId}::${path}`);
        filesRef.current = filesRef.current.map((f) =>
          f.projectId === projectId && f.path === path ? fresh : f,
        );
        setFiles(filesRef.current);
        setSyncMode("cloud");
        await idbPutFile(userId, fresh);
        onFlash?.(`Loaded latest cloud version of "${path}".`);
        return true;
      } catch {
        onFlash?.("Could not load cloud version while offline.");
        return false;
      }
    },
    [userId, onFlash],
  );

  const resolveConflictOverwriteCloud = useCallback(
    async (projectId: string, path: string): Promise<boolean> => {
      const res = await persistFileNow(projectId, path, { forceOverwrite: true });
      if (res.ok) {
        onFlash?.(`Saved your version of "${path}" to cloud.`);
      }
      return res.ok;
    },
    [persistFileNow, onFlash],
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
      filesRef.current = merged;
      setFiles(merged);
      void codeGraphRef.current.indexProject(projectId, merged);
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
        (f) =>
          f.projectId === projectId &&
          f.kind === "file" &&
          !isSensitiveFilePath(f.path),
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
        dirtyCacheRef.current.delete(`${projectId}::${path}`);
        filesRef.current = filesRef.current.map((f) =>
          f.projectId === projectId && f.path === path ? restored : f,
        );
        setFiles(filesRef.current);
        void codeGraphRef.current.indexFile(projectId, path, restored.content);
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
    const seen = new Set<string>();
    const dirty: EditorFileEntry[] = [];
    for (const f of filesRef.current) {
      if (f.dirty) {
        const k = `${f.projectId}::${f.path}`;
        seen.add(k);
        dirty.push(f);
      }
    }
    for (const [k, f] of dirtyCacheRef.current.entries()) {
      if (!seen.has(k) && f.dirty) {
        dirty.push(f);
      }
    }
    const savedPaths: string[] = [];
    const errors: string[] = [];
    for (const f of dirty) {
      const res = await persistFileNow(f.projectId, f.path);
      if (res.ok) savedPaths.push(f.path);
      else if (res.error) errors.push(`${f.path}: ${res.error}`);
    }
    return { savedPaths, errors, ok: errors.length === 0 };
  }, [persistFileNow]);

  const retrieveProjectIntelligence = useCallback(
    (projectId: string, query: string, activeFilePath?: string | null) => {
      return codeGraphRef.current.retrieveRelevantContext(projectId, query, {
        activeFilePath,
        maxFiles: 4,
        maxSnippetChars: 2200,
      });
    },
    [],
  );

  const prepareProposal = useCallback(
    async (
      projectId: string,
      input: {
        proposalId?: string;
        proposalProjectId?: string;
        summary: string;
        changes: ReadonlyArray<ProposalChangeInput>;
      },
    ): Promise<MultiFileEditProposal> => {
      // Ensure any existing target files are loaded from cloud before diffing/patching
      for (const ch of input.changes) {
        const existing = filesRef.current.find(
          (f) => f.projectId === projectId && f.path === ch.path,
        );
        if (existing && existing.kind === "file" && !existing.loaded) {
          await ensureFileLoaded(projectId, ch.path);
        }
      }
      const proj = projectsRef.current.find((p) => p.id === projectId);
      return prepareMultiFileProposal({
        proposalId: input.proposalId ?? makeId(),
        projectId,
        proposalProjectId: input.proposalProjectId,
        projectRevision: proj?.revision ?? 1,
        summary: input.summary,
        changes: input.changes,
        files: filesRef.current,
        codeGraph: codeGraphRef.current,
      });
    },
    [ensureFileLoaded],
  );

  const restoreCheckpointEntries = useCallback(
    async (
      projectId: string,
      entries: ReadonlyArray<EditorCheckpointEntry>,
    ): Promise<{
      ok: boolean;
      restoredPaths: string[];
      deletedPaths: string[];
      renamedPaths: Array<{ oldPath: string; newPath: string }>;
      error?: string;
    }> => {
      const restoredPaths: string[] = [];
      const deletedPaths: string[] = [];
      const renamedPaths: Array<{ oldPath: string; newPath: string }> = [];
      try {
        for (const entry of [...entries].reverse()) {
          if (entry.renamedFrom) {
            const currentAtTarget = filesRef.current.find(
              (f) => f.projectId === projectId && f.path === entry.path,
            );
            if (currentAtTarget) {
              const moved = await renamePath(projectId, entry.path, entry.renamedFrom);
              if (!moved) throw new Error(`Could not restore ${entry.path}.`);
              renamedPaths.push({ oldPath: entry.path, newPath: moved });
            }
            continue;
          }
          if (!entry.existed) {
            const created = filesRef.current.find(
              (f) => f.projectId === projectId && f.path === entry.path,
            );
            if (created) {
              if (!await deletePath(projectId, entry.path)) throw new Error(`Could not remove ${entry.path} during rollback.`);
              deletedPaths.push(entry.path);
            }
            continue;
          }
          const existing = filesRef.current.find(
            (f) => f.projectId === projectId && f.path === entry.path,
          );
          if (!existing) {
            const recreated = await createEntryVerified(
              projectId,
              entry.path,
              entry.kind,
              entry.content,
            );
            if (!recreated.ok) throw new Error(recreated.error ?? `Could not recreate ${entry.path}.`);
            restoredPaths.push(entry.path);
          } else if (existing.kind === "file") {
            updateFileContent(projectId, entry.path, entry.content);
            const saved = await persistFileNow(projectId, entry.path);
            if (!saved.ok) throw new Error(saved.error ?? `Could not restore ${entry.path}.`);
            restoredPaths.push(entry.path);
          }
        }
        await codeGraphRef.current.indexProject(
          projectId,
          filesRef.current.filter((f) => f.projectId === projectId),
        );
        return { ok: true, restoredPaths, deletedPaths, renamedPaths };
      } catch (err) {
        return {
          ok: false,
          restoredPaths,
          deletedPaths,
          renamedPaths,
          error: err instanceof Error ? err.message : "Rollback failed.",
        };
      }
    },
    [createEntryVerified, deletePath, persistFileNow, renamePath, updateFileContent],
  );

  const applyMultiFileProposal = useCallback(
    async (
      projectId: string,
      proposal: MultiFileEditProposal,
      options?: {
        selectedPaths?: ReadonlyArray<string>;
        overwriteConflicts?: boolean;
        signal?: AbortSignal;
      },
    ): Promise<{
      ok: boolean;
      checkpointId?: string;
      appliedPaths: string[];
      renamedPaths: Array<{ oldPath: string; newPath: string }>;
      deletedPaths: string[];
      cancelled?: boolean;
      testsExecuted?: boolean;
      testsPassed?: number;
      testsFailed?: number;
      error?: string;
    }> => {
      if (proposal.projectId !== projectId) {
        return {
          ok: false,
          appliedPaths: [],
          renamedPaths: [],
          deletedPaths: [],
          error: "Cross-project modification blocked.",
        };
      }
      const selectedSet = options?.selectedPaths
        ? new Set(options.selectedPaths)
        : null;
      const preparedList = (proposal.prepared ?? []).filter((p) =>
        selectedSet ? selectedSet.has(p.path) : p.selected,
      );
      if (preparedList.length === 0) {
        return {
          ok: false,
          appliedPaths: [],
          renamedPaths: [],
          deletedPaths: [],
          error: "No valid changes selected to apply.",
        };
      }

      const blocking = preparedList.find(
        (p) =>
          Boolean(p.error) ||
          (!options?.overwriteConflicts && (p.dirtyConflict || p.revisionConflict)),
      );
      if (blocking) {
        return {
          ok: false,
          appliedPaths: [],
          renamedPaths: [],
          deletedPaths: [],
          error:
            blocking.error ??
            `Conflict on ${blocking.path}: preserve or overwrite unsaved/concurrent edits first.`,
        };
      }

      const staleReview = validatePreparedChanges(projectId, preparedList, filesRef.current);
      if (staleReview) return { ok: false, appliedPaths: [], renamedPaths: [], deletedPaths: [], error: staleReview };

      const checkpointEntries: EditorCheckpointEntry[] = [];
      const checkpointId = makeId();
      let durableTask: { id: string; fencingToken: number } | null = null;
      const journalCall = async (payload: Record<string, unknown>) => {
        try {
          const res = await fetch("/api/editor/tasks", {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
          });
          if (!res.ok) return null;
          return (await res.json()) as {
            task?: { id: string; fencingToken: number } | null;
            ok?: boolean;
          };
        } catch {
          return null;
        }
      };
      const createdDurable = await journalCall({
        action: "create",
        projectId,
        kind: "multi_file_patch",
        payload: { proposalId: proposal.id, total: preparedList.length },
      });
      if (createdDurable?.task?.id) {
        durableTask = {
          id: createdDurable.task.id,
          fencingToken: createdDurable.task.fencingToken,
        };
      }
      const checkpointSnapshot = (): EditorCheckpoint => ({
        id: checkpointId, projectId, userId, proposalId: proposal.id,
        summary: proposal.summary || `Updated ${preparedList.length} file(s)`,
        entries: [...checkpointEntries], createdAt: new Date().toISOString(),
      });
      const appliedPaths: string[] = [];
      const renamedPaths: Array<{ oldPath: string; newPath: string }> = [];
      const deletedPaths: string[] = [];

      const setProgress = (next: MultiFileApplyProgress) => {
        setApplyProgress(next);
      };

      setProgress({
        proposalId: proposal.id,
        status: "applying",
        total: preparedList.length,
        completed: 0,
        currentPath: preparedList[0]?.path,
      });

      try {
        for (let i = 0; i < preparedList.length; i++) {
          const item = preparedList[i]!;
          if (options?.signal?.aborted) {
            throw new Error("CANCELLED");
          }
          setProgress({
            proposalId: proposal.id,
            status: "applying",
            total: preparedList.length,
            completed: i,
            currentPath: item.path,
          });

          const staleItem = validatePreparedChanges(projectId, [item], filesRef.current);
          if (staleItem) throw new Error(staleItem);
          const existing = filesRef.current.find(
            (f) => f.projectId === projectId && f.path === item.path,
          );

          if (item.operation === "create") {
            checkpointEntries.push({
              path: item.path,
              existed: false,
              kind: "file",
              language: item.language,
              content: "",
              revision: 0,
            });
            try { await idbPutCheckpoint(checkpointSnapshot()); }
            catch (error) { checkpointEntries.pop(); throw error; }
            const created = await createEntryVerified(
              projectId,
              item.path,
              "file",
              item.proposedContent,
            );
            if (!created.ok) {
              if (!created.entry) checkpointEntries.pop();
              throw new Error(created.error ?? `Failed to create ${item.path}`);
            }
            appliedPaths.push(item.path);
          } else if (item.operation === "modify") {
            if (!existing) throw new Error(`Missing file ${item.path}`);
            checkpointEntries.push({
              path: item.path,
              existed: true,
              kind: existing.kind,
              language: existing.language,
              content: existing.content,
              revision: existing.revision,
            });
            try { await idbPutCheckpoint(checkpointSnapshot()); }
            catch (error) { checkpointEntries.pop(); throw error; }
            updateFileContent(projectId, item.path, item.proposedContent);
            const saved = await persistFileNow(projectId, item.path);
            if (!saved.ok) {
              throw new Error(saved.error ?? `Failed to save ${item.path}`);
            }
            appliedPaths.push(item.path);
          } else if (item.operation === "rename") {
            if (!existing || !item.targetPath) {
              throw new Error(`Cannot rename ${item.path}`);
            }
            checkpointEntries.push({
              path: item.targetPath,
              existed: true,
              kind: existing.kind,
              language: existing.language,
              content: existing.content,
              revision: existing.revision,
              renamedFrom: item.path,
            });
            try { await idbPutCheckpoint(checkpointSnapshot()); }
            catch (error) { checkpointEntries.pop(); throw error; }
            const moved = await renamePath(projectId, item.path, item.targetPath);
            if (!moved) throw new Error(`Failed to rename ${item.path} to ${item.targetPath}`);
            renamedPaths.push({ oldPath: item.path, newPath: moved });
          } else if (item.operation === "delete") {
            if (!existing) throw new Error(`Missing file ${item.path}`);
            checkpointEntries.push({
              path: item.path,
              existed: true,
              kind: existing.kind,
              language: existing.language,
              content: existing.content,
              revision: existing.revision,
            });
            try { await idbPutCheckpoint(checkpointSnapshot()); }
            catch (error) { checkpointEntries.pop(); throw error; }
            if (!await deletePath(projectId, item.path)) throw new Error(`Could not delete ${item.path}.`);
            deletedPaths.push(item.path);
          }

          // Persist incremental durable checkpoint after each applied mutation so crashes
          // mid-batch can recover/rollback accurately on reload or lease expiry.
          if (durableTask) {
            void journalCall({
              action: "checkpoint",
              taskId: durableTask.id,
              fencingToken: durableTask.fencingToken,
              stepIndex: i + 1,
              completedStepIds: [...appliedPaths, ...renamedPaths.map((r) => r.newPath), ...deletedPaths],
              hasMutations: true,
              payload: { checkpointId, lastPath: item.path },
            });
          }
        }

        const checkpoint = checkpointSnapshot();
        await idbPutCheckpoint(checkpoint);
        setCheckpoints((prev) => [checkpoint, ...prev].slice(0, 20));
        await codeGraphRef.current.indexProject(
          projectId,
          filesRef.current.filter((f) => f.projectId === projectId),
        );
        if (durableTask) {
          void journalCall({
            action: "checkpoint",
            taskId: durableTask.id,
            fencingToken: durableTask.fencingToken,
            stepIndex: preparedList.length,
            completedStepIds: [...appliedPaths, ...renamedPaths.map((r) => r.newPath), ...deletedPaths],
            hasMutations: true,
            payload: { checkpointId: checkpoint.id },
          }).then(() =>
            journalCall({
              action: "finish",
              taskId: durableTask!.id,
              fencingToken: durableTask!.fencingToken,
              status: "completed",
            }),
          );
        }
        // Execute affected JS regression tests in the isolated browser sandbox and
        // clearly separate executed JS test results from static-only Blood validation.
        let verificationNote = "";
        let testsExecuted = false;
        let testsPassed = 0;
        let testsFailed = 0;
        const changedPaths = [...appliedPaths, ...renamedPaths.map((r) => r.newPath), ...deletedPaths];
        try {
          const projectFiles = filesRef.current
            .filter((f) => f.projectId === projectId && f.kind === "file" && f.loaded)
            .slice(0, 100);
          const plan = buildRegressionPlan(projectId, changedPaths, projectFiles, codeGraphRef.current);
          if (plan.jsTestPaths.length > 0 && typeof document !== "undefined") {
            const report = await runRegressionPlan(plan, projectFiles, {
              executeJs: createBrowserIsolatedExecutor(),
              timeoutMs: 4_000,
            });
            const bloodStaticErrs = report.results.filter((r) => r.kind === "blood-static" && !r.passed).length;
            const jsResults = report.results.filter((r) => r.kind === "js");
            const jsPass = jsResults.filter((r) => r.passed).length;
            const jsFail = jsResults.length - jsPass;
            testsExecuted = jsResults.length > 0;
            testsPassed = jsPass;
            testsFailed = jsFail;
            verificationNote = ` Executed JS tests: ${jsPass} passed, ${jsFail} failed.`;
            if (bloodStaticErrs > 0) {
              verificationNote += ` Static Blood checks (no compiler): ${bloodStaticErrs} issue(s).`;
            }
          } else {
            const vRes = await fetch("/api/editor/verify", {
              method: "POST",
              headers,
              body: JSON.stringify({
                action: "regression_plan",
                projectId,
                changedPaths,
                files: projectFiles.map((f) => ({ path: f.path, content: f.content, revision: f.revision })),
              }),
            });
            if (vRes.ok) {
              const vData = (await vRes.json()) as {
                bloodStaticChecks?: Array<{ errorCount: number }>;
              };
              const bloodErrs = (vData.bloodStaticChecks ?? []).reduce((n, c) => n + c.errorCount, 0);
              if (bloodErrs > 0) {
                verificationNote = ` Static Blood checks (no compiler): ${bloodErrs} issue(s).`;
              }
            }
          }
        } catch { /* Verification hint is non-blocking. */ }
        setProgress({
          proposalId: proposal.id,
          status: "completed",
          total: preparedList.length,
          completed: preparedList.length,
        });
        onFlash?.(`Applied ${preparedList.length} change(s). Checkpoint saved.${verificationNote}`);
        return {
          ok: true,
          checkpointId: checkpoint.id,
          appliedPaths,
          renamedPaths,
          deletedPaths,
          testsExecuted,
          testsPassed,
          testsFailed,
        };
      } catch (err) {
        const isCancelled = err instanceof Error && err.message === "CANCELLED";
        setProgress({
          proposalId: proposal.id,
          status: "rolling_back",
          total: preparedList.length,
          completed: appliedPaths.length + renamedPaths.length + deletedPaths.length,
          error: isCancelled ? "Cancelled by user — rolling back..." : "Error occurred — rolling back...",
        });
        const unsafeToRestore = checkpointEntries.some(entry => {
          const item = preparedList.find(p => p.path === (entry.renamedFrom ?? entry.path));
          const current = filesRef.current.find(f => f.projectId === projectId && f.path === entry.path);
          if (!item) return true;
          if (entry.renamedFrom) {
            // If the rename was not acknowledged, its cloud outcome is uncertain.
            return !renamedPaths.some(p => p.oldPath === entry.renamedFrom && p.newPath === entry.path) ||
              !current || current.kind !== "file" || current.content !== entry.content;
          }
          if (item.operation === "delete") return !deletedPaths.includes(entry.path) || Boolean(current);
          if (!current) return entry.existed;
          return current.kind !== "file" || current.syncStatus === "conflict" || current.content !== item.proposedContent;
        });
        const rolledBack = unsafeToRestore
          ? { ok: false, error: "A file changed or a cloud operation was not acknowledged." }
          : await restoreCheckpointEntries(projectId, checkpointEntries);
        if (!rolledBack.ok) {
          const checkpoint = checkpointSnapshot();
          try { await idbPutCheckpoint(checkpoint); } catch { /* Keep recovery details in memory for this session. */ }
          setCheckpoints(prev => [checkpoint, ...prev.filter(c => c.id !== checkpoint.id)].slice(0, 20));
          const error = `Edit batch stopped; rollback was incomplete. Review the recovery checkpoint. ${rolledBack.error ?? ""}`;
          setProgress({ proposalId: proposal.id, status: "failed", total: preparedList.length, completed: 0, error });
          return { ok: false, checkpointId, appliedPaths, renamedPaths, deletedPaths, error };
        }
        await idbDeleteCheckpoint(userId, projectId, checkpointId).catch(() => undefined);
        const rawErr = err instanceof Error ? err.message : "Failed to apply multi-file edit.";
        if (durableTask) {
          void journalCall({
            action: "finish",
            taskId: durableTask.id,
            fencingToken: durableTask.fencingToken,
            status: "rolled_back",
            lastError: rawErr.slice(0, 500),
          });
        }
        let analysisSummary = "";
        if (!isCancelled) {
          try {
            const aRes = await fetch("/api/editor/verify", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "analyze_failure", errorMessage: rawErr }),
            });
            if (aRes.ok) {
              const aData = (await aRes.json()) as { category?: string; retryStrategy?: string };
              if (aData.category) {
                analysisSummary = ` [${aData.category}; suggested: ${aData.retryStrategy ?? "retry"}]`;
              }
            }
          } catch { /* Analysis hint is non-blocking. */ }
        }
        setProgress({
          proposalId: proposal.id,
          status: isCancelled ? "cancelled" : "failed",
          total: preparedList.length,
          completed: 0,
          error: isCancelled
            ? "Edit batch cancelled and rolled back cleanly."
            : `${rawErr}${analysisSummary}`,
        });
        return {
          ok: false,
          appliedPaths: [],
          renamedPaths: [],
          deletedPaths: [],
          cancelled: isCancelled,
          error: isCancelled
            ? "Cancelled and rolled back."
            : `${rawErr}${analysisSummary}`,
        };
      }
    },
    [
      createEntryVerified,
      deletePath,
      headers,
      onFlash,
      persistFileNow,
      renamePath,
      restoreCheckpointEntries,
      updateFileContent,
      userId,
    ],
  );

  const rollbackCheckpoint = useCallback(
    async (projectId: string, checkpointId: string) => {
      const cp = checkpoints.find(
        (c) => c.id === checkpointId && c.projectId === projectId,
      );
      if (!cp) {
        return {
          ok: false,
          restoredPaths: [],
          deletedPaths: [],
          renamedPaths: [],
          error: "Checkpoint not found.",
        };
      }
      const res = await restoreCheckpointEntries(projectId, cp.entries);
      if (res.ok) {
        await idbDeleteCheckpoint(userId, projectId, checkpointId);
        setCheckpoints((prev) => prev.filter((c) => c.id !== checkpointId));
        onFlash?.(`Rolled back checkpoint: ${cp.summary}`);
      } else {
        onFlash?.(res.error ?? "Rollback failed.");
      }
      return res;
    },
    [checkpoints, onFlash, restoreCheckpointEntries, userId],
  );

  const recoverInterruptedTasksForProject = useCallback(
    async (projectId: string) => {
      try {
        const res = await fetch("/api/editor/tasks", {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "recover", projectId, limit: 10 }),
        });
        if (!res.ok) return { available: false, claimed: [] };
        const data = (await res.json()) as {
          available?: boolean;
          claimed?: Array<{
            id: string;
            recoveryAction: string;
            status: string;
            fencingToken?: number;
            lastError?: string | null;
          }>;
        };
        const claimed = data.claimed ?? [];
        const actionable = claimed.filter(
          (t) =>
            t.recoveryAction === "resume_from_checkpoint" ||
            t.recoveryAction === "rollback_partial",
        );
        if (actionable.length > 0) {
          onFlash?.(
            `Found ${actionable.length} interrupted edit task(s). Open Checkpoints to review or restore.`,
          );
        }
        return { available: Boolean(data.available), claimed };
      } catch {
        return { available: false, claimed: [] };
      }
    },
    [headers, onFlash],
  );

  const getProjectFilesSnapshot = useCallback(
    (projectId: string): EditorFileEntry[] =>
      filesRef.current.filter((f) => f.projectId === projectId),
    [],
  );

  const getProjectById = useCallback(
    (projectId: string): EditorProject | null =>
      projectsRef.current.find((p) => p.id === projectId) ?? null,
    [],
  );

  const findProjectByName = useCallback(
    (name: string): EditorProject | null => {
      const clean = name.trim().toLowerCase();
      if (!clean) return null;
      return projectsRef.current.find((p) => p.name.toLowerCase() === clean) ?? null;
    },
    [],
  );

  const hydrateProjectFiles = useCallback(
    async (projectId: string, maxFiles = 30): Promise<number> => {
      const candidates = filesRef.current
        .filter((f) => f.projectId === projectId && f.kind === "file" && !f.loaded && !f.dirty)
        .slice(0, maxFiles);
      let loadedCount = 0;
      for (const item of candidates) {
        const loaded = await ensureFileLoaded(projectId, item.path);
        if (loaded) loadedCount += 1;
      }
      return loadedCount;
    },
    [ensureFileLoaded],
  );

  const searchProjectFiles = useCallback(
    async (
      projectId: string,
      query: string,
      options?: { caseSensitive?: boolean; limit?: number },
    ): Promise<Array<{ path: string; line: number; preview: string }>> => {
      const needleRaw = query.trim();
      if (!needleRaw) return [];
      const limit = Math.max(1, Math.min(50, options?.limit ?? 25));
      const caseSensitive = Boolean(options?.caseSensitive);
      const needle = caseSensitive ? needleRaw : needleRaw.toLowerCase();

      // Hydrate unloaded files first (bounded) so search covers real latest content
      await hydrateProjectFiles(projectId, 40);

      const matches: Array<{ path: string; line: number; preview: string }> = [];
      const projectFiles = filesRef.current.filter(
        (f) =>
          f.projectId === projectId &&
          f.kind === "file" &&
          !isSensitiveFilePath(f.path),
      );
      for (const f of projectFiles) {
        if (matches.length >= limit) break;
        const lines = f.content.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          const line = lines[idx] ?? "";
          const hay = caseSensitive ? line : line.toLowerCase();
          if (hay.includes(needle)) {
            matches.push({
              path: f.path,
              line: idx + 1,
              preview: line.trim().slice(0, 200),
            });
            if (matches.length >= limit) break;
          }
        }
      }
      return matches;
    },
    [hydrateProjectFiles],
  );

  const saveCheckpoint = useCallback(
    async (
      projectId: string,
      summary: string,
      entries: ReadonlyArray<EditorCheckpointEntry>,
    ): Promise<EditorCheckpoint | null> => {
      const cp: EditorCheckpoint = {
        id: makeId(),
        projectId,
        userId,
        summary,
        entries: [...entries],
        createdAt: new Date().toISOString(),
      };
      try {
        await idbPutCheckpoint(cp);
        setCheckpoints((prev) => [cp, ...prev.filter((c) => c.id !== cp.id)].slice(0, 20));
        return cp;
      } catch {
        return null;
      }
    },
    [userId],
  );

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
    checkpoints,
    applyProgress,
    loadProjects,
    syncLocalProjectToCloud,
    ensureFileLoaded,
    hydrateProjectFiles,
    getProjectFilesSnapshot,
    getProjectById,
    findProjectByName,
    searchProjectFiles,
    saveCheckpoint,
    retrieveProjectIntelligence,
    prepareProposal,
    applyMultiFileProposal,
    rollbackCheckpoint,
    recoverInterruptedTasksForProject,
    updateFileContent,
    persistFileNow,
    flushAllDirty,
    createProject,
    renameProject,
    deleteProject,
    createEntry,
    createEntryVerified,
    renamePath,
    deletePath,
    duplicateEntry,
    copyEntryTo,
    resolveConflictLoadCloud,
    resolveConflictOverwriteCloud,
    importZip,
    exportZip,
    loadRevisions,
    restoreRevision,
  };
}


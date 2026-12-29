/**
 * Orivelo AI — Centralized Editor Workspace State Controller
 *
 * Pure reducer + persistence helpers governing:
 * - Panel visibility, width, fullscreen, lock
 * - File explorer visibility & width
 * - Active tab & open file tabs
 * - Task intent transitions that RESPECT manual lock, resize, and close
 * - Responsive screen layout classification across 360px..1920px+
 */

import type {
  EditorPanelTab,
  EditorScrollPosition,
  EditorTaskIntent,
  ProjectTabSnapshot,
  WorkspaceLayoutMode,
  WorkspacePanelState,
} from "./types.ts";

export const PANEL_MIN_WIDTH = 320;
export const PANEL_MAX_WIDTH = 1120;
export const PANEL_DEFAULT_WIDTH = 560;
export const EXPLORER_MIN_WIDTH = 180;
export const EXPLORER_MAX_WIDTH = 360;
export const EXPLORER_DEFAULT_WIDTH = 228;

export const initialWorkspacePanelState: WorkspacePanelState = {
  panelOpen: false,
  panelWidth: PANEL_DEFAULT_WIDTH,
  panelFullscreen: false,
  panelLocked: false,
  explorerOpen: false,
  explorerWidth: EXPLORER_DEFAULT_WIDTH,
  activeTab: "editor",
  activeProjectId: null,
  openFilePaths: [],
  activeFilePath: null,
  lastIntent: "general_chat",
  manualOverride: null,
  scrollPositions: {},
  projectTabs: {},
};

export type WorkspacePanelAction =
  | { type: "HYDRATE"; state: Partial<WorkspacePanelState> }
  | { type: "SET_OPEN"; open: boolean; manual?: boolean }
  | { type: "TOGGLE_OPEN" }
  | { type: "SET_WIDTH"; width: number }
  | { type: "SET_FULLSCREEN"; fullscreen: boolean }
  | { type: "TOGGLE_FULLSCREEN" }
  | { type: "SET_LOCKED"; locked: boolean }
  | { type: "TOGGLE_LOCKED" }
  | { type: "SET_EXPLORER_OPEN"; open: boolean }
  | { type: "TOGGLE_EXPLORER" }
  | { type: "SET_EXPLORER_WIDTH"; width: number }
  | { type: "SET_TAB"; tab: EditorPanelTab }
  | { type: "SET_PROJECT"; projectId: string | null }
  | { type: "REPLACE_PROJECT_ID"; oldId: string; newId: string }
  | { type: "OPEN_FILE"; path: string; openPanel?: boolean }
  | { type: "CLOSE_FILE"; path: string }
  | { type: "RENAME_PATH"; oldPath: string; newPath: string }
  | { type: "DELETE_PATH"; path: string }
  | { type: "SET_SCROLL"; path: string; position: EditorScrollPosition }
  | { type: "APPLY_INTENT"; intent: EditorTaskIntent; autoOpen: boolean };

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function workspacePanelReducer(
  state: WorkspacePanelState,
  action: WorkspacePanelAction,
): WorkspacePanelState {
  switch (action.type) {
    case "HYDRATE": {
      const s = action.state;
      return {
        ...state,
        panelOpen: typeof s.panelOpen === "boolean" ? s.panelOpen : state.panelOpen,
        panelWidth:
          typeof s.panelWidth === "number"
            ? clamp(s.panelWidth, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH)
            : state.panelWidth,
        panelFullscreen:
          typeof s.panelFullscreen === "boolean"
            ? s.panelFullscreen
            : state.panelFullscreen,
        panelLocked:
          typeof s.panelLocked === "boolean" ? s.panelLocked : state.panelLocked,
        explorerOpen:
          typeof s.explorerOpen === "boolean"
            ? s.explorerOpen
            : state.explorerOpen,
        explorerWidth:
          typeof s.explorerWidth === "number"
            ? clamp(s.explorerWidth, EXPLORER_MIN_WIDTH, EXPLORER_MAX_WIDTH)
            : state.explorerWidth,
        activeTab:
          s.activeTab === "editor" || s.activeTab === "files"
            ? s.activeTab
            : state.activeTab,
        activeProjectId:
          typeof s.activeProjectId === "string" || s.activeProjectId === null
            ? s.activeProjectId
            : state.activeProjectId,
        openFilePaths: Array.isArray(s.openFilePaths)
          ? s.openFilePaths.filter((p): p is string => typeof p === "string").slice(0, 30)
          : state.openFilePaths,
        activeFilePath:
          typeof s.activeFilePath === "string" || s.activeFilePath === null
            ? s.activeFilePath
            : state.activeFilePath,
        manualOverride:
          s.manualOverride === "opened" || s.manualOverride === "closed"
            ? s.manualOverride
            : null,
        projectTabs:
          s.projectTabs && typeof s.projectTabs === "object"
            ? Object.fromEntries(
                Object.entries(s.projectTabs)
                  .slice(0, 15)
                  .filter(
                    (entry): entry is [string, ProjectTabSnapshot] =>
                      typeof entry[0] === "string" &&
                      Boolean(entry[1]) &&
                      typeof entry[1] === "object",
                  )
                  .map(([pid, snap]) => [
                    pid,
                    {
                      openFilePaths: Array.isArray(snap.openFilePaths)
                        ? snap.openFilePaths
                            .filter((p): p is string => typeof p === "string")
                            .slice(0, 30)
                        : [],
                      activeFilePath:
                        typeof snap.activeFilePath === "string" ||
                        snap.activeFilePath === null
                          ? snap.activeFilePath
                          : null,
                      scrollPositions:
                        snap.scrollPositions &&
                        typeof snap.scrollPositions === "object"
                          ? snap.scrollPositions
                          : {},
                    },
                  ]),
              )
            : state.projectTabs,
      };
    }
    case "SET_OPEN":
      return {
        ...state,
        panelOpen: action.open,
        panelFullscreen: action.open ? state.panelFullscreen : false,
        manualOverride: action.manual ? (action.open ? "opened" : "closed") : state.manualOverride,
      };
    case "TOGGLE_OPEN": {
      const next = !state.panelOpen;
      return {
        ...state,
        panelOpen: next,
        panelFullscreen: next ? state.panelFullscreen : false,
        manualOverride: next ? "opened" : "closed",
      };
    }
    case "SET_WIDTH":
      return {
        ...state,
        panelWidth: clamp(action.width, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH),
      };
    case "SET_FULLSCREEN":
      return {
        ...state,
        panelOpen: action.fullscreen ? true : state.panelOpen,
        panelFullscreen: action.fullscreen,
      };
    case "TOGGLE_FULLSCREEN":
      return {
        ...state,
        panelOpen: true,
        panelFullscreen: !state.panelFullscreen,
      };
    case "SET_LOCKED":
      return { ...state, panelLocked: action.locked };
    case "TOGGLE_LOCKED":
      return { ...state, panelLocked: !state.panelLocked };
    case "SET_EXPLORER_OPEN":
      return { ...state, explorerOpen: action.open };
    case "TOGGLE_EXPLORER":
      return { ...state, explorerOpen: !state.explorerOpen };
    case "SET_EXPLORER_WIDTH":
      return {
        ...state,
        explorerWidth: clamp(action.width, EXPLORER_MIN_WIDTH, EXPLORER_MAX_WIDTH),
      };
    case "SET_TAB":
      return { ...state, activeTab: action.tab };
    case "SET_PROJECT": {
      if (state.activeProjectId === action.projectId) return state;
      const nextProjectTabs = { ...state.projectTabs };
      if (state.activeProjectId) {
        nextProjectTabs[state.activeProjectId] = {
          openFilePaths: state.openFilePaths.slice(0, 30),
          activeFilePath: state.activeFilePath,
          scrollPositions: state.scrollPositions,
        };
      }
      // Keep at most 15 project snapshots
      const keys = Object.keys(nextProjectTabs);
      if (keys.length > 15) {
        for (const k of keys.slice(0, keys.length - 15)) {
          if (k !== action.projectId) delete nextProjectTabs[k];
        }
      }
      const restored = action.projectId ? nextProjectTabs[action.projectId] : undefined;
      return {
        ...state,
        activeProjectId: action.projectId,
        openFilePaths: restored ? restored.openFilePaths : [],
        activeFilePath: restored ? restored.activeFilePath : null,
        scrollPositions: restored ? restored.scrollPositions : {},
        projectTabs: nextProjectTabs,
      };
    }
    case "REPLACE_PROJECT_ID": {
      const nextProjectTabs = { ...state.projectTabs };
      if (nextProjectTabs[action.oldId]) {
        nextProjectTabs[action.newId] = nextProjectTabs[action.oldId];
        delete nextProjectTabs[action.oldId];
      }
      return {
        ...state,
        activeProjectId:
          state.activeProjectId === action.oldId ? action.newId : state.activeProjectId,
        projectTabs: nextProjectTabs,
      };
    }
    case "OPEN_FILE": {
      const openFilePaths = state.openFilePaths.includes(action.path)
        ? state.openFilePaths
        : [...state.openFilePaths.slice(-29), action.path];
      return {
        ...state,
        panelOpen: action.openPanel ? true : state.panelOpen,
        activeTab: "editor",
        openFilePaths,
        activeFilePath: action.path,
        ...(action.openPanel ? { manualOverride: "opened" as const } : {}),
      };
    }
    case "CLOSE_FILE": {
      const idx = state.openFilePaths.indexOf(action.path);
      if (idx === -1) return state;
      const openFilePaths = state.openFilePaths.filter((p) => p !== action.path);
      const nextActive =
        state.activeFilePath === action.path
          ? openFilePaths[Math.min(idx, openFilePaths.length - 1)] ?? null
          : state.activeFilePath;
      const scrollPositions = { ...state.scrollPositions };
      delete scrollPositions[action.path];
      return {
        ...state,
        openFilePaths,
        activeFilePath: nextActive,
        scrollPositions,
      };
    }
    case "RENAME_PATH": {
      const prefix = `${action.oldPath}/`;
      const remap = (p: string) =>
        p === action.oldPath
          ? action.newPath
          : p.startsWith(prefix)
            ? `${action.newPath}${p.slice(action.oldPath.length)}`
            : p;
      const openFilePaths = state.openFilePaths.map(remap);
      const activeFilePath = state.activeFilePath ? remap(state.activeFilePath) : null;
      const scrollPositions: Record<string, EditorScrollPosition> = {};
      for (const [k, v] of Object.entries(state.scrollPositions)) {
        scrollPositions[remap(k)] = v;
      }
      return { ...state, openFilePaths, activeFilePath, scrollPositions };
    }
    case "DELETE_PATH": {
      const prefix = `${action.path}/`;
      const matches = (p: string) => p === action.path || p.startsWith(prefix);
      const openFilePaths = state.openFilePaths.filter((p) => !matches(p));
      const activeFilePath =
        state.activeFilePath && matches(state.activeFilePath)
          ? openFilePaths[openFilePaths.length - 1] ?? null
          : state.activeFilePath;
      const scrollPositions: Record<string, EditorScrollPosition> = {};
      for (const [k, v] of Object.entries(state.scrollPositions)) {
        if (!matches(k)) scrollPositions[k] = v;
      }
      return { ...state, openFilePaths, activeFilePath, scrollPositions };
    }
    case "SET_SCROLL": {
      const prev = state.scrollPositions[action.path];
      if (
        prev &&
        prev.scrollTop === action.position.scrollTop &&
        prev.scrollLeft === action.position.scrollLeft &&
        prev.cursorPos === action.position.cursorPos
      ) {
        return state;
      }
      // Cap stored scroll entries to keep state bounded
      const next = { ...state.scrollPositions, [action.path]: action.position };
      const keys = Object.keys(next);
      if (keys.length > 40) {
        delete next[keys[0]];
      }
      return { ...state, scrollPositions: next };
    }
    case "APPLY_INTENT": {
      // NEVER override user if panel is locked or explicitly closed manually.
      if (state.panelLocked || state.manualOverride === "closed") {
        return { ...state, lastIntent: action.intent };
      }
      if (!action.autoOpen || state.panelOpen) {
        return { ...state, lastIntent: action.intent };
      }
      return {
        ...state,
        lastIntent: action.intent,
        panelOpen: true,
        activeTab: "editor",
      };
    }
    default:
      return state;
  }
}

/**
 * Classifies the responsive workspace mode across all required breakpoints:
 * 360px, 390px, 412px, 768px, 1024px, 1440px, 1920px.
 */
export function computeLayoutMode(
  width: number,
  height: number,
): WorkspaceLayoutMode {
  const isLandscape = width > height;
  if (width >= 1440) return "large-desktop";
  if (width >= 1200) return "desktop";
  if (width >= 1024) return "laptop";
  if (isLandscape && width >= 720 && height < 560) return "mobile-landscape-split";
  if (width >= 768) return "tablet";
  return "mobile-portrait";
}

export function workspaceStateStorageKey(userId: string): string {
  return `orivelo:${userId}:editor-layout:v1`;
}

export function loadPersistedWorkspaceLayout(
  userId: string,
): Partial<WorkspacePanelState> | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(workspaceStateStorageKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkspacePanelState>;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function savePersistedWorkspaceLayout(
  userId: string,
  state: WorkspacePanelState,
): void {
  if (typeof localStorage === "undefined") return;
  try {
    const payload = {
      panelOpen: state.panelOpen,
      panelWidth: state.panelWidth,
      panelLocked: state.panelLocked,
      explorerOpen: state.explorerOpen,
      explorerWidth: state.explorerWidth,
      activeTab: state.activeTab,
      activeProjectId: state.activeProjectId,
      openFilePaths: state.openFilePaths.slice(0, 30),
      activeFilePath: state.activeFilePath,
      manualOverride: state.manualOverride,
      projectTabs: state.projectTabs,
    };
    localStorage.setItem(workspaceStateStorageKey(userId), JSON.stringify(payload));
  } catch {
    /* Ignore quota / private mode restrictions */
  }
}

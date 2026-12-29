"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  computeLayoutMode,
  initialWorkspacePanelState,
  loadPersistedWorkspaceLayout,
  savePersistedWorkspaceLayout,
  workspacePanelReducer,
  PANEL_MIN_WIDTH,
  PANEL_MAX_WIDTH,
} from "@/lib/editor/workspace-state";
import type {
  EditorScrollPosition,
  EditorTaskIntent,
  WorkspaceLayoutMode,
} from "@/lib/editor/types";

export function useWorkspaceLayout(userId: string) {
  const [state, dispatch] = useReducer(
    workspacePanelReducer,
    initialWorkspacePanelState,
  );
  const hydratedRef = useRef(false);
  const [layoutMode, setLayoutMode] = useState<WorkspaceLayoutMode>("desktop");
  const [viewportWidth, setViewportWidth] = useState<number>(1280);
  const [isResizing, setIsResizing] = useState(false);
  const draggingRef = useRef<{ startX: number; startWidth: number } | null>(null);

  // Hydrate persisted preferences per user
  useEffect(() => {
    const saved = loadPersistedWorkspaceLayout(userId);
    if (saved) {
      dispatch({ type: "HYDRATE", state: saved });
    }
    hydratedRef.current = true;
  }, [userId]);

  // Persist user layout changes
  useEffect(() => {
    if (!hydratedRef.current) return;
    savePersistedWorkspaceLayout(userId, state);
  }, [userId, state]);

  // Responsive screen & orientation intelligence across 360..1920px+
  useEffect(() => {
    const measure = () => {
      const vv = window.visualViewport;
      const width = vv ? Math.round(vv.width) : window.innerWidth;
      const height = vv ? Math.round(vv.height) : window.innerHeight;
      setViewportWidth(width);
      setLayoutMode(computeLayoutMode(width, height));
    };
    measure();
    window.addEventListener("resize", measure, { passive: true });
    window.addEventListener("orientationchange", measure, { passive: true });
    window.visualViewport?.addEventListener("resize", measure, { passive: true });
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("orientationchange", measure);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, []);

  const isMobilePortrait = layoutMode === "mobile-portrait";
  const isMobileEditor =
    isMobilePortrait || layoutMode === "mobile-landscape-split";

  // Clamp panel width dynamically when viewport shrinks so chat never clips
  const effectivePanelWidth = (() => {
    if (isMobileEditor || state.panelFullscreen) return "100%";
    const ratio = layoutMode === "tablet" ? 0.54 : 0.62;
    const maxAllowed = Math.max(
      PANEL_MIN_WIDTH,
      Math.min(PANEL_MAX_WIDTH, Math.floor(viewportWidth * ratio)),
    );
    return `${Math.min(state.panelWidth, maxAllowed)}px`;
  })();

  const startResize = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (state.panelLocked || state.panelFullscreen) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      draggingRef.current = { startX: e.clientX, startWidth: state.panelWidth };
      setIsResizing(true);
    },
    [state.panelLocked, state.panelFullscreen, state.panelWidth],
  );

  const onResizeMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (!draggingRef.current) return;
    const delta = draggingRef.current.startX - e.clientX;
    const maxAllowed = Math.max(
      PANEL_MIN_WIDTH,
      Math.min(PANEL_MAX_WIDTH, Math.floor(window.innerWidth * 0.68)),
    );
    const next = Math.max(
      PANEL_MIN_WIDTH,
      Math.min(maxAllowed, draggingRef.current.startWidth + delta),
    );
    dispatch({ type: "SET_WIDTH", width: next });
  }, []);

  const endResize = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = null;
    setIsResizing(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* Ignore if already released */
    }
  }, []);

  const onResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (state.panelLocked || state.panelFullscreen) return;
      const step = e.shiftKey ? 64 : 24;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        dispatch({ type: "SET_WIDTH", width: state.panelWidth + step });
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        dispatch({ type: "SET_WIDTH", width: state.panelWidth - step });
      }
    },
    [state.panelLocked, state.panelFullscreen, state.panelWidth],
  );

  const saveScroll = useCallback((path: string, position: EditorScrollPosition) => {
    dispatch({ type: "SET_SCROLL", path, position });
  }, []);

  const applyIntent = useCallback((intent: EditorTaskIntent, autoOpen: boolean) => {
    dispatch({ type: "APPLY_INTENT", intent, autoOpen });
  }, []);

  return {
    layout: state,
    dispatch,
    layoutMode,
    effectivePanelWidth,
    isResizing,
    startResize,
    onResizeMove,
    endResize,
    onResizeKeyDown,
    saveScroll,
    applyIntent,
    isMobilePortrait,
    isMobileEditor,
    isTabletOrSmaller:
      layoutMode === "tablet" || isMobileEditor,
  };
}

"use client";

import { useEffect, useRef } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
} from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import {
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
} from "@codemirror/search";
import type {
  EditorLanguage,
  EditorScrollPosition,
  EditorSelectionRef,
} from "@/lib/editor/types";
import { EDITOR_LIMITS } from "@/lib/editor/paths";
import { getOriveloEditorTheme } from "./codemirror-theme";
import { loadLanguageExtension } from "./languages";

export interface CursorStatus {
  line: number;
  column: number;
  selectedChars: number;
  lineCount: number;
}

export interface CodeEditorHandle {
  openSearch: () => void;
  focus: () => void;
  jumpToLine: (line: number) => void;
}

export function CodeEditor({
  filePath,
  value,
  language,
  theme,
  readOnly = false,
  initialScroll,
  onChange,
  onSave,
  onCursorChange,
  onSelectionChange,
  onScrollSave,
  handleRef,
}: {
  filePath: string;
  value: string;
  language: EditorLanguage;
  theme: "light" | "dark";
  readOnly?: boolean;
  initialScroll?: EditorScrollPosition;
  onChange: (nextValue: string) => void;
  onSave: () => void;
  onCursorChange?: (status: CursorStatus) => void;
  onSelectionChange?: (selection: EditorSelectionRef | null) => void;
  onScrollSave?: (path: string, pos: EditorScrollPosition) => void;
  handleRef?: React.MutableRefObject<CodeEditorHandle | null>;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartment = useRef(new Compartment());
  const langCompartment = useRef(new Compartment());
  const readOnlyCompartment = useRef(new Compartment());
  const callbacksRef = useRef({
    onChange,
    onSave,
    onCursorChange,
    onSelectionChange,
    onScrollSave,
    filePath,
    language,
  });
  const suppressChangeRef = useRef(false);
  const hadSelectionRef = useRef(false);

  useEffect(() => {
    callbacksRef.current = {
      onChange,
      onSave,
      onCursorChange,
      onSelectionChange,
      onScrollSave,
      filePath,
      language,
    };
  }, [onChange, onSave, onCursorChange, onSelectionChange, onScrollSave, filePath, language]);

  // Mount CodeMirror 6 view once per file instance (keyed by filePath in parent)
  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    const saveKeymap = keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          callbacksRef.current.onSave();
          return true;
        },
      },
      {
        key: "Mod-h",
        preventDefault: true,
        run: (view) => openSearchPanel(view),
      },
    ]);

    const listener = EditorView.updateListener.of((update) => {
      if (update.docChanged && !suppressChangeRef.current) {
        callbacksRef.current.onChange(update.state.doc.toString());
      }
      if (update.selectionSet || update.docChanged) {
        const sel = update.state.selection.main;
        const lineObj = update.state.doc.lineAt(sel.head);
        callbacksRef.current.onCursorChange?.({
          line: lineObj.number,
          column: sel.head - lineObj.from + 1,
          selectedChars: Math.abs(sel.to - sel.from),
          lineCount: update.state.doc.lines,
        });
        if (callbacksRef.current.onSelectionChange) {
          if (sel.empty) {
            if (hadSelectionRef.current) {
              hadSelectionRef.current = false;
              callbacksRef.current.onSelectionChange(null);
            }
          } else {
            hadSelectionRef.current = true;
            const startLine = update.state.doc.lineAt(sel.from).number;
            const endLine = update.state.doc.lineAt(sel.to).number;
            const rawText = update.state.sliceDoc(
              sel.from,
              Math.min(sel.to, sel.from + EDITOR_LIMITS.MAX_SELECTED_CODE_CHARS),
            );
            callbacksRef.current.onSelectionChange({
              filePath: callbacksRef.current.filePath,
              language: callbacksRef.current.language,
              startLine,
              endLine,
              text: rawText,
            });
          }
        }
      }
    });

    const state = EditorState.create({
      doc: value,
      selection: initialScroll
        ? { anchor: Math.min(initialScroll.cursorPos, value.length) }
        : undefined,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        foldGutter({
          openText: "▾",
          closedText: "▸",
        }),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search({ top: true }),
        EditorState.tabSize.of(2),
        EditorView.contentAttributes.of({
          "aria-label": `Code editor: ${filePath}`,
          spellcheck: "false",
          autocapitalize: "off",
          autocorrect: "off",
        }),
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          indentWithTab,
        ]),
        saveKeymap,
        themeCompartment.current.of(getOriveloEditorTheme(theme)),
        langCompartment.current.of([]),
        readOnlyCompartment.current.of(EditorState.readOnly.of(readOnly)),
        listener,
      ],
    });

    const view = new EditorView({ state, parent });
    viewRef.current = view;
    let destroyed = false;

    const initSel = view.state.selection.main;
    const initLine = view.state.doc.lineAt(initSel.head);
    callbacksRef.current.onCursorChange?.({
      line: initLine.number,
      column: initSel.head - initLine.from + 1,
      selectedChars: Math.abs(initSel.to - initSel.from),
      lineCount: view.state.doc.lines,
    });

    if (initialScroll && (initialScroll.scrollTop > 0 || initialScroll.scrollLeft > 0)) {
      requestAnimationFrame(() => {
        if (!destroyed) {
          view.scrollDOM.scrollTop = initialScroll.scrollTop;
          view.scrollDOM.scrollLeft = initialScroll.scrollLeft;
        }
      });
    }

    if (handleRef) {
      handleRef.current = {
        openSearch: () => {
          if (!destroyed) openSearchPanel(view);
        },
        focus: () => {
          if (!destroyed) view.focus();
        },
        jumpToLine: (line: number) => {
          if (destroyed) return;
          const clamped = Math.max(1, Math.min(line, view.state.doc.lines));
          const info = view.state.doc.line(clamped);
          view.dispatch({
            selection: { anchor: info.from },
            effects: EditorView.scrollIntoView(info.from, { y: "center" }),
          });
          view.focus();
        },
      };
    }

    return () => {
      destroyed = true;
      const currentPos: EditorScrollPosition = {
        scrollTop: view.scrollDOM.scrollTop,
        scrollLeft: view.scrollDOM.scrollLeft,
        cursorPos: view.state.selection.main.head,
      };
      callbacksRef.current.onScrollSave?.(callbacksRef.current.filePath, currentPos);
      if (handleRef) handleRef.current = null;
      view.destroy();
      viewRef.current = null;
    };
    // Intentionally recreate view only when filePath changes (parent keys by path).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath]);

  // Dynamically update theme without resetting history/cursor
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.current.reconfigure(getOriveloEditorTheme(theme)),
    });
  }, [theme]);

  // Dynamically lazy-load syntax grammar without resetting history/cursor
  useEffect(() => {
    let active = true;
    void loadLanguageExtension(language).then((ext) => {
      if (!active) return;
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: langCompartment.current.reconfigure(ext),
      });
    });
    return () => {
      active = false;
    };
  }, [language]);

  // Sync readOnly updates
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartment.current.reconfigure(
        EditorState.readOnly.of(readOnly),
      ),
    });
  }, [readOnly]);

  // Sync external value replacements (e.g. revision restore or fresh server fetch)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    suppressChangeRef.current = true;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
    });
    suppressChangeRef.current = false;
  }, [value]);

  return <div ref={containerRef} className="cm-host" dir="ltr" />;
}

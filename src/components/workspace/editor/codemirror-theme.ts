/**
 * Orivelo AI — Accessible Monochrome CodeMirror 6 Light & Dark Themes
 *
 * Designed to match Orivelo's neutral OKLCH surface ladder and Red Hat Mono
 * typography with high readability and WCAG-friendly contrast.
 */

import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { tags } from "@lezer/highlight";

const commonBase = {
  "&": {
    height: "100%",
    fontSize: "13px",
    fontFamily: "var(--font-mono)",
    backgroundColor: "var(--color-paper)",
    color: "var(--color-ink)",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
    lineHeight: "1.6",
    overscrollBehavior: "contain",
    WebkitOverflowScrolling: "touch",
  },
  ".cm-content": {
    padding: "12px 0 64px",
    caretColor: "var(--color-ink)",
    minHeight: "100%",
  },
  ".cm-line": {
    padding: "0 14px 0 10px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--color-paper)",
    color: "var(--color-muted)",
    borderRight: "1px solid var(--color-rule)",
    paddingRight: "2px",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 10px 0 8px",
    minWidth: "40px",
    fontSize: "11.5px",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-foldGutter .cm-gutterElement": {
    padding: "0 3px",
    color: "var(--color-muted)",
    cursor: "pointer",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--color-paper-3)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--color-paper-3)",
    color: "var(--color-ink)",
    fontWeight: "600",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--color-ink)",
    borderLeftWidth: "2px",
  },
  "&.cm-focused": {
    outline: "none",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "var(--color-accent-soft)",
    },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "var(--color-paper-3)",
    outline: "1px solid var(--color-rule-strong)",
    borderRadius: "2px",
  },
  ".cm-searchMatch": {
    backgroundColor: "var(--color-warning-soft)",
    outline: "1px solid var(--color-warning)",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--color-accent)",
    color: "var(--color-accent-ink)",
  },
  ".cm-panels": {
    backgroundColor: "var(--color-sidebar)",
    color: "var(--color-ink)",
    borderTop: "1px solid var(--color-rule)",
  },
  ".cm-panels.cm-panels-top": {
    borderTop: "none",
    borderBottom: "1px solid var(--color-rule)",
  },
  ".cm-panel.cm-search": {
    padding: "8px 10px",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
    fontSize: "12.5px",
    fontFamily: "var(--font-sans)",
  },
  ".cm-panel.cm-search input, .cm-panel.cm-search button": {
    fontFamily: "var(--font-sans)",
    fontSize: "12px",
    borderRadius: "5px",
    border: "1px solid var(--color-rule-strong)",
    padding: "4px 8px",
    backgroundImage: "none",
  },
  ".cm-panel.cm-search input": {
    backgroundColor: "var(--color-paper-2)",
    color: "var(--color-ink)",
    minWidth: "130px",
  },
  ".cm-panel.cm-search button": {
    backgroundColor: "var(--color-paper-2)",
    color: "var(--color-ink)",
    cursor: "pointer",
  },
  ".cm-panel.cm-search button:hover": {
    backgroundColor: "var(--color-paper-3)",
  },
  ".cm-panel.cm-search label": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    fontSize: "11.5px",
    color: "var(--color-muted)",
  },
  ".cm-panel.cm-search [name=close]": {
    background: "transparent",
    border: "none",
    color: "var(--color-muted)",
    fontSize: "16px",
    padding: "2px 6px",
    marginLeft: "auto",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--color-paper-2)",
    color: "var(--color-ink)",
    border: "1px solid var(--color-rule-strong)",
    borderRadius: "6px",
  },
};

const darkTheme = EditorView.theme(
  {
    ...commonBase,
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
      {
        backgroundColor: "rgba(255, 255, 255, 0.16)",
      },
    ".cm-activeLine": {
      backgroundColor: "rgba(255, 255, 255, 0.045)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "rgba(255, 255, 255, 0.045)",
      color: "#f5f5f5",
    },
  },
  { dark: true },
);

const lightTheme = EditorView.theme(
  {
    ...commonBase,
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
      {
        backgroundColor: "rgba(17, 17, 17, 0.13)",
      },
    ".cm-activeLine": {
      backgroundColor: "rgba(17, 17, 17, 0.04)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "rgba(17, 17, 17, 0.04)",
      color: "#111111",
    },
  },
  { dark: false },
);

// Monochrome hierarchy: weight, italic, and neutral luminance steps (zero rainbow clutter)
const darkHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.moduleKeyword], color: "#ffffff", fontWeight: "600" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: "#e8e8e8", fontWeight: "500" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#f0f0f0" },
  { tag: [tags.propertyName, tags.attributeName], color: "#d4d4d4" },
  { tag: [tags.string, tags.special(tags.string), tags.docString], color: "#b8b8b8" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#dcdcdc", fontWeight: "500" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "#767676", fontStyle: "italic" },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: "#9e9e9e" },
  { tag: [tags.heading], color: "#ffffff", fontWeight: "700" },
  { tag: [tags.emphasis], fontStyle: "italic" },
  { tag: [tags.strong], fontWeight: "700" },
  { tag: [tags.link, tags.url], color: "#d8d8d8", textDecoration: "underline" },
  { tag: [tags.invalid], color: "#ff8c82", textDecoration: "underline wavy" },
]);

const lightHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.moduleKeyword], color: "#0c0c0c", fontWeight: "600" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: "#262626", fontWeight: "500" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#1c1c1c" },
  { tag: [tags.propertyName, tags.attributeName], color: "#363636" },
  { tag: [tags.string, tags.special(tags.string), tags.docString], color: "#525252" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#2b2b2b", fontWeight: "500" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "#787878", fontStyle: "italic" },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: "#666666" },
  { tag: [tags.heading], color: "#0c0c0c", fontWeight: "700" },
  { tag: [tags.emphasis], fontStyle: "italic" },
  { tag: [tags.strong], fontWeight: "700" },
  { tag: [tags.link, tags.url], color: "#333333", textDecoration: "underline" },
  { tag: [tags.invalid], color: "#b3261e", textDecoration: "underline wavy" },
]);

export function getOriveloEditorTheme(mode: "light" | "dark"): Extension {
  return mode === "dark"
    ? [darkTheme, syntaxHighlighting(darkHighlight)]
    : [lightTheme, syntaxHighlighting(lightHighlight)];
}

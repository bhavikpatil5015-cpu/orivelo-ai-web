/**
 * Orivelo AI — Lazy CodeMirror 6 Language Extension Loader
 *
 * Each grammar is dynamically imported on demand so unused languages
 * never inflate the initial chat or editor chunk.
 */

import type { Extension } from "@codemirror/state";
import type { EditorLanguage } from "@/lib/editor/types";

const cache = new Map<EditorLanguage, Extension>();

export async function loadLanguageExtension(
  language: EditorLanguage,
): Promise<Extension> {
  const cached = cache.get(language);
  if (cached) return cached;

  let ext: Extension = [];
  switch (language) {
    case "typescript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      ext = javascript({ typescript: true });
      break;
    }
    case "tsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      ext = javascript({ typescript: true, jsx: true });
      break;
    }
    case "javascript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      ext = javascript();
      break;
    }
    case "jsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      ext = javascript({ jsx: true });
      break;
    }
    case "python": {
      const { python } = await import("@codemirror/lang-python");
      ext = python();
      break;
    }
    case "html":
    case "xml": {
      const { html } = await import("@codemirror/lang-html");
      ext = html();
      break;
    }
    case "css": {
      const { css } = await import("@codemirror/lang-css");
      ext = css();
      break;
    }
    case "json": {
      const { json } = await import("@codemirror/lang-json");
      ext = json();
      break;
    }
    case "sql": {
      const { sql } = await import("@codemirror/lang-sql");
      ext = sql();
      break;
    }
    case "markdown": {
      const { markdown } = await import("@codemirror/lang-markdown");
      ext = markdown();
      break;
    }
    default:
      ext = [];
  }

  cache.set(language, ext);
  return ext;
}

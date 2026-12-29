/**
 * Orivelo AI — Starter Project Templates (Phase 7.1)
 */

import { detectLanguageFromPath } from "./paths.ts";
import type { EditorLanguage } from "./types.ts";

export type ProjectTemplateId =
  | "empty"
  | "typescript"
  | "python"
  | "web"
  | "sql-notes";

export interface TemplateFile {
  path: string;
  content: string;
  language: EditorLanguage;
}

export const PROJECT_TEMPLATES: ReadonlyArray<{
  id: ProjectTemplateId;
  label: string;
  description: string;
}> = [
  { id: "typescript", label: "TypeScript", description: "Clean TS module with entry & config" },
  { id: "web", label: "Web (HTML/CSS/JS)", description: "Minimal static web starter" },
  { id: "python", label: "Python", description: "Simple Python script & README" },
  { id: "sql-notes", label: "SQL Schema", description: "Migration starter & notes" },
  { id: "empty", label: "Empty Project", description: "Start with a single README" },
];

export function buildTemplateFiles(
  template: ProjectTemplateId,
  projectName: string,
): TemplateFile[] {
  const safeName = projectName.trim() || "Orivelo Project";
  const entries: Array<[string, string]> = (() => {
    switch (template) {
      case "typescript":
        return [
          ["README.md", `# ${safeName}\n\nCreated in Orivelo AI Code Editor.\n`],
          [
            "src/index.ts",
            `export interface GreetingOptions {\n  name: string;\n  formal?: boolean;\n}\n\nexport function greet({ name, formal = false }: GreetingOptions): string {\n  const clean = name.trim() || "world";\n  return formal ? \`Good day, \${clean}.\` : \`Hello, \${clean}!\`;\n}\n`,
          ],
          [
            "tsconfig.json",
            `{\n  "compilerOptions": {\n    "target": "ES2022",\n    "module": "ESNext",\n    "moduleResolution": "Bundler",\n    "strict": true\n  },\n  "include": ["src"]\n}\n`,
          ],
        ];
      case "web":
        return [
          [
            "index.html",
            `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n    <title>${safeName}</title>\n    <link rel="stylesheet" href="styles.css" />\n  </head>\n  <body>\n    <main class="container">\n      <h1>${safeName}</h1>\n      <p>Edit this page in Orivelo AI.</p>\n      <button id="counter" type="button">Count: 0</button>\n    </main>\n    <script type="module" src="app.js"></script>\n  </body>\n</html>\n`,
          ],
          [
            "styles.css",
            `:root {\n  color-scheme: light dark;\n  font-family: system-ui, sans-serif;\n}\n\n.container {\n  max-width: 680px;\n  margin: 48px auto;\n  padding: 0 16px;\n}\n\nbutton {\n  padding: 8px 14px;\n  border-radius: 6px;\n  cursor: pointer;\n}\n`,
          ],
          [
            "app.js",
            `let count = 0;\nconst button = document.getElementById("counter");\n\nbutton?.addEventListener("click", () => {\n  count += 1;\n  button.textContent = \`Count: \${count}\`;\n});\n`,
          ],
        ];
      case "python":
        return [
          ["README.md", `# ${safeName}\n\nPython starter files.\n`],
          [
            "main.py",
            `def greet(name: str = "world") -> str:\n    clean = name.strip() or "world"\n    return f"Hello, {clean}!"\n\n\nif __name__ == "__main__":\n    print(greet("Orivelo"))\n`,
          ],
        ];
      case "sql-notes":
        return [
          ["README.md", `# ${safeName}\n\nSQL schema drafts and documentation.\n`],
          [
            "schema.sql",
            `create table if not exists items (\n  id uuid primary key default gen_random_uuid(),\n  title text not null check (char_length(title) between 1 and 120),\n  created_at timestamptz not null default now()\n);\n`,
          ],
        ];
      default:
        return [
          ["README.md", `# ${safeName}\n\nAdd files or import a ZIP archive to begin.\n`],
        ];
    }
  })();

  return entries.map(([path, content]) => ({
    path,
    content,
    language: detectLanguageFromPath(path),
  }));
}

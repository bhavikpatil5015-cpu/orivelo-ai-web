import { transform } from "sucrase";
import { resolveLocalReference } from "./completion.ts";

type File = { path: string; content: string };

/** Compile local ES modules and TypeScript to a bounded, self-contained
 * browser script. No eval, CDN, bare package imports, or host execution.
 * The generated factories run only in the sandboxed preview document.
 */
export function compileBrowserModule(entry: File, files: ReadonlyMap<string, File>): string {
  const modules = new Map<string, { code: string; deps: Record<string, string> }>();
  let bytes = 0;
  const visit = (file: File) => {
    if (modules.has(file.path)) return;
    if (modules.size >= 100) throw new Error("Preview module graph exceeds 100 modules.");
    const transforms: Array<"typescript" | "imports" | "jsx"> = ["imports"];
    if (/\.tsx?$/i.test(file.path)) transforms.push("typescript");
    if (/\.[jt]sx$/i.test(file.path)) transforms.push("jsx");
    const code = transform(file.content, { transforms, filePath: file.path }).code;
    if ((bytes += code.length) > 1_048_576) throw new Error("Preview module graph exceeds 1 MiB.");
    const deps: Record<string, string> = Object.create(null);
    modules.set(file.path, { code, deps });
    for (const match of code.matchAll(/\brequire\(\s*(['"])([^'"]+)\1\s*\)/g)) {
      const spec = match[2];
      if (!spec.startsWith(".") && !spec.startsWith("/")) throw new Error("Browser preview requires a bundled dependency: " + spec);
      const target = resolveLocalReference(file.path, spec);
      const next = target && [target, ...[".js", ".mjs", ".ts", ".tsx", ".jsx", "/index.js", "/index.ts"].map(ext => target + ext)].map(p => files.get(p)).find(Boolean);
      if (!next || !/\.(?:m?js|tsx?|jsx)$/i.test(next.path)) throw new Error("Missing browser module: " + spec);
      deps[spec] = next.path;
      visit(next);
    }
  };
  visit(entry);
  const definitions = [...modules].map(([path, value]) =>
    "factories[" + JSON.stringify(path) + "]=function(module,exports,require){\n" + value.code + "\n};\n" +
    "deps[" + JSON.stringify(path) + "]=" + JSON.stringify(value.deps) + ";").join("\n");
  return "(function(){const factories=Object.create(null),deps=Object.create(null),cache=Object.create(null);\n" +
    definitions + "\nfunction load(id){if(cache[id])return cache[id].exports;" +
    "if(!Object.prototype.hasOwnProperty.call(factories,id))throw Error('Unknown module');" +
    "const m={exports:{}};cache[id]=m;factories[id](m,m.exports,function(spec){" +
    "if(!Object.prototype.hasOwnProperty.call(deps[id],spec))throw Error('Unsupported dynamic import: '+spec);" +
    "return load(deps[id][spec]);});return m.exports;}load(" + JSON.stringify(entry.path) + ");})();";
}

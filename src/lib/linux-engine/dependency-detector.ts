/**
 * Orivelo Linux Engine — Phase 2.5 Intelligent Dependency Detection
 *
 * Analyzes user prompts, project files, manifests, lockfiles, and source
 * imports to determine the exact minimal runtime and dependencies required.
 *
 * Principle: Never install unnecessary toolchains.
 */

import { PHASE2_PACKAGE_CATALOG, resolvePackageDependencies, type DevPackageId } from "./package-manager.ts";
import { validatePackageName } from "./security.ts";

export type ProjectKind =
  | "static-web"
  | "node"
  | "react"
  | "nextjs"
  | "vite"
  | "python"
  | "c-cpp"
  | "mixed"
  | "unknown";

export type AdaptiveRuntimeTarget =
  | "lightweight-preview"
  | "lightweight-js"
  | "linux-shell"
  | "linux-alpine";

export type PackageManagerId = "pnpm" | "npm" | "yarn" | "pip" | null;

export interface ProjectFileInput {
  path: string;
  content: string;
}

export interface DependencyRequirement {
  name: string;
  versionRange?: string;
  ecosystem: "alpine" | "npm" | "pip" | "system";
  source: "prompt" | "manifest" | "lockfile" | "import" | "build";
  required: boolean;
}

export interface DependencyAnalysis {
  projectKind: ProjectKind;
  recommendedRuntime: AdaptiveRuntimeTarget;
  needsLinux: boolean;
  needsAlpine: boolean;
  packageManager: PackageManagerId;
  lockfile: string | null;
  requiredAlpinePackages: DevPackageId[];
  resolvedInstallOrder: string[];
  requiredProjectDeps: DependencyRequirement[];
  systemLibraries: string[];
  estimatedDownloadMb: number;
  reasons: string[];
  analysisDurationMs: number;
}

const CATALOG_MB = new Map<string, number>(
  PHASE2_PACKAGE_CATALOG.map((p) => [p.id, p.approxMb]),
);

const NODE_BUILTIN_MODULES = new Set([
  "fs",
  "path",
  "http",
  "https",
  "os",
  "crypto",
  "url",
  "util",
  "stream",
  "events",
  "buffer",
  "child_process",
  "zlib",
  "net",
  "dns",
  "tls",
  "readline",
  "assert",
  "worker_threads",
  "perf_hooks",
  "fs/promises",
  "node:fs",
  "node:path",
  "node:http",
  "node:https",
  "node:os",
  "node:crypto",
  "node:url",
  "node:util",
  "node:stream",
  "node:events",
  "node:buffer",
  "node:child_process",
  "node:test",
  "node:assert",
  "node:assert/strict",
  "node:fs/promises",
]);

const PYTHON_STDLIB_MODULES = new Set([
  "os",
  "sys",
  "re",
  "json",
  "math",
  "time",
  "datetime",
  "random",
  "collections",
  "itertools",
  "functools",
  "pathlib",
  "typing",
  "dataclasses",
  "unittest",
  "http",
  "urllib",
  "sqlite3",
  "csv",
  "io",
  "subprocess",
  "threading",
  "asyncio",
  "argparse",
  "logging",
  "hashlib",
  "base64",
  "copy",
  "enum",
  "abc",
  "tempfile",
  "shutil",
  "statistics",
  "string",
  "struct",
  "textwrap",
  "traceback",
  "warnings",
  "__future__",
]);

const C_HEADER_TO_LIB: Record<string, string> = {
  "sqlite3.h": "sqlite",
  "openssl/ssl.h": "openssl",
  "openssl/sha.h": "openssl",
  "openssl/evp.h": "openssl",
  "curl/curl.h": "curl",
};

function addAlpine(set: Set<DevPackageId>, reasons: string[], pkg: DevPackageId, reason: string): void {
  if (!set.has(pkg)) {
    set.add(pkg);
    reasons.push(reason);
  }
}

function parsePackageJsonSafe(content: string): {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
  packageManagerField?: string;
} | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const toRecord = (val: unknown): Record<string, string> => {
      if (!val || typeof val !== "object" || Array.isArray(val)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(val)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    };
    return {
      dependencies: toRecord(parsed.dependencies),
      devDependencies: toRecord(parsed.devDependencies),
      scripts: toRecord(parsed.scripts),
      packageManagerField: typeof parsed.packageManager === "string" ? parsed.packageManager : undefined,
    };
  } catch {
    return null;
  }
}

function parseRequirementsTxt(content: string): Array<{ name: string; versionRange?: string }> {
  const results: Array<{ name: string; versionRange?: string }> = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line || line.startsWith("-")) continue;
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]{0,99})(?:\[[^\]]+\])?\s*([<>=!~]=?[^;\s]+)?/);
    if (!match) continue;
    const valid = validatePackageName(match[1]);
    if (valid) {
      results.push({ name: valid, versionRange: match[2]?.trim() });
    }
  }
  return results;
}

function parsePyprojectDeps(content: string): Array<{ name: string; versionRange?: string }> {
  const results: Array<{ name: string; versionRange?: string }> = [];
  const depsBlock = content.match(/dependencies\s*=\s*\[([\s\S]*?)\]/i);
  if (!depsBlock) return results;
  const entryRe = /["']([A-Za-z0-9][A-Za-z0-9._-]{0,99})(?:\[[^\]]+\])?\s*([<>=!~]=?[^"';]+)?["']/g;
  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(depsBlock[1])) !== null) {
    const valid = validatePackageName(m[1]);
    if (valid) {
      results.push({ name: valid, versionRange: m[2]?.trim() });
    }
  }
  return results;
}

function extractJsImports(content: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      specifiers.push(m[1]);
    }
  }
  return specifiers;
}

function extractPythonImports(content: string): string[] {
  const modules: string[] = [];
  const re = /^\s*(?:from\s+([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z0-9_]+)*\s+import|import\s+([A-Za-z_][A-Za-z0-9_]*))/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const mod = m[1] || m[2];
    if (mod) modules.push(mod);
  }
  return modules;
}

function extractCHeaders(content: string): string[] {
  const headers: string[] = [];
  const re = /^\s*#\s*include\s*<([^>]+)>/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    headers.push(m[1].trim());
  }
  return headers;
}

function toNpmPackageName(specifier: string): string | null {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("@/")) {
    return null;
  }
  if (NODE_BUILTIN_MODULES.has(specifier)) return null;
  if (specifier.startsWith("node:")) return null;
  const parts = specifier.split("/");
  const candidate = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  return validatePackageName(candidate);
}

/**
 * Deterministically analyzes user prompt + project files to pick the lightest
 * compatible runtime and minimal dependency set.
 */
export function analyzeProjectDependencies(input: {
  prompt?: string;
  files?: ReadonlyArray<ProjectFileInput>;
  alreadyInstalledAlpine?: ReadonlySet<string>;
}): DependencyAnalysis {
  const start = performance.now();
  const prompt = (input.prompt ?? "").trim();
  const promptLower = prompt.toLowerCase();
  const files = input.files ?? [];
  const installed = input.alreadyInstalledAlpine ?? new Set<string>();

  const alpine = new Set<DevPackageId>();
  const reasons: string[] = [];
  const projectDeps: DependencyRequirement[] = [];
  const seenDeps = new Set<string>();
  const systemLibraries = new Set<string>();

  const pushProjectDep = (req: DependencyRequirement) => {
    const key = `${req.ecosystem}:${req.name.toLowerCase()}`;
    if (seenDeps.has(key)) return;
    seenDeps.add(key);
    projectDeps.push(req);
  };

  let hasStaticWeb = false;
  let hasJs = false;
  let hasNodeRuntime = false;
  let hasReact = false;
  let hasNext = false;
  let hasVite = false;
  let hasPython = false;
  let hasCpp = false;
  let hasC = false;
  let hasMake = false;
  let hasCmake = false;
  let hasLockfile: string | null = null;
  let packageManager: PackageManagerId = null;

  const filePaths = new Set(files.map((f) => f.path.replace(/^\.\//, "")));

  // 1. Lockfiles & package manager detection
  if (filePaths.has("pnpm-lock.yaml")) {
    hasLockfile = "pnpm-lock.yaml";
    packageManager = "pnpm";
  } else if (filePaths.has("package-lock.json")) {
    hasLockfile = "package-lock.json";
    packageManager = "npm";
  } else if (filePaths.has("yarn.lock")) {
    hasLockfile = "yarn.lock";
    packageManager = "yarn";
  }

  // 2. File-by-file inspection
  for (const file of files) {
    const p = file.path.replace(/^\.\//, "");
    const lower = p.toLowerCase();

    if (lower === "index.html" || lower.endsWith(".html") || lower.endsWith(".css")) {
      hasStaticWeb = true;
    }

    if (lower === "package.json") {
      hasJs = true;
      hasNodeRuntime = true;
      const pkg = parsePackageJsonSafe(file.content);
      if (pkg) {
        if (!packageManager && pkg.packageManagerField) {
          if (pkg.packageManagerField.startsWith("pnpm")) packageManager = "pnpm";
          else if (pkg.packageManagerField.startsWith("yarn")) packageManager = "yarn";
          else if (pkg.packageManagerField.startsWith("npm")) packageManager = "npm";
        }
        const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
        if ("next" in allDeps) hasNext = true;
        if ("react" in allDeps || "react-dom" in allDeps) hasReact = true;
        if ("vite" in allDeps) hasVite = true;

        for (const [name, versionRange] of Object.entries(allDeps)) {
          const valid = validatePackageName(name);
          if (valid) {
            pushProjectDep({
              name: valid,
              versionRange,
              ecosystem: "npm",
              source: "manifest",
              required: true,
            });
          }
        }
      }
      addAlpine(alpine, reasons, "nodejs", "Detected package.json");
      addAlpine(alpine, reasons, "npm", "Detected package.json requiring npm package management");
      if (!packageManager) packageManager = "npm";
    } else if (lower === "requirements.txt") {
      hasPython = true;
      addAlpine(alpine, reasons, "python3", "Detected requirements.txt");
      addAlpine(alpine, reasons, "py3-pip", "Detected requirements.txt requiring pip");
      if (!packageManager) packageManager = "pip";
      for (const dep of parseRequirementsTxt(file.content)) {
        pushProjectDep({
          name: dep.name,
          versionRange: dep.versionRange,
          ecosystem: "pip",
          source: "manifest",
          required: true,
        });
      }
    } else if (lower === "pyproject.toml") {
      hasPython = true;
      addAlpine(alpine, reasons, "python3", "Detected pyproject.toml");
      addAlpine(alpine, reasons, "py3-pip", "Detected pyproject.toml requiring pip");
      if (!packageManager) packageManager = "pip";
      for (const dep of parsePyprojectDeps(file.content)) {
        pushProjectDep({
          name: dep.name,
          versionRange: dep.versionRange,
          ecosystem: "pip",
          source: "manifest",
          required: true,
        });
      }
    } else if (lower === "makefile" || lower === "gnumakefile") {
      hasMake = true;
      addAlpine(alpine, reasons, "make", "Detected Makefile");
    } else if (lower === "cmakelists.txt") {
      hasCmake = true;
      hasCpp = true;
      addAlpine(alpine, reasons, "cmake", "Detected CMakeLists.txt");
      addAlpine(alpine, reasons, "g++", "Detected CMakeLists.txt");
    } else if (lower.endsWith(".c")) {
      hasC = true;
      addAlpine(alpine, reasons, "gcc", `Detected C source file (${p})`);
      for (const h of extractCHeaders(file.content)) {
        const lib = C_HEADER_TO_LIB[h];
        if (lib) {
          systemLibraries.add(lib);
          addAlpine(alpine, reasons, lib as DevPackageId, `Header <${h}> requires ${lib}`);
        }
      }
    } else if (lower.endsWith(".cpp") || lower.endsWith(".cc") || lower.endsWith(".cxx") || lower.endsWith(".hpp")) {
      hasCpp = true;
      addAlpine(alpine, reasons, "g++", `Detected C++ source file (${p})`);
      for (const h of extractCHeaders(file.content)) {
        const lib = C_HEADER_TO_LIB[h];
        if (lib) {
          systemLibraries.add(lib);
          addAlpine(alpine, reasons, lib as DevPackageId, `Header <${h}> requires ${lib}`);
        }
      }
    } else if (lower.endsWith(".py")) {
      hasPython = true;
      addAlpine(alpine, reasons, "python3", `Detected Python file (${p})`);
      const mods = extractPythonImports(file.content);
      const thirdParty = mods.filter((m) => !PYTHON_STDLIB_MODULES.has(m));
      if (thirdParty.length > 0) {
        addAlpine(alpine, reasons, "py3-pip", `Detected third-party Python imports: ${thirdParty.slice(0, 4).join(", ")}`);
        if (!packageManager) packageManager = "pip";
        for (const mod of thirdParty) {
          const valid = validatePackageName(mod);
          if (valid) {
            pushProjectDep({
              name: valid,
              ecosystem: "pip",
              source: "import",
              required: true,
            });
          }
        }
      }
    } else if (lower.endsWith(".mjs") || lower.endsWith(".cjs") || lower.endsWith(".js") || lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".jsx")) {
      hasJs = true;
      if (lower.endsWith(".tsx") || lower.endsWith(".jsx")) hasReact = true;
      const imports = extractJsImports(file.content);
      for (const spec of imports) {
        if (NODE_BUILTIN_MODULES.has(spec) || spec.startsWith("node:")) {
          hasNodeRuntime = true;
          addAlpine(alpine, reasons, "nodejs", `Detected Node.js built-in import "${spec}"`);
          continue;
        }
        const pkgName = toNpmPackageName(spec);
        if (pkgName && !filePaths.has("package.json") && !hasStaticWeb) {
          hasNodeRuntime = true;
          pushProjectDep({
            name: pkgName,
            ecosystem: "npm",
            source: "import",
            required: true,
          });
          addAlpine(alpine, reasons, "nodejs", `Detected external JS import "${pkgName}"`);
          addAlpine(alpine, reasons, "npm", `Detected external JS import "${pkgName}"`);
        }
        if (pkgName === "react" || pkgName === "react-dom") hasReact = true;
        if (pkgName === "next") hasNext = true;
        if (pkgName === "vite") hasVite = true;
      }
    }
  }

  // 3. Prompt-driven detection (only when prompt clearly asks for a stack)
  if (/\bnext\.?js\b/i.test(prompt)) {
    hasNext = true;
    hasReact = true;
    hasNodeRuntime = true;
    addAlpine(alpine, reasons, "nodejs", "Prompt requests Next.js");
    addAlpine(alpine, reasons, "npm", "Prompt requests Next.js");
    if (!packageManager) packageManager = "npm";
  } else if (/\bvite\b/i.test(prompt)) {
    hasVite = true;
    hasNodeRuntime = true;
    addAlpine(alpine, reasons, "nodejs", "Prompt requests Vite");
    addAlpine(alpine, reasons, "npm", "Prompt requests Vite");
    if (!packageManager) packageManager = "npm";
  } else if (/\breact\b/i.test(prompt)) {
    hasReact = true;
    hasNodeRuntime = true;
    addAlpine(alpine, reasons, "nodejs", "Prompt requests React");
    addAlpine(alpine, reasons, "npm", "Prompt requests React");
    if (!packageManager) packageManager = "npm";
  } else if (/\b(node\.?js|express|fastify|npm\s+install|pnpm\s+install|node\s+script)\b/i.test(prompt)) {
    hasNodeRuntime = true;
    addAlpine(alpine, reasons, "nodejs", "Prompt requests Node.js runtime");
    addAlpine(alpine, reasons, "npm", "Prompt requests Node.js package management");
    if (!packageManager) packageManager = "npm";
  }

  if (/\b(python|flask|fastapi|django|pytest|pip\s+install|numpy|pandas)\b/i.test(prompt)) {
    hasPython = true;
    addAlpine(alpine, reasons, "python3", "Prompt requests Python");
    if (/\b(flask|fastapi|django|pytest|pip|numpy|pandas|requests|scipy)\b/i.test(prompt)) {
      addAlpine(alpine, reasons, "py3-pip", "Prompt references Python third-party packages");
      if (!packageManager) packageManager = "pip";
    }
  }

  if (/\b(c\+\+|g\+\+|cmake)\b/i.test(prompt)) {
    hasCpp = true;
    addAlpine(alpine, reasons, "g++", "Prompt requests C++ toolchain");
    if (/\bcmake\b/i.test(prompt)) {
      hasCmake = true;
      addAlpine(alpine, reasons, "cmake", "Prompt requests CMake");
    }
  } else if (/\b(gcc|compile\s+c\b|c\s+program|makefile)\b/i.test(prompt)) {
    hasC = true;
    addAlpine(alpine, reasons, "gcc", "Prompt requests C compiler");
    if (/\bmakefile\b/i.test(prompt)) {
      hasMake = true;
      addAlpine(alpine, reasons, "make", "Prompt requests Make");
    }
  }

  if (/\bsqlite\b/i.test(prompt) && !systemLibraries.has("sqlite")) {
    systemLibraries.add("sqlite");
    addAlpine(alpine, reasons, "sqlite", "Prompt requests SQLite");
  }
  if (/\bgit\s+(clone|init|status|commit|diff|log)\b/i.test(promptLower)) {
    addAlpine(alpine, reasons, "git", "Prompt requests Git CLI");
  }

  const staticPrompt =
    /\b(static(?:\s+[\w-]+){0,4}\s+(?:html|site|website|page|app)|html\/css\/js|landing\s+page|portfolio\s+page|simple\s+website|hello\s+page|calculator\s+page)\b/i.test(
      prompt,
    ) || (/\bindex\.html\b/i.test(prompt) && /\b[\w-]+\.(?:css|js)\b/i.test(prompt));

  // 4. Classify project kind & lightest compatible runtime
  const ecosystems = [
    hasNext || hasReact || hasVite || hasNodeRuntime ? 1 : 0,
    hasPython ? 1 : 0,
    hasC || hasCpp || hasMake || hasCmake ? 1 : 0,
  ].reduce((a, b) => a + b, 0);

  let projectKind: ProjectKind = "unknown";
  if (ecosystems > 1) projectKind = "mixed";
  else if (hasNext) projectKind = "nextjs";
  else if (hasVite) projectKind = "vite";
  else if (hasReact) projectKind = "react";
  else if (hasNodeRuntime) projectKind = "node";
  else if (hasPython) projectKind = "python";
  else if (hasC || hasCpp || hasMake || hasCmake) projectKind = "c-cpp";
  else if (hasStaticWeb || staticPrompt) projectKind = "static-web";
  else if (hasJs) projectKind = "static-web";

  const requiredAlpinePackages = Array.from(alpine);
  const resolved = resolvePackageDependencies(requiredAlpinePackages, installed);

  let recommendedRuntime: AdaptiveRuntimeTarget;
  if (requiredAlpinePackages.length > 0) {
    recommendedRuntime = "linux-alpine";
  } else if (projectKind === "static-web" && !hasNodeRuntime) {
    recommendedRuntime = "lightweight-preview";
    if (reasons.length === 0) {
      reasons.push("Static HTML/CSS/JS project — using lightweight preview without Linux toolchain installs.");
    }
  } else if (hasJs && !hasNodeRuntime) {
    recommendedRuntime = "lightweight-js";
    reasons.push("Simple JavaScript task — no Linux packages required.");
  } else if (/\b(shell|bash|linux|ls|grep|awk|sed|find|curl|chmod)\b/i.test(promptLower)) {
    recommendedRuntime = "linux-shell";
    reasons.push("Shell command task — BusyBox Linux sufficient without Alpine packages.");
  } else {
    recommendedRuntime = "lightweight-preview";
    if (reasons.length === 0) {
      reasons.push("No compiled or external toolchain detected — starting with lightweight environment.");
    }
  }

  const estimatedDownloadMb =
    Math.round(
      resolved.ordered.reduce((sum, id) => sum + (CATALOG_MB.get(id) ?? 0), 0) * 10,
    ) / 10;

  return {
    projectKind,
    recommendedRuntime,
    needsLinux: recommendedRuntime === "linux-shell" || recommendedRuntime === "linux-alpine",
    needsAlpine: recommendedRuntime === "linux-alpine",
    packageManager,
    lockfile: hasLockfile,
    requiredAlpinePackages,
    resolvedInstallOrder: resolved.ordered,
    requiredProjectDeps: projectDeps,
    systemLibraries: Array.from(systemLibraries).sort(),
    estimatedDownloadMb,
    reasons,
    analysisDurationMs: Math.round((performance.now() - start) * 100) / 100,
  };
}

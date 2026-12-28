// Original Orivelo acceptance and execution coordination. Pure functions are
// shared by the agent, persistence and regression tests.
export type LinkRequirement = { from: string; to: string };
export type ExecutionEvent = {
  seq: number;
  type: "file.committed" | "verification.failed" | "verification.passed" | "model.recovery";
  detail: string;
  at: number;
};

export function recordExecutionEvent(events: ExecutionEvent[], type: ExecutionEvent["type"], detail: string) {
  events.push({ seq: (events.at(-1)?.seq ?? 0) + 1, type, detail: detail.slice(0, 240), at: Date.now() });
  if (events.length > 64) events.splice(0, events.length - 64);
}

// Only infer directions explicitly stated in a request. General navigation
// requirements cannot be proven by a filename alone.
export function requestedLinks(prompt: string): LinkRequirement[] {
  const pages = [...new Set(prompt.match(/\b[\w-]+(?:\/[\w-]+)*\.html\b/gi) ?? [])];
  if (pages.length !== 2 || !/\b(?:link|anchor|href|navigate|navigation)\b/i.test(prompt)) return [];
  if (/\b(?:remove|delete|disable)\b.{0,30}\b(?:link|anchor)\b/i.test(prompt)) return [];
  const from = /\bfrom\s+([\w/-]+\.html)\b/i.exec(prompt)?.[1] ??
    (/\bonly edit\s+([\w/-]+\.html)\b/i.exec(prompt)?.[1]);
  const href = /\bhref\s*=\s*["']([\w/-]+\.html)["']/i.exec(prompt)?.[1];
  if (!from && !href) return [];
  const source = from ?? pages.find(p => p !== href);
  const target = href ?? pages.find(p => p !== source);
  if (!source || !target || source === target) return [];
  const result = [{ from: source, to: target }];
  if (/\b(?:back[- ]to[- ](?:store|home|main)|return link|back link|bidirectional)\b/i.test(prompt)) {
    result.push({ from: target, to: source });
  }
  return result;
}

export function resolveLocalReference(from: string, ref: string): string | null {
  const clean = ref.split(/[?#]/)[0]?.trim();
  if (!clean || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(clean)) return null;
  const parts: string[] = [];
  const combined = clean.startsWith("/") ? clean : from.slice(0, from.lastIndexOf("/") + 1) + clean;
  for (const part of combined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/") || null;
}

export function missingLinks(files: ReadonlyMap<string, string>, links: readonly LinkRequirement[]) {
  return links.filter(({ from, to }) => {
    const html = (files.get(from) ?? "").replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
    for (const match of html.matchAll(/<a\b([^>]*?)>/gi)) {
      const attrs = match[1];
      if (/(?:^|\s)hidden(?:\s|=|$)|aria-hidden\s*=\s*["']true["']/i.test(attrs)) continue;
      const href = /(?:^|\s)href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(attrs);
      if (href && resolveLocalReference(from, href[1] ?? href[2] ?? href[3]) === to) return false;
    }
    return true;
  });
}

// Build the bounded context directly from committed files, not old model
// summaries. A relevant existing file is preferred over unrelated history.
export function relevantFileContext(files: ReadonlyMap<string, string>, prompt: string, limit = 7000) {
  const paths = [...files.keys()].sort((a, b) => Number(prompt.includes(b)) - Number(prompt.includes(a)));
  let result = "";
  for (const path of paths) {
    const content = files.get(path) ?? "";
    const entry = JSON.stringify({ path, content: content.slice(0, 2400), truncated: content.length > 2400 });
    if (result.length + entry.length + 1 > limit) continue;
    result += entry + "\n";
  }
  return result;
}

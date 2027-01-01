/** Versioned transport for server-supplied public search evidence.
 * No HTML, executable markup, model-invented product fields or image fetches. */
export type SourceCard = { url: string; title: string; excerpt: string };
export type SourceCards = { version: 1; sources: SourceCard[] };
export function parseSourceCards(raw: string): SourceCards | null {
  if (raw.length > 14000) return null;
  try {
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const obj = data as Record<string, unknown>;
    if (obj.version !== 1 || !Array.isArray(obj.sources) || !obj.sources.length || obj.sources.length > 8) return null;
    if (Object.keys(obj).some(k => k !== "version" && k !== "sources")) return null;
    const sources: SourceCard[] = [];
    for (const item of obj.sources) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      if (Object.keys(item).some(k => !["url", "title", "excerpt"].includes(k))) return null;
      if (typeof item.url !== "string" || item.url.length > 2048 || typeof item.title !== "string" ||
          !item.title.trim() || item.title.length > 180 || typeof item.excerpt !== "string" || item.excerpt.length > 1000) return null;
      const url = new URL(item.url);
      if (url.protocol !== "https:" || url.username || url.password || url.port || !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname)) return null;
      if (sources.some(source => source.url === url.href)) continue;
      sources.push({url:url.href,title:item.title,excerpt:item.excerpt});
    }
    return sources.length ? {version:1,sources} : null;
  } catch { return null; }
}
export function sourceCardsBlock(items: readonly {url:string; title?:string; passage:string}[]): string {
  const sources = items.slice(0,8).map(item=>({url:item.url,title:(item.title?.trim() || item.url).slice(0,180),excerpt:item.passage.slice(0,600)}));
  const parsed = parseSourceCards(JSON.stringify({version:1,sources}));
  if (!parsed) return "";
  // Escape backticks in untrusted strings so evidence cannot terminate Markdown fences.
  const serialized = JSON.stringify(parsed).replace(/`/g,"\\u0060");
  return "\n\n```orivelo-sources\n"+serialized+"\n```\n";
}

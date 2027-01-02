import type { SupabaseClient } from "@supabase/supabase-js";
import { checked } from "./database";
import { Problem } from "./security";
import { validateText } from "./file-policy";
import { parseAttachment, type ParsedAttachment } from "./file-parser";
import { getOwnedArtifact } from "./tool-governance-store.ts";

export async function readFile(
  client: SupabaseClient,
  user: string,
  id: string,
) {
  const item = checked(
    await client
      .from("attachments")
      .select("name")
      .eq("user_id", user)
      .eq("id", id)
      .maybeSingle(),
  );
  if (item) {
    const blob = checked(
      await client.storage.from("forge-private").download(user + "/" + id),
    );
    if (!blob) throw new Problem(404, "Attachment unavailable.");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const text = validateText(item.name, bytes);
    return { blob, name: item.name as string, text };
  }
  const artifact = await getOwnedArtifact(user, id);
  if (!artifact) throw new Problem(404, "Attachment unavailable.");
  const cleanName = artifact.name.replace(/\.extracted\.txt$/i, "");
  return {
    blob: new Blob([artifact.contentText], { type: "text/plain; charset=utf-8" }),
    name: cleanName,
    text: artifact.contentText,
  };
}

export async function readParsedAttachment(
  client: SupabaseClient,
  user: string,
  id: string,
): Promise<ParsedAttachment & { blob?: Blob }> {
  const item = checked(
    await client
      .from("attachments")
      .select("name")
      .eq("user_id", user)
      .eq("id", id)
      .maybeSingle(),
  );
  if (item) {
    const blob = checked(
      await client.storage.from("forge-private").download(user + "/" + id),
    );
    if (!blob) throw new Problem(404, "Attachment unavailable.");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const parsed = await parseAttachment(item.name as string, bytes);
    return { ...parsed, blob };
  }
  // Support extended PDF/DOCX/XLSX/JSON/code parsed attachments stored in user-isolated agent_artifacts.
  const artifact = await getOwnedArtifact(user, id);
  if (!artifact) throw new Problem(404, "Attachment unavailable.");
  return {
    name: artifact.name.replace(/\.extracted\.txt$/i, ""),
    kind: "text",
    mimeType: artifact.mimeType,
    bytes: artifact.bytes,
    text: artifact.contentText,
    truncated: false,
    metadata: { source: "agent_artifacts", sha256: artifact.sha256 },
  };
}

import { fenceUntrustedText } from "./ssrf.ts";
import { selectRelevantDocumentChunks } from "../lib/retrieval.ts";

export async function documentText(
  client: SupabaseClient,
  user: string,
  id: string,
  options?: { query?: string; maxChars?: number },
): Promise<string> {
  const parsed = await readParsedAttachment(client, user, id);
  const metaParts: string[] = [`file=${parsed.name}`, `kind=${parsed.kind}`, `bytes=${parsed.bytes}`];
  if (parsed.truncated) metaParts.push("truncated=true");
  if (parsed.metadata.visualAnalysisPerformed === false) {
    metaParts.push("visualAnalysisPerformed=false");
  }
  if (parsed.metadata.scannedOrUnsupported === true) {
    metaParts.push("ocr=unsupported");
  }
  if (typeof parsed.metadata.sheetCount === "number") {
    metaParts.push(`sheets=${parsed.metadata.sheetCount}`);
  }
  if (typeof parsed.metadata.rowCount === "number") {
    metaParts.push(`rows=${parsed.metadata.rowCount}`);
  }
  if (typeof parsed.metadata.validJson === "boolean") {
    metaParts.push(`validJson=${parsed.metadata.validJson}`);
  }
  const maxChars = options?.maxChars ?? 10_000;
  let body = parsed.text;
  if (options?.query?.trim() && parsed.text.length > maxChars) {
    const selected = selectRelevantDocumentChunks(parsed.text, options.query, {
      maxChars,
      includeLeadChunk: true,
    });
    body = selected.text;
    metaParts.push(`chunks=${selected.selectedChunks.length}/${selected.totalChunks}`);
    if (selected.truncated) metaParts.push("rag_selected=true");
  }
  const safeName = parsed.name.replace(/["\r\n]/g, "").slice(0, 100);
  const fenced = fenceUntrustedText(body, `attachment:${safeName}`, maxChars + 512);
  return `[ATTACHMENT ${metaParts.join(" | ")}]\n${fenced}`;
}

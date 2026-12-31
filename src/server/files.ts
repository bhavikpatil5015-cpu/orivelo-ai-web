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

export async function documentText(
  client: SupabaseClient,
  user: string,
  id: string,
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
  return `[ATTACHMENT ${metaParts.join(" | ")}]\n${parsed.text}`;
}

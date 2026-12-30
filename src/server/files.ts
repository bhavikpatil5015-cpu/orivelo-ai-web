import type { SupabaseClient } from "@supabase/supabase-js";
import { checked } from "./database";
import { Problem } from "./security";
import { validateText } from "./file-policy";
import { parseAttachment, type ParsedAttachment } from "./file-parser";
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
  if (!item) throw new Problem(404, "Attachment unavailable.");
  const blob = checked(
    await client.storage.from("forge-private").download(user + "/" + id),
  );
  if (!blob) throw new Problem(404, "Attachment unavailable.");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const text = validateText(item.name, bytes);
  return { blob, name: item.name as string, text };
}
import { getOwnedArtifact } from "./tool-governance-store.ts";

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
) {
  return (await readParsedAttachment(client, user, id)).text;
}

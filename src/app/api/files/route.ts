import { z } from "zod";
import { identity } from "@/server/auth";
import { enforceAccessPolicies } from "@/server/admin/platform";
import {
  body,
  bytes,
  checkDistributedRateLimit,
  getClientIp,
  route,
  Problem,
  privateHeaders,
} from "@/server/security";
import { MAX_DOCUMENT_BYTES } from "@/lib/file-intelligence";
import { parseAttachment } from "@/server/file-parser";
import { readFile } from "@/server/files";
import { validateText } from "@/server/file-policy";
import { privileged } from "@/server/privileged";
import { indexArtifactRagChunks } from "@/server/semantic-rag";
import { saveGeneratedArtifact } from "@/server/tool-governance-store";
export const POST = route(async (req) => {
  const { client, id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rl = await checkDistributedRateLimit("upload", id, 15, 60);
  if (!rl.ok) {
    throw new Problem(
      429,
      `Too many uploads. Please wait ${rl.retryAfterSeconds}s and try again.`,
      {
        code: "rate_limit",
        scope: "upload",
        retryAfterSeconds: rl.retryAfterSeconds,
      },
    );
  }
  const params = new URL(req.url).searchParams;
  let name = "";
  try {
    name = decodeURIComponent(req.headers.get("x-filename") ?? "");
  } catch {}
  if (params.get("parse") === "1") {
    const data = await bytes(req, MAX_DOCUMENT_BYTES);
    const parsed = await parseAttachment(name, data);
    const header = `[PARSED ${parsed.name} | kind=${parsed.kind} | bytes=${parsed.bytes}${parsed.truncated ? " | truncated=true" : ""}]\n`;
    const bodyText = parsed.text.trim() ? `${header}${parsed.text}`.slice(0, 260_000) : header;
    const artifact = await saveGeneratedArtifact(id, {
      name: `${parsed.name}.extracted.txt`,
      mimeType: "text/plain; charset=utf-8",
      contentText: bodyText,
    });
    if (parsed.text.trim().length > 1800) {
      await indexArtifactRagChunks(id, "artifact", artifact.id, parsed.text, {
        heading: parsed.name,
      }).catch(() => {});
    }
    return {
      ok: true,
      name: parsed.name,
      kind: parsed.kind,
      mimeType: parsed.mimeType,
      bytes: parsed.bytes,
      truncated: parsed.truncated,
      metadata: parsed.metadata,
      text: parsed.text,
      ...(parsed.imageDataUrl ? { imageDataUrl: parsed.imageDataUrl } : {}),
      artifactId: artifact.id,
    };
  }
  const data = await bytes(req, 65536);
  validateText(name, data);
  return privileged(client, id, { action: "upload", name, data });
});
export const DELETE = route(async (req) => {
  const { client, id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const file = await body(req, z.strictObject({ id: z.uuid() }));
  return privileged(client, id, { action: "delete-file", id: file.id });
});
export const GET = route(async (req) => {
  const { client, id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const params = new URL(req.url).searchParams;
  const key = z.uuid().safeParse(params.get("id"));
  if (!key.success) throw new Problem(400, "Invalid file ID.");
  const file = await readFile(client, id, key.data);
  if (params.get("download") === "1")
    return new Response(file.blob, {
      headers: {
        ...privateHeaders,
        "Content-Type": "application/octet-stream",
        "Content-Disposition":
          "attachment; filename*=UTF-8''" + encodeURIComponent(file.name),
      },
    });
  return { text: file.text };
});

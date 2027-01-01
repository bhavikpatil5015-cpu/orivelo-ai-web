import { z } from "zod";
import { identity } from "@/server/auth";
import { enforceAccessPolicies } from "@/server/admin/platform";
import { body, getClientIp, privateHeaders, Problem, route } from "@/server/security";
import {
  deleteOwnedArtifact,
  getArtifactTtlMs,
  getOwnedArtifact,
  listUserArtifacts,
} from "@/server/tool-governance-store";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const url = new URL(req.url);
  const artifactId = url.searchParams.get("id");
  if (!artifactId) {
    const artifacts = await listUserArtifacts(id, 25);
    return {
      artifacts,
      ttlHours: Math.round(getArtifactTtlMs() / 3_600_000),
      supportedFormats: ["markdown", "json", "csv (formula-safe)"],
      unsupportedCapabilities: [
        "OCR for scanned/image-only PDFs",
        "Binary DOCX/XLSX generation",
        "Local/sandbox code execution",
      ],
    };
  }
  const parsed = z.string().uuid().safeParse(artifactId);
  if (!parsed.success) throw new Problem(400, "Invalid artifact ID.");
  const art = await getOwnedArtifact(id, parsed.data);
  if (!art) throw new Problem(404, "Artifact not found or expired.");

  if (url.searchParams.get("download") === "1") {
    return new Response(art.contentText, {
      headers: {
        ...privateHeaders,
        "Content-Type": art.mimeType,
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(art.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "X-Orivelo-Artifact-Sha256": art.sha256,
      },
    });
  }
  return {
    id: art.id,
    name: art.name,
    mimeType: art.mimeType,
    bytes: art.bytes,
    sha256: art.sha256,
    expiresAt: art.expiresAt ?? null,
    content: art.contentText,
    createdAt: art.createdAt,
  };
});

export const DELETE = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const payload = await body(req, z.strictObject({ id: z.string().uuid() }));
  const deleted = await deleteOwnedArtifact(id, payload.id);
  if (!deleted) throw new Problem(404, "Artifact not found.");
  return { ok: true };
});

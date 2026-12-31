"use client";

import { useState } from "react";
import { Download, FileText, Trash2, AlertCircle, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api, downloadArtifact } from "@/lib/cloud";

export interface ArtifactCardPayload {
  artifactId: string;
  name: string;
  format?: string;
  bytes?: number;
  mimeType?: string;
  sha256?: string;
  expiresAt?: string | null;
}

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes)) return "Unknown size";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function detectFormatLabel(art: ArtifactCardPayload): string {
  const fmt = (art.format ?? "").toLowerCase();
  if (fmt === "csv" || art.mimeType?.includes("csv") || /\.csv$/i.test(art.name)) return "CSV";
  if (fmt === "json" || art.mimeType?.includes("json") || /\.json$/i.test(art.name)) return "JSON";
  if (fmt === "markdown" || art.mimeType?.includes("markdown") || /\.md$/i.test(art.name)) return "Markdown";
  return fmt ? fmt.toUpperCase() : "File";
}

export function ArtifactCard({
  rawJson,
  data,
  userId,
}: {
  rawJson?: string;
  data?: ArtifactCardPayload;
  userId?: string;
}) {
  const [downloading, setDownloading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renderedAt] = useState(() => Date.now());

  let artifact: ArtifactCardPayload | null = data ?? null;
  if (!artifact && rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as Partial<ArtifactCardPayload>;
      if (parsed && typeof parsed.artifactId === "string" && typeof parsed.name === "string") {
        artifact = {
          artifactId: parsed.artifactId,
          name: parsed.name,
          format: typeof parsed.format === "string" ? parsed.format : undefined,
          bytes: typeof parsed.bytes === "number" ? parsed.bytes : undefined,
          mimeType: typeof parsed.mimeType === "string" ? parsed.mimeType : undefined,
          sha256: typeof parsed.sha256 === "string" ? parsed.sha256 : undefined,
          expiresAt: typeof parsed.expiresAt === "string" ? parsed.expiresAt : null,
        };
      }
    } catch {
      artifact = null;
    }
  }

  if (!artifact) {
    return (
      <div className="card task-panel" style={{ fontSize: 12.5 }}>
        Invalid artifact card payload.
      </div>
    );
  }

  const expired =
    Boolean(artifact.expiresAt) &&
    Number.isFinite(Date.parse(artifact.expiresAt!)) &&
    Date.parse(artifact.expiresAt!) <= renderedAt;

  async function handleDownload() {
    if (!artifact || !userId || downloading || deleted || expired) return;
    setDownloading(true);
    setError(null);
    try {
      await downloadArtifact(userId, artifact.artifactId, artifact.name);
      setDownloaded(true);
      setTimeout(() => setDownloaded(false), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed.");
    } finally {
      setDownloading(false);
    }
  }

  async function handleDelete() {
    if (!artifact || !userId || deleting || deleted) return;
    setDeleting(true);
    setError(null);
    try {
      await api(userId, "artifacts", "DELETE", { id: artifact.artifactId });
      setDeleted(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to delete artifact.");
    } finally {
      setDeleting(false);
    }
  }

  const formatLabel = detectFormatLabel(artifact);

  return (
    <div
      className="card task-panel"
      role="region"
      aria-label={`Downloadable artifact ${artifact.name}`}
      style={{ display: "grid", gap: 8, margin: "8px 0" }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <FileText size={15} aria-hidden="true" />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {artifact.name}
            </div>
            <div className="muted" style={{ fontSize: 11.5 }}>
              {formatLabel} · {formatBytes(artifact.bytes)}
              {artifact.sha256 ? ` · sha256:${artifact.sha256.slice(0, 8)}` : ""}
              {expired ? " · expired" : ""}
            </div>
          </div>
        </div>
        <span className="pill">{formatLabel}</span>
      </div>

      {error && (
        <p
          role="alert"
          style={{
            margin: 0,
            fontSize: 12,
            color: "var(--danger)",
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <AlertCircle size={13} aria-hidden="true" /> {error}
        </p>
      )}

      {deleted ? (
        <p className="muted" role="status" style={{ margin: 0, fontSize: 12.5 }}>
          Artifact deleted from your account.
        </p>
      ) : expired ? (
        <p className="muted" role="status" style={{ margin: 0, fontSize: 12.5 }}>
          This private artifact has expired and can no longer be downloaded.
        </p>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <Button
            size="sm"
            disabled={downloading || !userId}
            onClick={() => void handleDownload()}
          >
            {downloaded ? <Check size={13} /> : <Download size={13} />}
            {downloading ? "Downloading…" : downloaded ? "Downloaded" : "Download"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={deleting || !userId}
            onClick={() => void handleDelete()}
            aria-label={`Delete ${artifact.name}`}
          >
            <Trash2 size={13} /> {deleting ? "Deleting…" : "Delete"}
          </Button>
        </div>
      )}
    </div>
  );
}

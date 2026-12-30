import { useSignal } from "./realtime";
import { useMemo, useRef, useState, useEffect } from "react";
import Link from "next/link";
import {
  Activity,
  BrainCircuit,
  Check,
  ChevronLeft,
  Download,
  Eye,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Info,
  Lock,
  LogOut,
  Palette,
  Plug,
  RefreshCw,
  Search,
  Shield,
  Sliders,
  Sparkles,
  Trash2,
  User,
  WifiOff,
} from "lucide-react";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { History, Pages } from "./projects";
import { IntelligenceSection } from "./settings/intelligence-section";
import { AboutSection } from "./settings/about-section";
import { ProfileSection } from "./settings/profile-section";
import { DiagnosticsSection } from "./settings/diagnostics-section";
import { UsageSection } from "./settings/usage-section";
import { DataControlsSection } from "./settings/data-controls-section";
import { IntegrationsSection } from "./settings/integrations-section";
import { MemorySection } from "./settings/memory-section";
import type { OriveloState, Update } from "@/lib/workspace";

const LANGUAGE_SUGGESTIONS = [
  "English",
  "Hindi",
  "Hinglish",
  "Gujarati",
  "Marathi",
  "Bengali",
  "Tamil",
  "Telugu",
  "Spanish",
  "French",
  "German",
  "Portuguese",
  "Arabic",
  "Urdu",
  "Japanese",
  "Korean",
  "Chinese (Simplified)",
];

export function Account({
  user,
  admin,
  signOutOnly = false,
}: {
  user: string;
  admin: boolean;
  signOutOnly?: boolean;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function action(kind: "logout" | "delete") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api(
        user,
        "auth",
        "POST",
        { action: kind },
        { "x-confirm-delete": kind === "delete" ? "DELETE" : "" },
      );
      try {
        sessionStorage.removeItem("forge:" + user + ":current");
        sessionStorage.removeItem("forge:" + user + ":mode");
        localStorage.removeItem("forge:" + user + ":selection");
      } catch {
        /* Ignore storage restrictions on logout. */
      }
      if (typeof BroadcastChannel !== "undefined") {
        const channel = new BroadcastChannel("orivelo-web-auth");
        channel.postMessage({ type: "signed-out" });
        channel.close();
      }
      window.location.replace("/auth");
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
      setConfirmDelete(false);
    }
  }

  return (
    <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {admin && (
          <Button asChild variant="outline" size="sm">
            <Link href="/admin">Orivelo Console (Admin)</Link>
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void action("logout")}
        >
          <LogOut size={14} />
          {busy ? "Working…" : "Sign out"}
        </Button>
        {!signOutOnly && (
          <Button
            variant="danger"
            size="sm"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 size={14} />
            Delete account
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" style={{ color: "var(--danger)", fontSize: 12.5, margin: 0 }}>
          {error}
        </p>
      )}
      <ConfirmDialog
        open={confirmDelete}
        title="Delete your account?"
        description="This permanently deletes your account, conversations, private files, and cloud records. This action cannot be undone."
        confirmLabel="Delete account"
        destructive
        requiredText="DELETE"
        busy={busy}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => action("delete")}
      />
    </div>
  );
}

type FileItem = { id: string; name: string; bytes: number };
type Category =
  | "profile"
  | "general"
  | "appearance"
  | "intelligence"
  | "integrations"
  | "memory"
  | "usage"
  | "diagnostics"
  | "data-controls"
  | "privacy"
  | "security"
  | "about";

const categories: { id: Category; label: string; icon: typeof User }[] = [
  { id: "profile", label: "Profile", icon: User },
  { id: "general", label: "General", icon: Sliders },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "intelligence", label: "Intelligence", icon: BrainCircuit },
  { id: "integrations", label: "Integrations", icon: Plug },
  { id: "memory", label: "Memory", icon: Sparkles },
  { id: "usage", label: "Usage", icon: Activity },
  { id: "diagnostics", label: "Diagnostics", icon: Activity },
  { id: "data-controls", label: "Data Controls", icon: Trash2 },
  { id: "privacy", label: "Data & Privacy", icon: Shield },
  { id: "security", label: "Security", icon: Lock },
  { id: "about", label: "About", icon: Info },
];

function fileIcon(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".csv")) return FileSpreadsheet;
  if (lower.endsWith(".md")) return FileCode2;
  return FileText;
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function Settings({
  user,
  state,
  update,
  imported,
  importLegacy,
  clear,
  onDeleteConversation,
  isAdmin = false,
  email = "",
  avatarUrl = null,
  syncState = "synced",
  syncError = "",
  onRetrySync,
}: {
  user: string;
  state: OriveloState;
  update: Update;
  imported: boolean;
  importLegacy: () => Promise<void>;
  clear?: () => void | Promise<void>;
  onDeleteConversation?: (id: string) => void | Promise<void>;
  isAdmin?: boolean;
  email?: string;
  avatarUrl?: string | null;
  syncState?: "loading" | "saving" | "synced" | "error" | "offline";
  syncError?: string;
  onRetrySync?: () => void;
}) {
  const [category, setCategory] = useState<Category>("general");
  const [mobileDetail, setMobileDetail] = useState(false);
  const [page, setPage] = useState(0);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [fileQuery, setFileQuery] = useState("");
  const [fileSort, setFileSort] = useState<"name" | "size">("name");
  const [preview, setPreview] = useState<{ name: string; text: string } | null>(
    null,
  );
  const [loadingFiles, setLoadingFiles] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [pendingAction, setPendingAction] = useState<
    | null
    | { type: "delete_file"; file: FileItem }
    | { type: "import_legacy" }
  >(null);
  const [actionBusy, setActionBusy] = useState(false);
  const filesRevision = useSignal(user, "files");
  const [usage, setUsage] = useState("Loading usage…");
  const [languageDraft, setLanguageDraft] = useState(state.language ?? "English");
  const [instructionsDraft, setInstructionsDraft] = useState(state.instructions ?? "");
  const [langDirty, setLangDirty] = useState(false);
  const [instDirty, setInstDirty] = useState(false);
  const [prevRemoteLang, setPrevRemoteLang] = useState(state.language ?? "English");
  const [prevRemoteInst, setPrevRemoteInst] = useState(state.instructions ?? "");
  const langTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const instTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latestLangRef = useRef(languageDraft);
  const latestInstRef = useRef(instructionsDraft);

  const remoteLang = state.language ?? "English";
  const remoteInst = state.instructions ?? "";
  if (remoteLang !== prevRemoteLang) {
    setPrevRemoteLang(remoteLang);
    if (!langDirty) setLanguageDraft(remoteLang);
  }
  if (remoteInst !== prevRemoteInst) {
    setPrevRemoteInst(remoteInst);
    if (!instDirty) setInstructionsDraft(remoteInst);
  }

  useEffect(() => {
    latestLangRef.current = languageDraft;
  }, [languageDraft]);
  useEffect(() => {
    latestInstRef.current = instructionsDraft;
  }, [instructionsDraft]);
  useEffect(() => {
    return () => {
      if (langTimerRef.current) {
        clearTimeout(langTimerRef.current);
        langTimerRef.current = undefined;
        const val = latestLangRef.current;
        update((s) => ((s.language ?? "English") === val ? s : { ...s, language: val }));
      }
      if (instTimerRef.current) {
        clearTimeout(instTimerRef.current);
        instTimerRef.current = undefined;
        const val = latestInstRef.current;
        update((s) => ((s.instructions ?? "") === val ? s : { ...s, instructions: val }));
      }
    };
  }, [update]);

  useEffect(() => {
    let live = true;
    api(user, "records?table=attachments&page=" + page)
      .then((list: FileItem[]) => {
        if (live) {
          setFiles(list);
          setLoadingFiles(false);
        }
      })
      .catch(() => {
        if (live) {
          setLoadingFiles(false);
          setError("Unable to load account records.");
        }
      });
    return () => {
      live = false;
    };
  }, [user, page, filesRevision]);

  useEffect(() => {
    if (category !== "intelligence" && category !== "usage") return;
    let live = true;
    api(user, "usage", "GET")
      .then((data: { calls?: number; reportedTokens?: number }) => {
        if (live && typeof data.calls === "number") {
          setUsage(
            `${data.calls} total call${data.calls === 1 ? "" : "s"} · ${data.reportedTokens ?? 0} reported tokens`,
          );
        }
      })
      .catch(() => {
        if (live) setUsage("Usage summary unavailable.");
      });
    return () => {
      live = false;
    };
  }, [user, category]);

  const visibleFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    const list = files.filter((f) => !q || f.name.toLowerCase().includes(q));
    return [...list].sort((a, b) =>
      fileSort === "size" ? b.bytes - a.bytes : a.name.localeCompare(b.name),
    );
  }, [files, fileQuery, fileSort]);

  async function exportData() {
    if (exporting) return;
    setExporting(true);
    setError("");
    try {
      const data = await api(user, "records?table=export");
      const attachments = Array.isArray(data?.attachments) ? data.attachments : [];
      for (const file of attachments) {
        if (file?.id) {
          file.text = (await api(user, "files?id=" + file.id)).text;
        }
      }
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = "orivelo-workspace.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setError("Export failed. Please retry.");
    } finally {
      setExporting(false);
    }
  }

  async function executePendingAction() {
    if (!pendingAction || actionBusy) return;
    setActionBusy(true);
    setError("");
    try {
      if (pendingAction.type === "delete_file") {
        const file = pendingAction.file;
        await api(user, "files", "DELETE", { id: file.id });
        setFiles((old) => old.filter((x) => x.id !== file.id));
        setPreview((p) => (p?.name === file.name ? null : p));
      } else if (pendingAction.type === "import_legacy") {
        await importLegacy();
      }
      setPendingAction(null);
    } catch {
      setError(
        pendingAction.type === "delete_file"
          ? "Delete failed. Please try again."
          : "Import failed. Please try again.",
      );
      setPendingAction(null);
    } finally {
      setActionBusy(false);
    }
  }

  const syncBadge =
    syncState === "error" || syncState === "offline" ? (
      <button
        type="button"
        className="sync-pill error"
        onClick={onRetrySync}
        title={syncError || "Retry cloud sync"}
      >
        {syncState === "offline" ? <WifiOff size={11} /> : <RefreshCw size={11} />}
        <span>{syncState === "offline" ? "Offline · Retry" : "Sync paused · Retry"}</span>
      </button>
    ) : (
      <span className={`sync-pill ${syncState}`}>
        <span className="sync-dot" aria-hidden="true" />
        <span>
          {syncState === "saving"
            ? "Saving…"
            : syncState === "loading"
              ? "Connecting…"
              : "Synced"}
        </span>
      </span>
    );

  const instructionsLength = instructionsDraft.length;

  return (
    <div className={`settings-layout ${mobileDetail ? "is-mobile-detail" : ""}`}>
      <nav className="settings-nav" aria-label="Settings categories">
        {categories
          .filter(({ id }) => id !== "diagnostics" || isAdmin)
          .map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className={`settings-nav-btn ${category === id ? "active" : ""}`}
              onClick={() => {
                setError("");
                setCategory(id);
                setMobileDetail(true);
              }}
              aria-current={category === id ? "true" : undefined}
            >
              <Icon size={15} />
              <span>{label}</span>
            </button>
          ))}
      </nav>

      <div className="settings-content">
        <button
          type="button"
          className="settings-mobile-back"
          onClick={() => setMobileDetail(false)}
        >
          <ChevronLeft size={16} />
          <span>Settings</span>
        </button>
        {error && (
          <p role="alert" className="auth-status is-error" style={{ margin: 0 }}>
            {error}
          </p>
        )}

        {category === "diagnostics" && isAdmin && (
          <DiagnosticsSection user={user} state={state} syncState={syncState} />
        )}

        {category === "general" && (
          <div className="card task-panel">
            <h3>General</h3>
            <p className="muted">
              Response language, default instructions, and synchronization status.
            </p>
            <div className="settings-row">
              <div className="settings-row-info">
                <strong>Cloud sync</strong>
                <span>
                  {syncState === "offline"
                    ? "You are offline. Changes are saved locally and sync when reconnected."
                    : syncState === "error"
                      ? syncError || "Cloud sync unavailable. Working locally."
                      : "Background synchronization across your signed-in sessions."}
                </span>
              </div>
              {syncBadge}
            </div>
            <div className="settings-row settings-form-row">
              <div className="settings-row-info" style={{ flex: 1 }}>
                <strong id="pref-lang-label">Response language</strong>
                <span>Preferred language sent with AI requests.</span>
              </div>
              <input
                className="field"
                list="orivelo-language-options"
                style={{ maxWidth: 220 }}
                aria-labelledby="pref-lang-label"
                maxLength={48}
                placeholder="English"
                value={languageDraft}
                onChange={(e) => {
                  const language = e.target.value;
                  setLanguageDraft(language);
                  setLangDirty(true);
                  latestLangRef.current = language;
                  clearTimeout(langTimerRef.current);
                  langTimerRef.current = setTimeout(() => {
                    langTimerRef.current = undefined;
                    setLangDirty(false);
                    update((s) => ({ ...s, language }));
                  }, 500);
                }}
                onBlur={() => {
                  if (langTimerRef.current) {
                    clearTimeout(langTimerRef.current);
                    langTimerRef.current = undefined;
                  }
                  setLangDirty(false);
                  const language = latestLangRef.current;
                  if ((state.language ?? "English") !== language) {
                    update((s) => ({ ...s, language }));
                  }
                }}
              />
              <datalist id="orivelo-language-options">
                {LANGUAGE_SUGGESTIONS.map((lang) => (
                  <option key={lang} value={lang} />
                ))}
              </datalist>
            </div>
            <div style={{ paddingTop: 14 }}>
              <label style={{ display: "grid", gap: 6, fontSize: 13 }}>
                <span style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <strong>Response instructions</strong>
                  <span className="muted" style={{ fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
                    {instructionsLength}/1,200
                  </span>
                </span>
                <textarea
                  className="field"
                  dir="auto"
                  rows={3}
                  maxLength={1200}
                  placeholder="Optional guidance for tone, formatting, or level of detail."
                  value={instructionsDraft}
                  onChange={(e) => {
                    const instructions = e.target.value;
                    setInstructionsDraft(instructions);
                    setInstDirty(true);
                    latestInstRef.current = instructions;
                    clearTimeout(instTimerRef.current);
                    instTimerRef.current = setTimeout(() => {
                      instTimerRef.current = undefined;
                      setInstDirty(false);
                      update((s) => ({ ...s, instructions }));
                    }, 500);
                  }}
                  onBlur={() => {
                    if (instTimerRef.current) {
                      clearTimeout(instTimerRef.current);
                      instTimerRef.current = undefined;
                    }
                    setInstDirty(false);
                    const instructions = latestInstRef.current;
                    if ((state.instructions ?? "") !== instructions) {
                      update((s) => ({ ...s, instructions }));
                    }
                  }}
                />
              </label>
            </div>
          </div>
        )}

        {category === "profile" && (
          <div className="card task-panel">
            <ProfileSection
              displayName={state.name}
              email={email}
              avatarUrl={avatarUrl}
              onSaveName={(name) => update((s) => ({ ...s, name }))}
            />
            <div style={{ borderTop: "1px solid var(--color-rule)", paddingTop: 4 }}>
              <Account user={user} admin={isAdmin} />
            </div>
          </div>
        )}

        {category === "appearance" && (
          <div className="card task-panel">
            <h3>Appearance</h3>
            <p className="muted">
              Switch between dark obsidian and crisp light monochrome surfaces.
            </p>
            <div className="theme-grid" role="radiogroup" aria-label="Color theme">
              <button
                type="button"
                role="radio"
                aria-checked={state.theme === "dark"}
                className={`theme-card ${state.theme === "dark" ? "is-active" : ""}`}
                onClick={() => update((s) => ({ ...s, theme: "dark" }))}
              >
                <span className="theme-preview is-dark" aria-hidden="true">
                  <i />
                  <i />
                </span>
                <span className="theme-card-meta">
                  <strong>Dark</strong>
                  <span>Obsidian charcoal</span>
                </span>
                {state.theme === "dark" && <Check size={15} className="theme-check" aria-hidden="true" />}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={state.theme === "light"}
                className={`theme-card ${state.theme === "light" ? "is-active" : ""}`}
                onClick={() => update((s) => ({ ...s, theme: "light" }))}
              >
                <span className="theme-preview is-light" aria-hidden="true">
                  <i />
                  <i />
                </span>
                <span className="theme-card-meta">
                  <strong>Light</strong>
                  <span>Neutral paper white</span>
                </span>
                {state.theme === "light" && <Check size={15} className="theme-check" aria-hidden="true" />}
              </button>
            </div>
            <div className="settings-row" style={{ marginTop: 12 }}>
              <div className="settings-row-info">
                <strong>Reduced motion</strong>
                <span>Follows your device&apos;s prefers-reduced-motion setting automatically.</span>
              </div>
              <span className="pill">Automatic</span>
            </div>
          </div>
        )}

        {category === "usage" && <UsageSection usage={usage} userId={user} />}

        {category === "data-controls" && (
          <DataControlsSection
            user={user}
            state={state}
            update={update}
            onDeleteConversation={onDeleteConversation}
            onClearConversations={clear}
          />
        )}

        {category === "security" && (
          <div className="card task-panel">
            <h3>Security</h3>
            <p className="muted">
              Authentication status, password recovery, and session controls.
            </p>
            <div className="settings-row">
              <div className="settings-row-info">
                <strong>Verified email</strong>
                <span>{email || "Authenticated via Supabase"}</span>
              </div>
              <span className="pill pill-success">Verified</span>
            </div>
            <div className="settings-row">
              <div className="settings-row-info">
                <strong>Password recovery</strong>
                <span>Reset your password from the sign-in screen.</span>
              </div>
              <Button asChild variant="outline" size="sm">
                <Link href="/auth?mode=reset">Update</Link>
              </Button>
            </div>
            <div className="settings-row">
              <div className="settings-row-info">
                <strong>Session management</strong>
                <span>Sign out of this browser session.</span>
              </div>
              <span className="pill">Current device</span>
            </div>
            <Account user={user} admin={isAdmin} signOutOnly />
          </div>
        )}

        {category === "intelligence" && (
          <IntelligenceSection
            usage={usage}
            shareContext={state.shareContext !== false}
            onToggleContext={(shareContext) =>
              update((s) => ({ ...s, shareContext }))
            }
          />
        )}

        {category === "integrations" && <IntegrationsSection user={user} />}

        {category === "memory" && <MemorySection user={user} />}

        {category === "privacy" && (
          <>
            <div className="card task-panel">
              <h3>File Manager</h3>
              <p className="muted">
                Private UTF-8 TXT, MD, and CSV attachments (max 64 KiB each).
              </p>

              <div className="file-toolbar">
                <div style={{ position: "relative", flex: 1, minWidth: 180 }}>
                  <Search
                    size={14}
                    aria-hidden="true"
                    style={{
                      position: "absolute",
                      left: 10,
                      top: "50%",
                      transform: "translateY(-50%)",
                      color: "var(--muted)",
                      pointerEvents: "none",
                    }}
                  />
                  <input
                    className="field"
                    style={{ paddingLeft: 32 }}
                    aria-label="Search private files"
                    placeholder="Search files…"
                    value={fileQuery}
                    onChange={(e) => setFileQuery(e.target.value)}
                  />
                </div>
                <select
                  className="field"
                  style={{ width: 132, flex: "none" }}
                  aria-label="Sort files"
                  value={fileSort}
                  onChange={(e) =>
                    setFileSort(e.target.value === "size" ? "size" : "name")
                  }
                >
                  <option value="name">Sort: Name</option>
                  <option value="size">Sort: Size</option>
                </select>
              </div>

              {loadingFiles ? (
                <p className="muted" style={{ fontSize: 13 }} role="status">
                  Loading files…
                </p>
              ) : visibleFiles.length === 0 ? (
                <p className="muted" style={{ fontSize: 13 }}>
                  {fileQuery
                    ? "No matching files found."
                    : "No private files uploaded yet. Attach files from the chat composer."}
                </p>
              ) : (
                <div className="file-list">
                  {visibleFiles.map((file) => {
                    const Icon = fileIcon(file.name);
                    return (
                      <div className="file-row" key={file.id}>
                        <div className="file-row-meta">
                          <Icon size={15} style={{ flex: "none" }} aria-hidden="true" />
                          <div style={{ minWidth: 0 }}>
                            <div className="file-row-name">{file.name}</div>
                            <div className="file-row-size">
                              {formatBytes(file.bytes)}
                            </div>
                          </div>
                        </div>
                        <div className="file-row-actions">
                          <button
                            type="button"
                            className="iconbtn"
                            title="Preview"
                            aria-label={`Preview ${file.name}`}
                            onClick={async () => {
                              try {
                                const res = await api(user, "files?id=" + file.id);
                                setPreview({ name: file.name, text: res.text });
                              } catch {
                                setError("Preview unavailable.");
                              }
                            }}
                          >
                            <Eye size={14} />
                          </button>
                          <button
                            type="button"
                            className="iconbtn"
                            title="Download"
                            aria-label={`Download ${file.name}`}
                            onClick={async () => {
                              try {
                                const response = await fetch(
                                  "/api/files?download=1&id=" + file.id,
                                  {
                                    headers: { "x-forge-user": user },
                                    cache: "no-store",
                                  },
                                );
                                if (!response.ok) throw Error();
                                const href = URL.createObjectURL(await response.blob());
                                const link = document.createElement("a");
                                link.href = href;
                                link.download = file.name;
                                link.click();
                                setTimeout(() => URL.revokeObjectURL(href), 1000);
                              } catch {
                                setError("Download failed. Please try again.");
                              }
                            }}
                          >
                            <Download size={14} />
                          </button>
                          <button
                            type="button"
                            className="iconbtn"
                            title="Delete"
                            aria-label={`Delete ${file.name}`}
                            onClick={() => setPendingAction({ type: "delete_file", file })}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div style={{ marginTop: 10 }}>
                <Pages {...{ page, setPage, count: files.length }} />
              </div>

              {preview && (
                <div style={{ marginTop: 14 }}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <strong style={{ fontSize: 12.5 }}>
                      Preview: {preview.name}
                    </strong>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => setPreview(null)}
                    >
                      Close
                    </button>
                  </div>
                  <pre className="code-block" dir="ltr" style={{ marginTop: 6, border: "1px solid var(--color-rule)", borderRadius: "var(--r-md)" }}>
                    {preview.text}
                  </pre>
                </div>
              )}
            </div>

            <div className="card task-panel">
              <h3>Data &amp; Privacy</h3>
              <div className="settings-row">
                <div className="settings-row-info">
                  <strong>Cloud synchronization</strong>
                  <span>
                    {syncState === "offline"
                      ? "Offline — changes saved locally until reconnected."
                      : syncState === "error"
                        ? syncError || "Cloud sync paused. Retrying when connected."
                        : "Backed by Supabase with real-time invalidation signals."}
                  </span>
                </div>
                {syncBadge}
              </div>
              <div className="settings-row">
                <div className="settings-row-info">
                  <strong>AI provider &amp; privacy</strong>
                  <span>
                    Prompts and selected document excerpts are processed by Qwen on
                    Cloudflare Workers AI. Review generated responses before use.
                  </span>
                </div>
                <span className="pill">Notice</span>
              </div>
              <div className="settings-row">
                <div className="settings-row-info">
                  <strong>Export workspace data</strong>
                  <span>Download conversations, projects, and file text as JSON.</span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={exporting}
                  onClick={() => void exportData()}
                >
                  <Download size={14} /> {exporting ? "Exporting…" : "Export JSON"}
                </Button>
              </div>
              {!imported && (
                <div className="settings-row">
                  <div className="settings-row-info">
                    <strong>Import legacy browser workspace</strong>
                    <span>Copy older localStorage records to this account.</span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPendingAction({ type: "import_legacy" })}
                  >
                    Import
                  </Button>
                </div>
              )}
              <div className="settings-row">
                <div className="settings-row-info">
                  <strong>Manage saved chats &amp; caches</strong>
                  <span>Delete individual threads, clear reports, or reset preferences.</span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setCategory("data-controls")}
                >
                  Open Data Controls
                </Button>
              </div>
            </div>
            <History user={user} />
          </>
        )}

        {category === "about" && <AboutSection />}
      </div>

      <ConfirmDialog
        open={Boolean(pendingAction)}
        title={
          pendingAction?.type === "delete_file"
            ? `Delete "${pendingAction.file.name}"?`
            : "Import legacy browser workspace?"
        }
        description={
          pendingAction?.type === "delete_file"
            ? "This file will be permanently deleted from your account."
            : "Only import browser data that belongs to you. Existing cloud records take priority."
        }
        confirmLabel={pendingAction?.type === "delete_file" ? "Delete file" : "Import"}
        destructive={pendingAction?.type === "delete_file"}
        busy={actionBusy}
        onCancel={() => setPendingAction(null)}
        onConfirm={executePendingAction}
      />
    </div>
  );
}

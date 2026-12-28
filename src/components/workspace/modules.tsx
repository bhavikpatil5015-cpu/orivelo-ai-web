import { useState } from "react";
import { Account, Settings } from "./account";
import { AutomationsDashboard } from "./automations/automations-dashboard";
import type { OriveloState, Update, View } from "@/lib/workspace";

export function Modules({
  view,
  state,
  update,
  clear,
  onDeleteConversation,
  user,
  isAdmin,
  importLegacy,
  imported,
  email = "",
  avatarUrl = null,
  syncState = "synced",
  syncError = "",
  onRetrySync,
}: {
  view: View;
  state: OriveloState;
  update: Update;
  clear: () => void | Promise<void>;
  onDeleteConversation?: (id: string) => void | Promise<void>;
  user: string;
  isAdmin: boolean;
  importLegacy: () => Promise<void>;
  imported: boolean;
  email?: string;
  avatarUrl?: string | null;
  syncState?: "loading" | "saving" | "synced" | "error" | "offline";
  syncError?: string;
  onRetrySync?: () => void;
}) {
  const [avatarFailed, setAvatarFailed] = useState(false);

  if (view === "automations") {
    return <AutomationsDashboard userId={user} />;
  }

  if (view === "settings") {
    return (
      <div className="module-page">
        <div className="module-header">
          <h1>Settings</h1>
          <p className="module-intro">
            Configure preferences, model status, private files, and privacy controls.
          </p>
        </div>
        <Settings
          {...{
            user,
            state,
            update,
            imported,
            importLegacy,
            clear,
            onDeleteConversation,
            isAdmin,
            email,
            syncState,
            syncError,
            onRetrySync,
          }}
        />
      </div>
    );
  }

  return (
    <div className="module-page">
      <div className="module-header">
        <h1>Profile</h1>
      </div>
      <div className="card task-panel" style={{ maxWidth: 560 }}>
        <div className="profile-identity">
          {avatarUrl && !avatarFailed ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatarUrl}
              alt={state.name || "Profile avatar"}
              className="profile-avatar"
              referrerPolicy="no-referrer"
              onError={() => setAvatarFailed(true)}
            />
          ) : (
            <span className="mark mark-accent profile-avatar-fallback">O</span>
          )}
          <div>
            <strong style={{ fontSize: 15 }}>{state.name}</strong>
            {email && (
              <p className="muted" style={{ margin: "2px 0 0", fontSize: 13 }}>
                {email}
              </p>
            )}
          </div>
        </div>
        <label style={{ display: "grid", gap: 6, fontSize: 13 }}>
          <strong>Display name</strong>
          <input
            className="field"
            aria-label="Display name"
            maxLength={100}
            value={state.name}
            onChange={(e) => {
              const name = e.target.value;
              update((s) => (s.name === state.name ? { ...s, name } : s));
            }}
          />
        </label>
        <Account user={user} admin={isAdmin} />
      </div>
    </div>
  );
}

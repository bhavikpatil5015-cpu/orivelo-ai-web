import { Account, Settings } from "./account";
import { ProfileSection } from "./settings/profile-section";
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
            avatarUrl,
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
        <p className="module-intro">
          Manage your display identity, session, and account settings.
        </p>
      </div>
      <div className="card task-panel" style={{ maxWidth: 560 }}>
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
    </div>
  );
}

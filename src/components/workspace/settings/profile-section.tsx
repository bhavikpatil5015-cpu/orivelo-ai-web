"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";

export function ProfileSection({
  displayName,
  email,
  avatarUrl = null,
  onSaveName,
}: {
  displayName: string;
  email: string;
  avatarUrl?: string | null;
  onSaveName: (name: string) => void;
}) {
  const [prevDisplayName, setPrevDisplayName] = useState(displayName);
  const [draftName, setDraftName] = useState(displayName);
  if (displayName !== prevDisplayName) {
    setPrevDisplayName(displayName);
    setDraftName(displayName);
  }
  const [saved, setSaved] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);

  const initial = (displayName || email || "O").trim()[0]?.toUpperCase() ?? "O";
  const trimmed = draftName.trim();
  const dirty = trimmed !== displayName.trim() && trimmed.length > 0;

  function handleSave() {
    if (!trimmed || !dirty) return;
    onSaveName(trimmed);
    setSaved(true);
    setTimeout(() => setSaved(false), 2200);
  }

  return (
    <div className="settings-section">
      <h3>Profile</h3>
      <p className="muted">Account identity and display preferences.</p>

      <div className="settings-row">
        <div className="profile-row-identity">
          {avatarUrl && !avatarFailed ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatarUrl}
              alt={displayName || "Profile avatar"}
              className="profile-avatar-sm"
              referrerPolicy="no-referrer"
              onError={() => setAvatarFailed(true)}
            />
          ) : (
            <span aria-hidden="true" className="profile-avatar-sm-fallback">
              {initial}
            </span>
          )}
          <div className="settings-row-info">
            <strong dir="auto">{displayName || "Member"}</strong>
            <span>{email || "Authenticated via Supabase"}</span>
          </div>
        </div>
        <span className="pill pill-success">Verified</span>
      </div>

      <form
        className="settings-row settings-form-row"
        onSubmit={(e) => {
          e.preventDefault();
          handleSave();
        }}
      >
        <label className="settings-field-label">
          <span>Display name</span>
          <input
            className="field"
            dir="auto"
            aria-label="Display name"
            maxLength={100}
            value={draftName}
            onChange={(e) => {
              setSaved(false);
              setDraftName(e.target.value);
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
              ) {
                e.preventDefault();
              }
            }}
          />
        </label>
        <Button type="submit" variant="outline" size="sm" disabled={!dirty}>
          {saved ? (
            <>
              <Check size={13} /> Saved
            </>
          ) : (
            "Save changes"
          )}
        </Button>
      </form>
    </div>
  );
}

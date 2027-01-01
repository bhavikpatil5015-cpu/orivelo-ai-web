"use client";

import { useEffect, useState } from "react";
import { KeyRound, ShieldCheck } from "lucide-react";
import type { AdminSessionInfo } from "@/lib/admin";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import { OriveloLogo } from "@/components/orivelo-logo";

interface MfaFactor {
  id: string;
  friendlyName: string;
  status: string;
  createdAt: string;
}

export function AdminMfaGate({
  session,
  onVerified,
}: {
  session: AdminSessionInfo;
  onVerified: () => void;
}) {
  const [factors, setFactors] = useState<MfaFactor[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [enrolling, setEnrolling] = useState<{
    factorId: string;
    qrCode: string;
    secret: string;
  } | null>(null);
  const [selectedFactorId, setSelectedFactorId] = useState("");
  const [code, setCode] = useState("");

  useEffect(() => {
    let live = true;
    api(session.userId, "admin/mfa", "GET", undefined, {}, { redirectOnAuthError: false })
      .then((res: { factors?: MfaFactor[] }) => {
        if (!live) return;
        const verified = (res.factors ?? []).filter((f) => f.status === "verified");
        setFactors(verified);
        if (verified[0]) setSelectedFactorId(verified[0].id);
        setLoading(false);
      })
      .catch((err: Error) => {
        if (!live) return;
        setError(err.message || "Unable to load MFA status.");
        setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [session.userId]);

  async function startEnroll() {
    setBusy(true);
    setError("");
    setEnrolling(null);
    setSelectedFactorId("");
    setCode("");
    try {
      const res = (await api(
        session.userId,
        "admin/mfa",
        "POST",
        { action: "enroll", friendlyName: "Orivelo Admin" },
        {},
        { redirectOnAuthError: false },
      )) as { factorId: string; qrCode: string; secret: string };
      setEnrolling(res);
      setSelectedFactorId(res.factorId);
    } catch (err) {
      setError((err as Error).message || "Enrollment failed.");
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    const targetFactorId = enrolling?.factorId || selectedFactorId;
    if (!targetFactorId || !/^\d{6}$/.test(code)) {
      setError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api(
        session.userId,
        "admin/mfa",
        "POST",
        { action: "verify", factorId: targetFactorId, code },
        {},
        { redirectOnAuthError: false },
      );
      onVerified();
    } catch (err) {
      setError((err as Error).message || "Verification failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="adm-mfa-wrap">
      <div className="adm-mfa-card">
        <div className="adm-mfa-brand">
          <OriveloLogo size={24} />
          <span>Orivelo Admin Console</span>
        </div>
        <div className="adm-mfa-head">
          <ShieldCheck size={20} />
          <div>
            <h1>
              {session.mfa.needsEnrollment
                ? "Multi-Factor Setup Required"
                : "Verify Your Identity"}
            </h1>
            <p className="adm-muted">
              {session.mfa.needsEnrollment
                ? "Privileged accounts require a verified TOTP authenticator app before accessing production controls."
                : "Enter the 6-digit verification code from your authenticator app to elevate this session to AAL2."}
            </p>
          </div>
        </div>

        {loading && <p className="adm-muted">Checking enrolled authenticators…</p>}

        {!loading && session.mfa.needsEnrollment && !enrolling && (
          <div style={{ display: "grid", gap: 12 }}>
            <p style={{ fontSize: 13.5, margin: 0 }}>
              Signed in as <strong>{session.email}</strong> ({session.role}).
            </p>
            <Button type="button" variant="accent" disabled={busy} onClick={() => void startEnroll()}>
              <KeyRound size={15} /> {busy ? "Preparing…" : "Set up Authenticator (TOTP)"}
            </Button>
          </div>
        )}

        {enrolling && (
          <div className="adm-mfa-qr-box">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={enrolling.qrCode} alt="Scan QR code with your authenticator app" />
            <div className="adm-mfa-secret">
              <span>Manual key</span>
              <code>{enrolling.secret}</code>
            </div>
            <Button type="button" variant="accent" disabled={busy} onClick={() => void startEnroll()}>
              Generate new authenticator key
            </Button>
          </div>
        )}

        {!loading && (enrolling || factors.length > 0) && (
          <form onSubmit={submitCode} style={{ display: "grid", gap: 12, marginTop: 14 }}>
            <label style={{ display: "grid", gap: 6, fontSize: 13 }}>
              <span>6-digit authenticator code</span>
              <input
                className="field"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="000000"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                required
              />
            </label>
            <Button type="submit" variant="accent" disabled={busy || code.length !== 6}>
              {busy ? "Verifying…" : "Verify & Enter Console"}
            </Button>
          </form>
        )}

        {error && (
          <p role="alert" className="adm-mfa-error">
            {error}
          </p>
        )}
      </div>
    </main>
  );
}

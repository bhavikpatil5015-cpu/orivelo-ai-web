"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Activity,
  ArrowLeft,
  Cpu,
  FileSearch,
  LayoutDashboard,
  Lock,
  LogOut,
  Menu,
  Moon,
  Plug,
  Rocket,
  ScrollText,
  Settings,
  ShieldAlert,
  Sun,
  Users,
  Wallet,
  X,
} from "lucide-react";
import {
  ADMIN_ROLE_LABELS,
  type AdminPermission,
  type AdminSectionId,
  type AdminSessionInfo,
} from "@/lib/admin";
import { BUILD_META } from "@/lib/build-meta.generated";
import { api } from "@/lib/cloud";
import { OriveloLogo } from "@/components/orivelo-logo";
import { AdminMfaGate } from "./admin-mfa-gate";
import { OverviewView } from "./views/overview-view";
import { UsersView } from "./views/users-view";
import { ProvidersView } from "./views/providers-view";
import { BillingView } from "./views/billing-view";
import { IncidentsView } from "./views/incidents-view";
import { IntegrationsView } from "./views/integrations-view";
import { SecurityView } from "./views/security-view";
import { DeploymentsView } from "./views/deployments-view";
import { AuditView } from "./views/audit-view";
import { SettingsView } from "./views/settings-view";

const NAV_ITEMS: Array<{
  id: AdminSectionId;
  label: string;
  icon: typeof LayoutDashboard;
  permission: AdminPermission;
}> = [
  { id: "overview", label: "Overview", icon: LayoutDashboard, permission: "overview:read" },
  { id: "users", label: "Users", icon: Users, permission: "users:read" },
  { id: "providers", label: "AI Models & Providers", icon: Cpu, permission: "providers:read" },
  { id: "billing", label: "Usage & Billing", icon: Wallet, permission: "billing:read" },
  { id: "incidents", label: "Errors & Diagnostics", icon: FileSearch, permission: "incidents:read" },
  { id: "integrations", label: "MCP & Plugins", icon: Plug, permission: "integrations:read" },
  { id: "security", label: "Security", icon: ShieldAlert, permission: "security:read" },
  { id: "deployments", label: "Deployments", icon: Rocket, permission: "deployments:read" },
  { id: "audit", label: "Audit Logs", icon: ScrollText, permission: "audit:read" },
  { id: "settings", label: "Admin Settings", icon: Settings, permission: "settings:read" },
];

export function AdminConsole({ initialSession }: { initialSession: AdminSessionInfo }) {
  const [session, setSession] = useState<AdminSessionInfo>(initialSession);
  const [section, setSection] = useState<AdminSectionId>("overview");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    if (typeof window === "undefined") return "dark";
    try {
      const saved = localStorage.getItem("orivelo:admin:theme");
      if (saved === "light" || saved === "dark") return saved;
      return document.documentElement.classList.contains("dark") ? "dark" : "light";
    } catch {
      return "dark";
    }
  });

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      document.documentElement.classList.toggle("dark", next === "dark");
      try {
        localStorage.setItem("orivelo:admin:theme", next);
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const refreshSession = useCallback(async () => {
    const fresh = (await api(
      session.userId,
      "admin/session",
      "GET",
      undefined,
      {},
      { redirectOnAuthError: false },
    )) as AdminSessionInfo;
    setSession(fresh);
  }, [session.userId]);

  const can = useCallback(
    (perm: AdminPermission) => session.permissions.includes(perm),
    [session.permissions],
  );

  async function handleSignOut() {
    try {
      await api(session.userId, "auth", "POST", { action: "logout" });
    } catch {
      /* Redirect regardless */
    }
    window.location.replace("/auth");
  }

  if (session.mfa.needsEnrollment || session.mfa.needsVerification) {
    return (
      <AdminMfaGate
        session={session}
        onVerified={() => {
          void refreshSession();
        }}
      />
    );
  }

  const visibleNav = NAV_ITEMS.filter((item) => can(item.permission));

  return (
    <div className="adm-shell">
      <aside className={`adm-sidebar ${drawerOpen ? "is-open" : ""}`} aria-label="Admin navigation">
        <div className="adm-brand">
          <div className="adm-brand-lockup">
            <OriveloLogo size={22} />
            <div>
              <strong>Orivelo Console</strong>
              <span>Private Admin</span>
            </div>
          </div>
          <button
            type="button"
            className="iconbtn adm-mobile-only"
            aria-label="Close navigation"
            onClick={() => setDrawerOpen(false)}
          >
            <X size={16} />
          </button>
        </div>

        <nav className="adm-nav">
          {visibleNav.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className={`adm-nav-item ${section === id ? "is-active" : ""}`}
              aria-current={section === id ? "page" : undefined}
              onClick={() => {
                setSection(id);
                setDrawerOpen(false);
              }}
            >
              <Icon size={15} />
              <span>{label}</span>
            </button>
          ))}
        </nav>

        <div className="adm-sidebar-foot">
          <div className="adm-actor">
            <div className="adm-actor-role">
              <Lock size={12} />
              <span>{ADMIN_ROLE_LABELS[session.role]}</span>
            </div>
            <div className="adm-actor-email" title={session.email}>
              {session.email || session.userId.slice(0, 8)}
            </div>
          </div>
          <div className="adm-sidebar-links">
            <Link href="/workspace" className="adm-foot-link">
              <ArrowLeft size={13} /> Workspace
            </Link>
            <button type="button" className="adm-foot-link" onClick={() => void handleSignOut()}>
              <LogOut size={13} /> Sign out
            </button>
          </div>
        </div>
      </aside>

      {drawerOpen && (
        <div
          className="adm-drawer-backdrop"
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
        />
      )}

      <div className="adm-main">
        <header className="adm-topbar">
          <div className="adm-topbar-left">
            <button
              type="button"
              className="iconbtn adm-mobile-only"
              aria-label="Open navigation"
              onClick={() => setDrawerOpen(true)}
            >
              <Menu size={17} />
            </button>
            <span className="adm-topbar-title">
              {NAV_ITEMS.find((n) => n.id === section)?.label ?? "Overview"}
            </span>
          </div>
          <div className="adm-topbar-right">
            <span className="adm-pill-mono" title="Current running build">
              <Activity size={12} /> v{BUILD_META.version} · {BUILD_META.shortCommit}
            </span>
            <span className="adm-pill-role">{ADMIN_ROLE_LABELS[session.role]}</span>
            <button
              type="button"
              className="iconbtn"
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
              onClick={toggleTheme}
            >
              {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </div>
        </header>

        <main className="adm-content">
          {section === "overview" && (
            <OverviewView userId={session.userId} onNavigate={setSection} />
          )}
          {section === "users" && (
            <UsersView userId={session.userId} can={can} />
          )}
          {section === "providers" && (
            <ProvidersView userId={session.userId} can={can} />
          )}
          {section === "billing" && (
            <BillingView userId={session.userId} can={can} />
          )}
          {section === "incidents" && (
            <IncidentsView userId={session.userId} can={can} />
          )}
          {section === "integrations" && (
            <IntegrationsView userId={session.userId} can={can} />
          )}
          {section === "security" && (
            <SecurityView userId={session.userId} can={can} />
          )}
          {section === "deployments" && (
            <DeploymentsView userId={session.userId} can={can} />
          )}
          {section === "audit" && <AuditView userId={session.userId} />}
          {section === "settings" && (
            <SettingsView userId={session.userId} session={session} can={can} />
          )}
        </main>
      </div>
    </div>
  );
}

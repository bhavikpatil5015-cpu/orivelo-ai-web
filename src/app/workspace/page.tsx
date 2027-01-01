import { connection } from "next/server";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { identity } from "@/server/auth";
import { isAnyAdmin } from "@/server/admin/rbac";
import { Problem } from "@/server/security";
import { Workspace } from "@/components/workspace/layout";
async function Protected() {
  await connection();
  let session: Awaited<ReturnType<typeof identity>>;
  try {
    session = await identity();
  } catch (err) {
    if (err instanceof Problem && err.status === 401) {
      redirect("/auth");
    }
    return (
      <main className="auth-wrap">
        <div className="auth-box">
          <div className="auth-sheet">
            <h2>Unable to verify session</h2>
            <p className="muted" style={{ fontSize: 14, margin: "8px 0 16px" }}>
              Your connection or authentication service was temporarily
              unreachable. You have not been signed out.
            </p>
            <a className="btn btn-accent" href="/workspace">
              Retry
            </a>
          </div>
        </div>
      </main>
    );
  }
  const hasAdminAccess = await isAnyAdmin(session.id).catch(() => false);
  return (
    <Workspace
      key={session.id}
      userId={session.id}
      isAdmin={hasAdminAccess}
      email={session.profile.email}
      avatarUrl={session.profile.avatarUrl}
    />
  );
}
export default function Page() {
  return (
    <Suspense fallback={<p className="auth-note">Checking session…</p>}>
      <Protected />
    </Suspense>
  );
}

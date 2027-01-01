import type { Metadata } from "next";
import { connection } from "next/server";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { getServerAdminSession } from "@/server/admin/rbac";
import { AdminConsole } from "@/components/admin/admin-console";

export const metadata: Metadata = {
  title: "Admin Console",
  robots: { index: false, follow: false, nocache: true },
};

async function AuthorizedAdmin() {
  await connection();
  const session = await getServerAdminSession();
  if (!session) notFound();
  return <AdminConsole initialSession={session} />;
}

export default function AdminPage() {
  return (
    <Suspense
      fallback={
        <div className="adm-boot" role="status">
          Verifying administrator session…
        </div>
      }
    >
      <AuthorizedAdmin />
    </Suspense>
  );
}

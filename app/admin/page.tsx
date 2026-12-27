import type { Metadata } from "next";
import { auth0 } from "@/lib/auth0";
import { redirect } from "next/navigation";
import AdminDashboardClient from "@/components/AdminDashboardClient/page";
import Link from "next/link";
import { getAccountAccessStatus, isSessionRevokedByLogout } from "@/lib/authHelper";
import { resolveAdminRole } from "@/lib/security/adminRbac";
import { AlertTriangle } from "lucide-react";
import { AdminDialogProvider } from "@/components/ui/AdminDialog";
import loginStyles from "./adminLogin.module.css";

export const metadata: Metadata = {
  title: "Admin Console | Paayh",
  robots: { index: false, follow: false },
};

function renderAccessDeniedCard(title: string, message: React.ReactNode) {
  return (
    <div className={loginStyles.gatePage}>
      <div className={loginStyles.gateCard}>
        <div className={loginStyles.gateIconWrap}>
          <AlertTriangle size={48} />
        </div>
        <h1 className={loginStyles.gateTitle}>{title}</h1>
        <p className={loginStyles.gateMessage}>
          {message}
        </p>
        <div className={loginStyles.gateActions}>
          <Link href="/" className={loginStyles.gateSecondaryLink}>
            Go to Feed
          </Link>
          <Link href="/user/logout?scope=device&reason=signout" className={loginStyles.gateDangerLink}>
            Log Out
          </Link>
        </div>
      </div>
    </div>
  );
}

export default async function AdminDashboardPage() {
  const session = await auth0.getSession();

  if (!session || !session.user) {
    redirect("/");
  }

  const email = session.user.email?.toLowerCase();

  if (!email) {
    return renderAccessDeniedCard(
      "Access Denied",
      "No email address associated with your session."
    );
  }

  if (session.user.email_verified !== true) {
    return renderAccessDeniedCard(
      "Email Verification Required",
      <>
        Your email address (<strong>{email}</strong>) is not verified. Please verify your email before accessing the administration panel.
      </>
    );
  }

  const access = await resolveAdminRole(email);
  if (!access.isActive) {
    return renderAccessDeniedCard(
      "Admin Access Required",
      <>
        Your account (<strong>{email}</strong>) is not authorized to access this administration panel. Please log in with an approved administrator account.
      </>
    );
  }
  const adminEmails = [email];

  const loginAtRaw = (session.user as Record<string, unknown>)?.loginAt;
  const loginAtMs = typeof loginAtRaw === "number" && Number.isFinite(loginAtRaw) ? loginAtRaw : undefined;
  if (await isSessionRevokedByLogout(email, loginAtMs)) {
    redirect("/auth/clear-revoked");
  }

  const accessStatus = await getAccountAccessStatus(email);
  if (accessStatus.blocked || accessStatus.state === "deactivated") {
    return renderAccessDeniedCard(
      "Access Denied",
      accessStatus.message || "Your administrator account is currently restricted or deactivated."
    );
  }

  // Strip Auth0 tokenSet/refreshToken/internal metadata (and never leak allowedIps or secrets)
  const clientSafeSession = {
    user: {
      email,
      name: typeof session.user.name === "string" ? session.user.name : undefined,
      picture: typeof session.user.picture === "string" ? session.user.picture : undefined,
      sub: typeof session.user.sub === "string" ? session.user.sub : undefined,
      email_verified: true,
      adminRole: access.role,
    },
  };

  // Pass sanitized session and admin emails list to the client view
  return (
    <AdminDialogProvider>
      <AdminDashboardClient
        session={clientSafeSession as any}
        adminEmails={adminEmails}
        adminRole={access.role}
      />
    </AdminDialogProvider>
  );
}

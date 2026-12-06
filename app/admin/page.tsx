import { auth0 } from "@/lib/auth0";
import { redirect } from "next/navigation";
import AdminDashboardClient from "@/components/AdminDashboardClient/page";
import Link from "next/link";
import { isAdminEmail, getAccountAccessStatus } from "@/lib/authHelper";
import { AlertTriangle } from "lucide-react";
import { AdminDialogProvider } from "@/components/ui/AdminDialog";
import loginStyles from "./adminLogin.module.css";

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
          <Link href="/user/logout" className={loginStyles.gateDangerLink}>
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

  if (session.user.email_verified === false) {
    return renderAccessDeniedCard(
      "Email Verification Required",
      <>
        Your email address (<strong>{email}</strong>) is not verified. Please verify your email before accessing the administration panel.
      </>
    );
  }

  const isAdmin = isAdminEmail(email);
  const adminEmails = isAdmin ? [email] : [];

  if (!isAdmin) {
    return renderAccessDeniedCard(
      "Admin Access Required",
      <>
        Your account (<strong>{email}</strong>) is not authorized to access this administration panel. Please log in with an approved administrator account.
      </>
    );
  }

  const accessStatus = await getAccountAccessStatus(email);
  if (accessStatus.blocked || accessStatus.state === "deactivated") {
    return renderAccessDeniedCard(
      "Access Denied",
      accessStatus.message || "Your administrator account is currently restricted or deactivated."
    );
  }

  // Pass session and admin emails list to the client view
  return (
    <AdminDialogProvider>
      <AdminDashboardClient session={session as any} adminEmails={adminEmails} />
    </AdminDialogProvider>
  );
}

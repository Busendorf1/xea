import { auth0 } from "@/lib/auth0";
import { redirect } from "next/navigation";
import AdminDashboardClient from "@/components/AdminDashboardClient/page";
import Link from "next/link";
import { isAdminEmail, getAccountAccessStatus } from "@/lib/authHelper";
import { AlertTriangle } from "lucide-react";
import { AdminDialogProvider } from "@/components/ui/AdminDialog";

function renderAccessDeniedCard(title: string, message: React.ReactNode) {
  return (
    <div style={{
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      height: "100vh",
      backgroundColor: "#030712",
      color: "#f3f4f6",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
      padding: "2rem",
      textAlign: "center"
    }}>
      <div style={{
        padding: "2.5rem",
        borderRadius: "16px",
        backgroundColor: "#0f172a",
        border: "1px solid #1e293b",
        boxShadow: "0 10px 15px -3px rgba(0, 0, 0, 0.5)",
        maxWidth: "480px"
      }}>
        <div style={{
          display: "flex",
          justifyContent: "center",
          marginBottom: "1rem",
          color: "#ef4444"
        }}>
          <AlertTriangle size={48} />
        </div>
        <h1 style={{
          fontSize: "1.75rem",
          fontWeight: "700",
          marginBottom: "0.75rem",
          color: "#f87171"
        }}>{title}</h1>
        <p style={{
          fontSize: "1rem",
          color: "#9ca3af",
          lineHeight: "1.5",
          marginBottom: "1.5rem"
        }}>
          {message}
        </p>
        <div style={{
          display: "flex",
          gap: "1rem",
          justifyContent: "center"
        }}>
          <Link href="/" style={{
            padding: "0.6rem 1.2rem",
            borderRadius: "8px",
            backgroundColor: "#1e293b",
            color: "#fff",
            fontWeight: "500",
            border: "1px solid #334155",
            transition: "all 0.2s"
          }}>
            Go to Feed
          </Link>
          <Link href="/user/logout" style={{
            padding: "0.6rem 1.2rem",
            borderRadius: "8px",
            backgroundColor: "#ef4444",
            color: "#fff",
            fontWeight: "500",
            transition: "all 0.2s"
          }}>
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

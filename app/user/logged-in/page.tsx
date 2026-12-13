import { redirect } from "next/navigation";

export default async function LegacyUserLoggedInPage({
  searchParams,
}: {
  searchParams?: Promise<{ view?: string; id?: string }>;
}) {
  const resolved = searchParams ? await searchParams : {};
  const query = new URLSearchParams();
  if (typeof resolved?.view === "string" && resolved.view.trim()) {
    query.set("view", resolved.view.trim());
    if (typeof resolved?.id === "string" && resolved.id.trim()) {
      query.set("id", resolved.id.trim());
    }
  }
  const qs = query.toString();
  redirect(qs ? `/logged-in?${qs}` : "/logged-in");
}

import { redirect } from "next/navigation";

export default async function LegacyUserLoggedInPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = searchParams ? await searchParams : {};
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(resolved || {})) {
    if (typeof value === "string") {
      if (value.trim()) query.set(key, value.trim());
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) {
          query.append(key, item.trim());
        }
      }
    }
  }
  const qs = query.toString();
  redirect(qs ? `/logged-in?${qs}` : "/logged-in");
}

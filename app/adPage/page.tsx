import { redirect } from "next/navigation";

function buildLoggedInRedirect(
  defaultView: string,
  resolved: Record<string, string | string[] | undefined>
): string {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(resolved)) {
    if (k === "view") continue;
    if (typeof v === "string" && v.trim()) {
      query.set(k, v);
    } else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim()) {
          query.append(k, item);
        }
      }
    }
  }
  query.set("view", defaultView);
  return `/logged-in?${query.toString()}`;
}

export default async function AdPageRoute({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = searchParams ? await searchParams : {};
  redirect(buildLoggedInRedirect("adPage", resolved));
}

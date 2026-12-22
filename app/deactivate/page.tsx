import { redirect } from "next/navigation";

export default async function DeactivateRoute({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = searchParams ? await searchParams : {};
  const qs = new URLSearchParams({ view: "deactivate" });
  for (const [k, v] of Object.entries(resolved)) {
    if (k === "view") continue;
    if (typeof v === "string") qs.set(k, v);
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string") qs.append(k, item);
      }
    }
  }
  redirect(`/logged-in?${qs.toString()}`);
}

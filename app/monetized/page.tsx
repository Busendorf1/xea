import { redirect } from "next/navigation";

export default async function MonetizedRoutePage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = searchParams ? await searchParams : {};
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(resolved)) {
    if (k === "view") continue;
    if (typeof v === "string" && v.trim()) query.set(k, v);
    else if (Array.isArray(v)) v.forEach((item) => { if (typeof item === "string" && item.trim()) query.append(k, item); });
  }
  query.set("view", "monetize");
  redirect(`/logged-in?${query.toString()}`);
}

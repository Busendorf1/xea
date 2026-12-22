import { redirect } from "next/navigation";

export default async function MonetizePage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = searchParams ? await searchParams : {};
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(resolved)) {
    if (k === "view") continue;
    if (typeof v === "string" && v.trim()) query.set(k, v.trim());
    else if (Array.isArray(v)) v.forEach((item) => { if (typeof item === "string" && item.trim()) query.append(k, item.trim()); });
  }
  query.set("view", "monetize");
  redirect(`/logged-in?${query.toString()}`);
}

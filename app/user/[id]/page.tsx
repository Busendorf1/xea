import { redirect } from "next/navigation";

export default async function UserPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = searchParams ? await searchParams : {};
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(resolved)) {
    if (typeof v === "string" && v.trim()) query.set(k, v.trim());
    else if (Array.isArray(v)) v.forEach((item) => { if (typeof item === "string" && item.trim()) query.append(k, item.trim()); });
  }
  const qs = query.toString();
  redirect(qs ? `/logged-in?${qs}` : "/logged-in");
}

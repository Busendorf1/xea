import { redirect } from "next/navigation";

async function redirectWithParams(
  defaultView: string,
  searchParams?: Promise<Record<string, string | string[] | undefined>>
) {
  const resolved = searchParams ? await searchParams : {};
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(resolved)) {
    if (k === "view") continue;
    if (typeof v === "string" && v.trim()) query.set(k, v);
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim()) query.append(k, item);
      }
    }
  }
  query.set("view", defaultView);
  redirect(`/logged-in?${query.toString()}`);
}

export default async function MonetizeRoutePage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  return redirectWithParams("monetize", searchParams);
}

import { redirect } from "next/navigation";

export default async function AdPage(props: {
  searchParams?: Promise<{ id?: string }>;
}) {
  const params = await props.searchParams;
  const query = new URLSearchParams({ view: "adPage" });
  if (typeof params?.id === "string" && params.id.trim()) {
    query.set("id", params.id.trim());
  }
  redirect(`/logged-in?${query.toString()}`);
}

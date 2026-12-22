import type { Metadata } from "next";
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Join Paayh",
  robots: { index: false, follow: false },
};

const REF_CODE_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export default async function JoinPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = searchParams ? await searchParams : {};
  const rawRef = Array.isArray(resolved.ref) ? resolved.ref[0] : resolved.ref;
  const trimmedRef = typeof rawRef === "string" ? rawRef.trim() : "";

  if (trimmedRef && REF_CODE_REGEX.test(trimmedRef)) {
    redirect(`/?ref=${encodeURIComponent(trimmedRef)}`);
  }

  redirect("/");
}

import type { Metadata } from "next";
import { redirect } from "next/navigation";

export const metadata: Metadata = {
  title: "Signing Out | Paayh",
  robots: { index: false, follow: false },
};

export default function LogoutRoute() {
  redirect("/user/logout?scope=device&reason=signout");
}

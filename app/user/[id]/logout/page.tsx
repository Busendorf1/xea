import { redirect } from "next/navigation";

export default function DynamicLogoutPage() {
  redirect("/user/logout?scope=device&reason=signout");
}

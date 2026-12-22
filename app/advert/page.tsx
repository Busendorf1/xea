import type { Metadata } from "next";
import styles from "../advert/page.module.css";
import HeaderJoin from "@/components/HeaderJoin/page";
import Footer from "@/components/Footer/page";
import FrontTextAds from "@/components/FrontTextAds/page";

export const metadata: Metadata = {
  title: "Advertise on Paayh | Guaranteed Human Watch Time",
  description:
    "Launch campaigns with 20 to 40 seconds of verified human watch time in front of Listeners who choose your category.",
  alternates: { canonical: "/advert" },
};

export default function AdvertPage() {
  return (
    <div className={styles.page}>
      <HeaderJoin />
      <main>
        <FrontTextAds />
      </main>
      <Footer />
    </div>
  );
}

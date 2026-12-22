import styles from "./page.module.css";
import Link from "next/link";

export default function FrontTextAds() {
  return (
    <section className={styles.header}>
      <div className={styles.inner}>
        <h1>
          Join the fastest lane to 100% ad deliverability! <br />
          You&apos;ve got to be creative.
        </h1>
        <p className={styles.sub}>
          Be sure your ads will be seen — performance depends on your offer,
          ad creative, targeting, timing, season, and other factors.
        </p>
        <Link href="/join" className={styles.cta}>
          Advertise Now
        </Link>
      </div>
    </section>
  );
}

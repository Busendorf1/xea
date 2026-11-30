import Link from 'next/link';
import styles from '../about/page.module.css';
import HeaderJoin from '@/components/HeaderJoin/page';
import Footer from '@/components/Footer/page';

export default function AboutPage() {
  return (
    <>
      <HeaderJoin />
      <div className={styles.container}>
        <h1 className={styles.title}>About</h1>

        <section className={styles.section}>
          <p className={styles.sectionText}>
            Traditional social feeds and search ad platforms charge you for half second scrolls where uninterested people swipe away and bots drain your budget. You leave wondering if your offer failed or if nobody ever heard it.
          </p>
          <p className={styles.sectionText}>
            <strong>People act when they take time to hear what you offer.</strong> You need guaranteed watch time, real human attention, and an audience that chose your category themselves.
          </p>
        </section>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>Who You Become as a Promoter</h2>
          <p className={styles.sectionText}>
            You stop guessing in the dark. We do not promise sales; we guarantee <strong>16 to 32 seconds of mandatory human watch time</strong>, visibility, and exposure at an affordable rate so you scale at your pace. Your offer and creative do the rest.
          </p>
          <p className={styles.sectionText}>
            When you know real humans heard you out, you immediately see whether to refine your offer or your creative. Every campaign dashboard also tracks a live <strong>Fraud Intercepted</strong> record showing every bot burst and fraud farm attempt blocked before touching your spend.
          </p>
        </section>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>Who You Become as a Listener</h2>
          <p className={styles.sectionText}>
            Your attention has value. Instead of random interruptions, you choose the exact topics you want to explore, so fashion fans see fashion and fitness fans see gym offers. Ads become useful discovery, never a burden.
          </p>
          <p className={styles.sectionText}>
            When you give verified focus, you earn <strong>51%</strong> of the campaign impression rate after the first 16 second countdown, scaling up to <strong>85%</strong> across the second 16 second countdown (with only a <strong>15%</strong> minimum platform fee). Your everyday attention turns into real wallet rewards and spending power you can withdraw or spend freely.
          </p>
        </section>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>Built for Privacy and Real Humans</h2>
          <p className={styles.sectionText}>
            You control your interests, location settings, and participation. We never sell your personal data or track you across external apps. Read our{' '}
            <Link href="/terms" className={styles.link}>Terms of Service</Link>,{' '}
            <Link href="/privacy" className={styles.link}>Privacy Policy</Link>, and{' '}
            <Link href="/advertiser-guidelines" className={styles.link}>Advertising Guidelines</Link>.
          </p>
        </section>
      </div>
      <Footer />
    </>
  );
}

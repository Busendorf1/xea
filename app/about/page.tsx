import type { Metadata } from 'next';
import Link from 'next/link';
import styles from '../about/page.module.css';
import HeaderJoin from '@/components/HeaderJoin/page';
import Footer from '@/components/Footer/page';

export const metadata: Metadata = {
  title: 'About Paayh | Guaranteed Human Attention',
  description:
    'Learn how Paayh replaces half-second social ad skips with 20 to 40 seconds of guaranteed human watch time and live fraud interception records.',
  alternates: { canonical: '/about' },
};

export default function AboutPage() {
  return (
    <>
      <HeaderJoin />
      <main className={styles.container}>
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
            You stop guessing in the dark. You get <strong>20 to 40 seconds of guaranteed human watch time</strong> and genuine exposure at an affordable rate. All our engineering is focused on delivering measurable, predictable sales per attention reach alongside a live <strong>Fraud Intercepted</strong> record blocking bots before they touch your budget.
          </p>
        </section>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>Who You Become as a Listener</h2>
          <p className={styles.sectionText}>
            Your attention has value. Instead of random interruptions, you choose the exact topics you want to explore, so fashion fans see fashion and fitness fans see gym offers. Ads become useful discovery, never a burden.
          </p>
          <p className={styles.sectionText}>
            When you give verified focus, you earn <strong>49.2%</strong> of the campaign impression rate after the first 20 second countdown, scaling up to <strong>82%</strong> across the second 20 second countdown, with Paayh taking only an <strong>18%</strong> charge on the value we create. Your everyday attention turns into real wallet rewards and spending power you can withdraw or spend freely.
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
      </main>
      <Footer />
    </>
  );
}

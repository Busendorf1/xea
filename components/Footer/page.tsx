import Link from "next/link";
import styles from "./page.module.css";
import NewsletterForm from "./NewsletterForm";
import FooterFaq from "./FooterFaq";

const faqs = [
  {
    question: "Why Not Traditional Social or Search Ad Feeds?",
    answer:
      "Crowded social and search feeds charge for half second scrolls where people tune out and bots drain spend. Here, you get 20 to 40 seconds of verified watch time in front of Listeners who chose your category, plus a live Fraud Intercepted record.",
  },
  {
    question: "Why Mandatory Watch Time?",
    answer:
      "People act when they take time to hear your offer. You get guaranteed watch time, visibility, and exposure so you know whether to refine your offer or creative instead of guessing.",
  },
  {
    question: "Why Reward Listeners?",
    answer:
      "Your attention has value. Choose the topics you love so ads are never a burden, and earn 49.2% to 82% of the campaign impression rate as real spending power.",
  },
  {
    question: "How Long is Monetization?",
    answer:
      "Once you qualify as a Listener, monetization begins right away and stays active as long as you remain active and follow community guidelines.",
  },
  {
    question: "Who is Eligible?",
    answer:
      "Anyone aged 18 or older with a valid Google account or Apple ID can join. Listener monetization unlocks after basic engagement and Proof of Human checks.",
  },
  {
    question: "Where Services are Available?",
    answer:
      "Accessible globally, with Listener monetization payouts rolling out regionally starting in countries with supported payment rails.",
  },
];

export default function Footer() {
  return (
    <footer className={styles.footer}>
      <div className={styles.grid}>
        {/* OUR SERVICES */}
        <div className={styles.section}>
          <h4 className={styles.heading}>Our Services</h4>
          <ul className={styles.linkList}>
            <li>
              <Link href="/logged-in" className={styles.link}>
                Advert
              </Link>
            </li>
            <li>
              <Link href="/logged-in" className={styles.link}>
                Monetization
              </Link>
            </li>
            <li><Link href="/business-update" className={styles.link}>Business Update</Link></li>
          </ul>
        </div>

        {/* FAQ - EXPANDABLE */}
        <div className={styles.section}>
          <h4 className={styles.heading}>
            <Link href="/faq" className={styles.link}>Frequently Asked Questions</Link>
          </h4>
          <FooterFaq faqs={faqs} />
        </div>

        {/* POLICIES */}
        <div className={styles.section}>
          <h4 className={styles.heading}>Policies</h4>
          <ul className={styles.linkList}>
            <li><Link href="/terms" className={styles.link}>Terms of Service</Link></li>
            <li><Link href="/privacy" className={styles.link}>Privacy Policy</Link></li>
            <li><Link href="/cookies" className={styles.link}>Cookie Policy</Link></li>
            <li><Link href="/advertiser-guidelines" className={styles.link}>Advertising Guidelines</Link></li>
            <li><Link href="/terms#inactivity-guidelines" className={styles.link}>Inactivity Guidelines</Link></li>
            <li><Link href="/privacy#user-rights" className={styles.link}>User Rights (NDPA)</Link></li>
            <li><Link href="/terms" className={styles.link}>AML &amp; Anti-Fraud</Link></li>
          </ul>
        </div>

        {/* HELP CENTER */}
        <div className={styles.section}>
          <h4 className={styles.heading}><Link href="/help" className={styles.link}>Help Center</Link></h4>
          <ul className={styles.linkList}>
            <li><Link href="/help" className={styles.link}>Contact and Support</Link></li>
            <li><Link href="/help?category=Suspended+Account" className={styles.link}>Suspended Account</Link></li>
            <li><Link href="/careers" className={styles.link}>Careers</Link></li>
            <li><Link href="/help?category=Collaboration" className={styles.link}>Collaboration</Link></li>
            <li><Link href="/help?category=Ad+or+Highlight+Problem" className={styles.link}>Report Account or Ads</Link></li>
            <li><Link href="/help?category=Information+Request" className={styles.link}>Request for Information</Link></li>
          </ul>
        </div>

        {/* NEWSLETTER SIGNUP */}
        <div className={styles.section}>
          <h4 className={styles.heading}>Newsletter</h4>
          <p className={styles.newsletterText}>
            Subscribe to receive product updates, earning opportunities, and platform announcements.
          </p>
          <NewsletterForm />
        </div>
      </div>

      <div className={styles.madeForHumans}>
        Made on earth for humans
      </div>

      <div className={styles.copyRight}>
        &copy; {new Date().getFullYear()} Paayh by East Sixties Limited. All Rights Reserved.
      </div>
    </footer>
  );
}

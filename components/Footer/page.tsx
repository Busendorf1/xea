import FooterClient from "./FooterClient";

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
  return <FooterClient faqs={faqs} />;
}

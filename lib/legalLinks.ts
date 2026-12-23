// Strictly English legal and policy links shared across Web navigation menus.
export interface LegalPolicyLink {
  href: string;
  label: string;
}

export const LEGAL_POLICY_LINKS: ReadonlyArray<LegalPolicyLink> = [
  { href: "/terms", label: "Terms of Service" },
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/cookies", label: "Cookie Policy" },
  { href: "/advertiser-guidelines", label: "Advertiser Guidelines" },
  { href: "/faq", label: "FAQ" },
];

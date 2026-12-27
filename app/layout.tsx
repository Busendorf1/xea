import type { Metadata, Viewport } from "next";
import { Suspense } from "react";
import { headers } from "next/headers";
import { Geist } from "next/font/google";
import "./globals.css"; 
import { ThemeProvider } from "@/components/ThemeProvider";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import AppDeepLinkBanner from "@/components/AppDeepLinkBanner";
import PrivacyScreenShield from "@/components/ui/PrivacyScreenShield";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

const supabasePreconnectOrigin = (() => {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!raw) return "https://udgaognmnfsiwvvqvxdq.supabase.co";
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
})();

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://paayh.com"),
  title: "Paayh | Stop Paying for Skipped Ads. Get Guaranteed Watch Time",
  description:
    "Get guaranteed human watch time in front of Listeners who choose your category themselves, backed by live bot and fraud interception records. Monetize your attention.",
  icons: {
    icon: "/favicon.ico",
    shortcut: "/favicon.ico",
    apple: "/apple-icon.png",
  },
  openGraph: {
    title: "Paayh | Stop Paying for Skipped Ads. Get Guaranteed Watch Time",
    description:
      "Get guaranteed human watch time from Listeners who choose your category, with live bot and fraud interception records on your campaign dashboard.",
    url: "https://paayh.com",
    siteName: "Paayh",
    type: "website",
    images: [
      {
        url: "/image/og-image.png",
        width: 512,
        height: 512,
        alt: "Paayh",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Paayh | Stop Paying for Skipped Ads. Get Guaranteed Watch Time",
    description:
      "Get guaranteed human watch time from Listeners who choose your category, with live bot and fraud interception records on your campaign dashboard.",
    images: ["/image/og-image.png"],
  },
  keywords: ["Paayh", "mandatory watch time", "digital advertising", "rewarded attention", "attention exchange"],
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const nonce = (await headers()).get("x-nonce") || undefined;

  return (
    <html
      lang="en"
      className={geistSans.variable}
      suppressHydrationWarning
    >
      <head>
        {supabasePreconnectOrigin && (
          <link rel="preconnect" href={supabasePreconnectOrigin} crossOrigin="anonymous" />
        )}
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: `
              (function() {
                try {
                  var saved = localStorage.getItem('paayh_theme');
                  if (saved === 'white' || saved === 'dark') {
                    document.documentElement.setAttribute('data-theme', saved);
                    return;
                  }
                  var isDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
                  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'white');
                } catch (e) {}
              })()
            `,
          }}
        />
      </head>
      <body className={geistSans.variable}>
        <ThemeProvider>
          <I18nProvider>
            {children}
            <PrivacyScreenShield />
            <Suspense fallback={null}>
              <AppDeepLinkBanner />
            </Suspense>
          </I18nProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}


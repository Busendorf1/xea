import type { Metadata, Viewport } from "next";
import { Suspense } from "react";
import { Geist, Geist_Mono, Inter } from "next/font/google";
import "./globals.css"; 
import { ThemeProvider } from "@/components/ThemeProvider";
import AppDeepLinkBanner from "@/components/AppDeepLinkBanner";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
};

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://paayh.com"),
  alternates: {
    canonical: "/",
  },
  title: "Paayh | Stop Paying for Skipped Ads. Get Guaranteed Watch Time",
  description:
    "Get guaranteed human watch time in front of Listeners who choose your category yourself, backed by live bot and fraud interception records. Monetize your attention.",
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
    card: "summary",
    title: "Paayh | Stop Paying for Skipped Ads. Get Guaranteed Watch Time",
    description:
      "Get guaranteed human watch time from Listeners who choose your category, with live bot and fraud interception records on your campaign dashboard.",
    images: ["/image/og-image.png"],
  },
  keywords: ["Paayh", "mandatory watch time", "digital advertising", "rewarded attention", "attention exchange"],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://udgaognmnfsiwvvqvxdq.supabase.co" />
        <link rel="preconnect" href="https://hlhzlieeqcifcohqdmce.supabase.co" />
        <script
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
      <body className={`${geistSans.variable} ${geistMono.variable} ${inter.variable}`}>
        <ThemeProvider>
          {children}
          <Suspense fallback={null}>
            <AppDeepLinkBanner />
          </Suspense>
        </ThemeProvider>
      </body>
    </html>
  );
}


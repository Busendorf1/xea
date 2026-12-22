import { MetadataRoute } from "next";

export default function robots(): MetadataRoute.Robots {
  const allow = [
    "/",
    "/about",
    "/advert",
    "/advertiser-guidelines",
    "/business-update",
    "/careers",
    "/cookies",
    "/faq",
    "/help",
    "/privacy",
    "/terms",
  ];

  const disallow = [
    "/api/",
    "/admin/",
    "/user/",
    "/logged-in",
    "/market-value",
    "/join",
    "/login",
    "/logout",
    "/modal",
    "/ubiai",
    "/ad",
    "/share",
  ];

  return {
    rules: [
      {
        userAgent: "*",
        allow,
        disallow,
      },
      {
        userAgent: [
          "GPTBot",
          "ClaudeBot",
          "PerplexityBot",
          "CCBot",
          "Google-Extended",
        ],
        allow,
        disallow,
      },
    ],
    sitemap: "https://paayh.com/sitemap.xml",
  };
}

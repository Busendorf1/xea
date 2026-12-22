import { NextResponse } from "next/server";

export async function GET() {
  const baseUrl = "https://paayh.com";
  const lastmod = new Date().toISOString().split("T")[0];

  const staticRoutes: Array<{ path: string; changefreq: string; priority: string }> = [
    { path: "", changefreq: "daily", priority: "1.0" },
    { path: "/about", changefreq: "monthly", priority: "0.8" },
    { path: "/advert", changefreq: "monthly", priority: "0.8" },
    { path: "/faq", changefreq: "weekly", priority: "0.8" },
    { path: "/help", changefreq: "monthly", priority: "0.7" },
    { path: "/careers", changefreq: "monthly", priority: "0.6" },
    { path: "/business-update", changefreq: "weekly", priority: "0.7" },
    { path: "/terms", changefreq: "monthly", priority: "0.8" },
    { path: "/privacy", changefreq: "monthly", priority: "0.8" },
    { path: "/cookies", changefreq: "monthly", priority: "0.7" },
    { path: "/advertiser-guidelines", changefreq: "monthly", priority: "0.8" },
  ];

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<?xml-stylesheet type="text/xsl" href="/sitemap.xsl"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${staticRoutes
  .map(
    (route) => `  <url>
    <loc>${baseUrl}${route.path}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${route.changefreq}</changefreq>
    <priority>${route.priority}</priority>
  </url>`
  )
  .join("\n")}
</urlset>`;

  return new NextResponse(sitemap, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=3600, s-maxage=86400",
    },
  });
}

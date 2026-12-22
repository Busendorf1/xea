import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export function buildAppleAppSiteAssociation() {
  const configuredAppId = (process.env.APPLE_APP_ID || "").trim();
  const teamId = (process.env.APPLE_TEAM_ID || "").trim();
  const bundleId = (process.env.IOS_BUNDLE_ID || "com.paayh.app").trim();
  const appId = configuredAppId || (teamId ? `${teamId}.${bundleId}` : bundleId);

  return {
    applinks: {
      apps: [],
      details: [
        {
          appID: appId,
          appIDs: [appId],
          paths: [
            "NOT /api/*",
            "NOT /_next/*",
            "NOT /_vercel/*",
            "NOT /monitoring*",
            "NOT /auth/*",
            "NOT /admin*",
            "NOT /user/logout*",
            "NOT /user/*/logout*",
            "NOT /login*",
            "/ad/*",
            "/share/*",
            "/logged-in*",
            "/",
            "/*",
          ],
          components: [
            { "/": "/api/*", exclude: true },
            { "/": "/_next/*", exclude: true },
            { "/": "/_vercel/*", exclude: true },
            { "/": "/monitoring*", exclude: true },
            { "/": "/auth/*", exclude: true },
            { "/": "/admin*", exclude: true },
            { "/": "/user/logout*", exclude: true },
            { "/": "/user/*/logout*", exclude: true },
            { "/": "/login*", exclude: true },
            { "/": "/ad/*" },
            { "/": "/share/*" },
            { "/": "/logged-in*" },
            { "/": "/*" },
          ],
        },
      ],
    },
    webcredentials: {
      apps: [appId],
    },
  };
}

export async function GET() {
  return NextResponse.json(buildAppleAppSiteAssociation(), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=3600, s-maxage=86400",
    },
  });
}

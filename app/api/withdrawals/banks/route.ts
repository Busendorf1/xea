// app/api/withdrawals/banks/route.ts
import { NextRequest, NextResponse } from "next/server";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { checkRateLimit } from "@/lib/edgeRateLimit";

export async function GET(req: NextRequest) {
  try {
    const rl = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "withdrawals_banks",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const { banks, isFallback } = await PayoutProvider.listBanksWithSource();
    return NextResponse.json(banks, {
      headers: isFallback
        ? {
            // Use a short edge TTL on fallback so outages don't stampede Kora while recovering quickly
            "Cache-Control": "public, max-age=15, s-maxage=30, stale-while-revalidate=60",
            "CDN-Cache-Control": "public, s-maxage=30, stale-while-revalidate=60",
            "X-Bank-List-Source": "fallback",
          }
        : {
            // Shield Supabase/Payment Gateway egress via Vercel Edge CDN (banks rarely change)
            "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800",
            "CDN-Cache-Control": "public, s-maxage=86400, stale-while-revalidate=604800",
            "X-Bank-List-Source": "live",
          },
    });
  } catch (err: any) {
    console.error("Error in GET /api/withdrawals/banks:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

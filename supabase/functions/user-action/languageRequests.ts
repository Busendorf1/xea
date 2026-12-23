import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";

const COMING_SOON_CODES = new Set(["de", "zh-CN", "hi"]);

function detectClientTypeEdge(req: Request): "web" | "ios" | "android" {
  const p = (req.headers.get("x-client-platform") || "").toLowerCase().trim();
  if (p === "ios") return "ios";
  if (p === "android") return "android";
  return "web";
}

export async function handleGetLanguageRequestsEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const { data, error } = await supabase
    .from("language_requests")
    .select("language_code")
    .eq("user_email", cleanEmail)
    .limit(20);

  if (error) {
    const msg = String(error.message || "").toLowerCase();
    if (error.code === "42P01" || msg.includes("does not exist")) {
      return jsonResponse({ success: true, requestedCodes: [], migrationPending: true });
    }
    return errorResponse("Unable to load language requests.", 500);
  }

  const requestedCodes = Array.isArray(data)
    ? data.map((r: { language_code?: string }) => String(r.language_code || "")).filter(Boolean)
    : [];
  return jsonResponse({ success: true, requestedCodes });
}

export async function handleRequestLanguageEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const languageCode = String(body?.languageCode || "").trim();
  if (!COMING_SOON_CODES.has(languageCode)) {
    return errorResponse("Select a valid upcoming language to request.", 400);
  }

  const clientType = detectClientTypeEdge(req);
  const { data, error } = await supabase.rpc("submit_language_request_atomic", {
    p_email: cleanEmail,
    p_language_code: languageCode,
    p_client_type: clientType,
  });

  if (error) {
    const msg = String(error.message || "").toLowerCase();
    if (error.code === "42883" || error.code === "42P01" || msg.includes("does not exist")) {
      return jsonResponse(
        { success: false, migrationPending: true, error: "Language requests setup is pending migration." },
        503,
      );
    }
    return errorResponse("Could not save your language request.", 500);
  }

  if (data?.alreadyRequested === false) {
    upstashPipeline([
      ["DEL", "admin:traffic_lang:v1:7"],
      ["DEL", "admin:traffic_lang:v1:30"],
      ["DEL", "admin:traffic_lang:v1:90"],
    ]).catch(() => null);
  }

  return jsonResponse({
    success: true,
    languageCode,
    alreadyRequested: Boolean(data?.alreadyRequested),
  });
}

export async function handleWithdrawLanguageRequestEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const languageCode = String(body?.languageCode || "").trim();
  if (!COMING_SOON_CODES.has(languageCode)) {
    return errorResponse("Select a valid upcoming language to undo.", 400);
  }

  const { data, error } = await supabase.rpc("withdraw_language_request_atomic", {
    p_email: cleanEmail,
    p_language_code: languageCode,
  });

  if (error) {
    const msg = String(error.message || "").toLowerCase();
    if (error.code === "42883" || error.code === "42P01" || msg.includes("does not exist")) {
      return jsonResponse(
        { success: false, migrationPending: true, error: "Undo setup is pending migration." },
        503,
      );
    }
    return errorResponse("Could not undo your language request.", 500);
  }

  if (data?.removed === true) {
    upstashPipeline([
      ["DEL", "admin:traffic_lang:v1:7"],
      ["DEL", "admin:traffic_lang:v1:30"],
      ["DEL", "admin:traffic_lang:v1:90"],
    ]).catch(() => null);
  }

  return jsonResponse({
    success: true,
    languageCode,
    removed: Boolean(data?.removed),
  });
}

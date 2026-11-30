import { createClient } from "@supabase/supabase-js";

let verifier = null;

function client() {
  if (verifier) return verifier;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!key || !process.env.NEXT_PUBLIC_SUPABASE_URL) return null;
  verifier = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return verifier;
}

const TOKEN_PROBLEM = /jwt|token|expired|signature|malformed|invalid|claims|kid|algorithm/i;

export function tokenError(error) {
  const message = String(error?.message || error || "");
  const status = Number(error?.status) || 0;
  if ((status >= 400 && status < 500) || TOKEN_PROBLEM.test(message) || String(error?.name || "").includes("AuthInvalid")) {
    return { status: 401, message: "unauthorized" };
  }
  return { status: 503, message: message || "auth_unavailable" };
}

export async function userIdFromToken(token) {
  const c = client();
  if (!c) return { error: { status: 500, message: "Supabase is not configured" } };
  try {
    const { data, error } = await c.auth.getClaims(token);
    if (error) return { error: tokenError(error) };
    const sub = data?.claims?.sub;
    if (!sub || data?.claims?.role === "anon") return { error: { status: 401, message: "unauthorized" } };
    return { userId: sub };
  } catch (error) {
    return { error: tokenError(error) };
  }
}

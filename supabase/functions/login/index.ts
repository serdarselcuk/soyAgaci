// Login with email OR username + password.
//
// Supabase Auth only signs in by email, and we must never expose a user's
// email to the browser. This function resolves username -> email entirely
// server-side (service role), then performs the normal password sign-in
// and returns only the session tokens. Unknown username and wrong
// password return the SAME generic error, and the email is never returned.
//
// Deploy with JWT verification DISABLED (the caller is logged out):
//   Dashboard: Edge Functions -> Deploy a new function -> name it "login",
//              paste this file, then in the function's settings turn OFF
//              "Verify JWT" / "Enforce JWT verification".
//   CLI:       supabase functions deploy login --no-verify-jwt
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are
// provided automatically by the Edge Functions runtime. Never put the
// service-role key anywhere else (not in the repo, not in browser code).

import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const invalid = () => json({ error: "Invalid login credentials" }, 401);

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let identifier = "";
  let password = "";
  try {
    const body = await req.json();
    identifier = String(body?.identifier ?? "").trim();
    password = String(body?.password ?? "");
  } catch {
    return json({ error: "Invalid request" }, 400);
  }
  if (!identifier || identifier.length > 254 || !password ||
      password.length > 1024) {
    return invalid();
  }

  const url = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  let email = identifier;
  if (!identifier.includes("@")) {
    // Username: resolve to the account email server-side only.
    if (!/^[A-Za-z0-9_]{3,30}$/.test(identifier)) return invalid();
    const admin = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    // username is citext, so plain equality is case-insensitive.
    const { data: profile, error } = await admin
      .from("profiles")
      .select("id")
      .eq("username", identifier)
      .maybeSingle();
    if (error || !profile) return invalid();
    const { data: userData, error: userError } =
      await admin.auth.admin.getUserById(profile.id);
    if (userError || !userData?.user?.email) return invalid();
    email = userData.user.email;
  }

  const client = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.signInWithPassword({
    email,
    password,
  });
  if (error || !data.session) return invalid();

  return json({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token,
  });
});

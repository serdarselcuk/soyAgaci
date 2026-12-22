// Invite a person in your tree by email.
//
// The tree owner clicks a node, enters an email, and this function:
//   1. verifies the caller (JWT verification stays ON for this function),
//   2. calls the create_invitation RPC *as the caller* (their
//      Authorization header is forwarded, so RLS/owner checks apply),
//   3. builds the accept link and tries to email it:
//        a. RESEND_API_KEY set  -> send via Resend (TR/EN body),
//        b. otherwise           -> Supabase Auth admin inviteUserByEmail
//           (creates the account + sends Supabase's invite email, with
//           redirectTo = the accept link). If that email already has an
//           account this fails, and we return email_sent=false.
//   4. always returns accept_url to the inviter, so the UI can offer a
//      copy-link / mailto fallback. The raw token is never logged.
//
// Deploy with JWT verification ON (the caller is logged in):
//   Dashboard: Edge Functions -> Deploy a new function -> name it
//              "invite", paste this file. Leave "Verify JWT" ON.
//   CLI:       supabase functions deploy invite
// Optional secrets (Dashboard -> Edge Functions -> Secrets):
//   RESEND_API_KEY  - send invitation email through Resend instead of
//                     Supabase Auth invites (works for existing users too)
//   INVITE_FROM     - From header for Resend, e.g.
//                     "Soy Ağacı <davet@yourdomain.example>"
//                     (domain must be verified in Resend)
//   SITE_URL        - public site URL for accept links
//                     (default https://serdarselcuk.github.io/soyAgaci/)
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

const DEFAULT_SITE = "https://serdarselcuk.github.io/soyAgaci/";

// Accept links must point at our site, never at an arbitrary origin a
// caller supplies (that would turn invitations into phishing links).
function siteUrl(req: Request): string {
  const configured = Deno.env.get("SITE_URL");
  if (configured) return configured.endsWith("/") ? configured : configured + "/";
  const origin = req.headers.get("origin") || "";
  if (origin === "https://serdarselcuk.github.io" ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    // Keep the path for GitHub Pages project sites.
    return origin === "https://serdarselcuk.github.io"
      ? DEFAULT_SITE
      : origin + "/";
  }
  return DEFAULT_SITE;
}

const esc = (v: string) => v.replace(/[&<>"]/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

function emailText(lang: string, inviter: string, person: string,
                   url: string) {
  if (lang === "tr") {
    return {
      subject: `${inviter} sizi Soy Ağacı'na davet ediyor`,
      text: `Merhaba,\n\n${inviter}, aile ağacında sizi "${person}" olarak ` +
        `işaretledi ve ağacı sizinle paylaşmak istiyor.\n\n` +
        `Daveti kabul etmek için bu bağlantıyı açın ve bu e-posta ` +
        `adresiyle giriş yapın (hesabınız yoksa oluşturun):\n${url}\n\n` +
        `Bağlantı 30 gün geçerlidir. Bu daveti beklemiyorsanız yok sayın.`,
      html: `<p>Merhaba,</p><p><strong>${esc(inviter)}</strong>, aile ` +
        `ağacında sizi "<strong>${esc(person)}</strong>" olarak işaretledi ` +
        `ve ağacı sizinle paylaşmak istiyor.</p>` +
        `<p><a href="${esc(url)}">Daveti kabul et</a> — bu e-posta ` +
        `adresiyle giriş yapın (hesabınız yoksa oluşturun).</p>` +
        `<p>Bağlantı 30 gün geçerlidir. Bu daveti beklemiyorsanız yok sayın.</p>`,
    };
  }
  return {
    subject: `${inviter} invites you to Soy Ağacı`,
    text: `Hello,\n\n${inviter} marked you as "${person}" in their ` +
      `family tree and wants to share the tree with you.\n\n` +
      `Open this link and sign in with this email address (create an ` +
      `account if you don't have one) to accept:\n${url}\n\n` +
      `The link is valid for 30 days. If you weren't expecting this, ` +
      `just ignore it.`,
    html: `<p>Hello,</p><p><strong>${esc(inviter)}</strong> marked you ` +
      `as "<strong>${esc(person)}</strong>" in their family tree and ` +
      `wants to share the tree with you.</p>` +
      `<p><a href="${esc(url)}">Accept the invitation</a> — sign in ` +
      `with this email address (create an account if you don't have one).</p>` +
      `<p>The link is valid for 30 days. If you weren't expecting this, ` +
      `just ignore it.</p>`,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const authHeader = req.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return json({ error: "You must be signed in" }, 401);
  }

  let treeId = "", personId = "", email = "", language = "en";
  try {
    const body = await req.json();
    treeId = String(body?.tree_id ?? "");
    personId = String(body?.person_id ?? "");
    email = String(body?.email ?? "").trim().toLowerCase();
    language = body?.language === "tr" ? "tr" : "en";
  } catch {
    return json({ error: "Invalid request" }, 400);
  }
  if (!/^[0-9a-f-]{36}$/i.test(treeId) ||
      !/^[0-9a-f-]{36}$/i.test(personId) ||
      email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ error: "Enter a valid email address" }, 400);
  }

  const url = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  // Caller-scoped client: the RPC runs with the inviter's rights.
  const caller = createClient(url, anonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await caller.auth.getUser();
  if (userError || !userData?.user) {
    return json({ error: "You must be signed in" }, 401);
  }

  const { data: invite, error: rpcError } = await caller.rpc(
    "create_invitation",
    { p_tree_id: treeId, p_person_id: personId, p_email: email },
  );
  if (rpcError || !invite?.token) {
    return json(
      { error: rpcError?.message || "Could not create the invitation" },
      400,
    );
  }

  const acceptUrl = `${siteUrl(req)}?invite=${invite.token}`;
  const personName = String(invite.person_name || "");
  const inviterName =
    userData.user.user_metadata?.display_name ||
    userData.user.email || "Soy Ağacı";
  const mail = emailText(language, inviterName, personName, acceptUrl);

  let emailSent = false;
  let emailMethod: string | null = null;

  const resendKey = Deno.env.get("RESEND_API_KEY");
  if (resendKey) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: Deno.env.get("INVITE_FROM") ||
            "Soy Ağacı <onboarding@resend.dev>",
          to: [email],
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
        }),
      });
      emailSent = res.ok;
      if (emailSent) emailMethod = "resend";
    } catch {
      emailSent = false;
    }
  } else {
    // No email provider configured: let Supabase Auth invite them. This
    // creates the account and emails a set-password link that lands on
    // the accept URL. It fails if the email already has an account —
    // then the inviter shares accept_url themselves (copy link / mailto).
    try {
      const admin = createClient(url, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { error } = await admin.auth.admin.inviteUserByEmail(email, {
        redirectTo: acceptUrl,
        data: { invited_as: personName },
      });
      emailSent = !error;
      if (emailSent) emailMethod = "supabase_invite";
    } catch {
      emailSent = false;
    }
  }

  return json({
    invitation_id: invite.id,
    person_name: personName,
    email,
    expires_at: invite.expires_at,
    email_sent: emailSent,
    email_method: emailMethod,
    accept_url: acceptUrl,
  });
});

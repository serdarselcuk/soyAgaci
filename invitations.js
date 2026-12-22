// Pure invitation helpers (no DOM/Supabase) so Node can test them.
// The raw token only ever lives in the accept link + sessionStorage;
// the database stores its SHA-256 hash (see supabase/invitations.sql).

export const INVITE_TOKEN_KEY = "soyAgaciInviteToken";

export function validateEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  return email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
    ? email
    : null;
}

export function buildAcceptUrl(base, token) {
  const url = new URL(base);
  url.searchParams.set("invite", token);
  url.hash = "";
  return url.toString();
}

// Extract ?invite=<token> from a query string (with or without "?").
export function parseInviteToken(search) {
  const params = new URLSearchParams(
    String(search ?? "").replace(/^\?/, ""));
  const token = (params.get("invite") || "").trim();
  return /^[A-Za-z0-9_-]{16,200}$/.test(token) ? token : null;
}

export function mailtoLink(email, subject, body) {
  return `mailto:${encodeURIComponent(email)}` +
    `?subject=${encodeURIComponent(subject)}` +
    `&body=${encodeURIComponent(body)}`;
}

// Effective status: a pending invitation past its expiry is expired,
// even though the row still says pending (expiry is lazy in the DB).
export function effectiveInviteStatus(invite, now = Date.now()) {
  if (!invite) return null;
  if (invite.status === "pending" && invite.expires_at &&
      new Date(invite.expires_at).getTime() <= now) {
    return "expired";
  }
  return invite.status;
}

// What the landing banner should show for a preview + login state.
// -> "invalid" | "expired" | "already" | "login" | "accept"
export function invitePreviewState(preview, { loggedIn } = {}) {
  if (!preview?.found) return "invalid";
  if (preview.status === "expired") return "expired";
  if (preview.status !== "pending") return "already";
  return loggedIn ? "accept" : "login";
}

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

// Normalise an invite Edge Function / RPC outcome defensively. The
// deployed function and client can drift in response shape (e.g. a
// { data: { ... } } wrapper, camelCase fields, or a missing email),
// and rendering undefineds once produced a literal "{email}", an
// empty link input, and a Copy button that "copied" nothing. The
// email the user typed is the fallback of last resort; if the
// response carries a raw token but no URL, rebuild the accept link
// from baseUrl when the caller provides one.
export function normalizeInviteOutcome(raw, fallbackEmail = "", baseUrl = "") {
  let body = raw && typeof raw === "object" ? { ...raw } : {};
  while (body.data && typeof body.data === "object") {
    const { data, ...outer } = body;
    body = { ...outer, ...data };
  }
  const firstString = (...values) => {
    for (const value of values) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  };
  let acceptUrl = firstString(
    body.accept_url, body.acceptUrl, body.url, body.link);
  const token = firstString(body.token, body.invite_token, body.inviteToken);
  if (!acceptUrl && token && baseUrl) {
    try { acceptUrl = buildAcceptUrl(baseUrl, token); } catch { /* keep "" */ }
  }
  const email = validateEmail(body.email) ||
    validateEmail(fallbackEmail) || firstString(body.email, fallbackEmail);
  const sent = body.email_sent ?? body.emailSent;
  return {
    ...body,
    email,
    accept_url: acceptUrl,
    email_sent: sent === true || sent === "true" || sent === 1,
    email_method: firstString(body.email_method, body.emailMethod),
  };
}

// Is this Edge Function response a real invitation outcome? A 200 is
// not enough: an undeployed function left as Supabase's default
// template answers 200 {"message":"Hello undefined!"} and creates
// nothing. Only trust a response that carries an accept link (or a
// token we can build one from) or confirms the email was sent;
// anything else must fall through to the create_invitation RPC.
export function hasUsableInviteOutcome(raw, fallbackEmail = "",
                                       baseUrl = "") {
  const outcome = normalizeInviteOutcome(raw, fallbackEmail, baseUrl);
  return Boolean(outcome.accept_url || outcome.email_sent);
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
//    | "inviter" | "mismatch" | "setPassword"
// The preview RPC reports is_inviter / email_matches for the signed-in
// caller (never the invited email). Callers may override them (e.g.
// username comparison before the updated RPC is deployed); unknown
// email_matches (old RPC) falls back to offering accept, as before.
export function invitePreviewState(preview, {
  loggedIn, isInviter, emailMatches, settingPassword,
} = {}) {
  if (!preview?.found) return "invalid";
  if (preview.status === "expired") return "expired";
  if (preview.status !== "pending") return "already";
  if (settingPassword) return "setPassword";
  if (!loggedIn) return "login";
  if (isInviter ?? preview.is_inviter) return "inviter";
  if ((emailMatches ?? preview.email_matches) === false) return "mismatch";
  return "accept";
}

// Map known accept/decline RPC errors to friendly i18n keys; returns
// null for anything unrecognised (caller shows the raw message).
export function inviteErrorKey(message) {
  const text = String(message ?? "").toLowerCase();
  if (text.includes("different email")) return "invite.errorEmailMismatch";
  if (text.includes("own invitation")) return "invite.errorOwnInvitation";
  if (text.includes("already linked to another")) {
    return "invite.errorAlreadyLinked";
  }
  if (text.includes("already linked to a different person")) {
    return "invite.errorLinkedElsewhere";
  }
  if (text.includes("already been")) return "invite.errorAlreadyAnswered";
  if (text.includes("expired")) return "invite.errorExpired";
  if (text.includes("not valid")) return "invite.errorInvalid";
  if (text.includes("no longer in that tree")) return "invite.errorPersonGone";
  if (text.includes("must be signed in")) return "invite.errorSignIn";
  return null;
}

// Is this Supabase error just "that RPC does not exist yet" (the SQL
// file has not been run)? Callers degrade gracefully for that case —
// console.warn for background checks, a visible "not set up" message
// for a button the user just pressed — instead of breaking login.
export function isMissingRpcError(error, rpcName) {
  if (!error) return false;
  if (error.code === "PGRST202") return true;
  const text = `${error.message || ""} ${error.details || ""}`;
  return /schema cache|could not find the function/i.test(text) &&
    (!rpcName || text.includes(rpcName) || /schema cache/i.test(text));
}

// Which recovery prompt (if any) to show after login, in priority
// order. This covers the ways an invited person can end up not
// seeing the family tree:
//   "invitation" — a pending invitation for their email was never
//     accepted (lost link / dismissed banner): offer Accept again.
//   "adopt" — they accepted and are linked to a persona in someone
//     else's tree, but have no tree of their own: offer adopting.
//   "connect" — they accepted, later made their own tree, but the
//     trees were never connected, so the family doesn't merge into
//     theirs: offer connecting the trees at their persona.
// Inputs are plain data: pendingInvitations from
// my_pending_invitations(), linkedPersonas = persons linked to the
// user across all trees they can view, trees = their member trees,
// connections = tree_connections rows. Returns null when there is
// nothing to recover.
export function chooseRecoveryPrompt({
  pendingInvitations = [], linkedPersonas = [], trees = [],
  connections = [], userId = null, now = Date.now(),
} = {}) {
  const invitation = (pendingInvitations || []).find((inv) =>
    inv && inv.id &&
    (!inv.expires_at || new Date(inv.expires_at).getTime() > now));
  if (invitation) return { kind: "invitation", invitation };
  if (!userId) return null;

  const ownTree = trees.find((tree) => tree.owner_id === userId) || null;
  const sharedPersona = (linkedPersonas || []).find((persona) => {
    if (!persona || persona.linked_user_id !== userId) return false;
    const tree = trees.find((tr) => tr.id === persona.tree_id);
    return Boolean(tree && tree.owner_id !== userId);
  });
  if (!sharedPersona) return null;
  const sharedTree = trees.find((tr) => tr.id === sharedPersona.tree_id);

  if (!ownTree) {
    return { kind: "adopt", persona: sharedPersona, tree: sharedTree };
  }
  const alreadyConnected = (connections || []).some((conn) =>
    conn.status === "active" &&
    conn.relationship_type === "same_person" &&
    ((conn.tree_a_id === sharedTree.id && conn.tree_b_id === ownTree.id) ||
     (conn.tree_b_id === sharedTree.id && conn.tree_a_id === ownTree.id)));
  if (alreadyConnected) return null;
  return { kind: "connect", persona: sharedPersona, tree: sharedTree,
           ownTree };
}

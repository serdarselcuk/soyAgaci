import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validateEmail, buildAcceptUrl, parseInviteToken, mailtoLink,
  normalizeInviteOutcome, hasUsableInviteOutcome,
  effectiveInviteStatus, invitePreviewState, inviteErrorKey,
  chooseRecoveryPrompt, isMissingRpcError,
} from "../invitations.js";

test("validateEmail normalises and rejects junk", () => {
  assert.equal(validateEmail("  Ayse@Example.COM "), "ayse@example.com");
  assert.equal(validateEmail("not-an-email"), null);
  assert.equal(validateEmail("a@b"), null);
  assert.equal(validateEmail("a b@c.com"), null);
  assert.equal(validateEmail(""), null);
  assert.equal(validateEmail(null), null);
  assert.equal(validateEmail(`${"a".repeat(250)}@x.co`), null);
});

test("buildAcceptUrl sets the token and drops the hash", () => {
  assert.equal(
    buildAcceptUrl("https://serdarselcuk.github.io/soyAgaci/", "abc123"),
    "https://serdarselcuk.github.io/soyAgaci/?invite=abc123");
  assert.equal(
    buildAcceptUrl("http://localhost:8000/index.html#access_token=x", "t"),
    "http://localhost:8000/index.html?invite=t");
});

test("parseInviteToken reads only plausible tokens", () => {
  const token = "a".repeat(64);
  assert.equal(parseInviteToken(`?invite=${token}`), token);
  assert.equal(parseInviteToken(`invite=${token}&x=1`), token);
  assert.equal(parseInviteToken("?invite=short"), null);
  assert.equal(parseInviteToken("?invite=<script>alert(1)</script>"), null);
  assert.equal(parseInviteToken(""), null);
  assert.equal(parseInviteToken(null), null);
});

test("mailtoLink encodes subject and body", () => {
  const link = mailtoLink("a@b.com", "Soy Ağacı daveti",
    "Merhaba,\nhttps://example.com/?invite=x&y=1");
  assert.ok(link.startsWith("mailto:a%40b.com?subject="));
  assert.ok(link.includes(encodeURIComponent("Soy Ağacı daveti")));
  assert.ok(link.includes(encodeURIComponent("invite=x&y=1")));
});

test("effectiveInviteStatus expires pending invitations lazily", () => {
  const now = Date.parse("2026-12-22T00:00:00Z");
  assert.equal(effectiveInviteStatus(
    { status: "pending", expires_at: "2026-12-21T00:00:00Z" }, now),
    "expired");
  assert.equal(effectiveInviteStatus(
    { status: "pending", expires_at: "2027-01-21T00:00:00Z" }, now),
    "pending");
  assert.equal(effectiveInviteStatus(
    { status: "accepted", expires_at: "2020-01-01T00:00:00Z" }, now),
    "accepted");
  assert.equal(effectiveInviteStatus(null, now), null);
});

test("invitePreviewState maps preview + login to banner state", () => {
  assert.equal(invitePreviewState(null, { loggedIn: true }), "invalid");
  assert.equal(invitePreviewState({ found: false }, {}), "invalid");
  assert.equal(invitePreviewState(
    { found: true, status: "expired" }, { loggedIn: true }), "expired");
  assert.equal(invitePreviewState(
    { found: true, status: "accepted" }, { loggedIn: true }), "already");
  assert.equal(invitePreviewState(
    { found: true, status: "revoked" }, { loggedIn: false }), "already");
  assert.equal(invitePreviewState(
    { found: true, status: "pending" }, { loggedIn: false }), "login");
  assert.equal(invitePreviewState(
    { found: true, status: "pending" }, { loggedIn: true }), "accept");
});

test("invitePreviewState: inviter and wrong-account traps", () => {
  const pending = { found: true, status: "pending" };
  // Inviter opened their own link (RPC flag or caller override).
  assert.equal(invitePreviewState(
    { ...pending, is_inviter: true, email_matches: false },
    { loggedIn: true }), "inviter");
  assert.equal(invitePreviewState(pending,
    { loggedIn: true, isInviter: true }), "inviter");
  // Signed in as someone else: no Accept, log out and continue.
  assert.equal(invitePreviewState(
    { ...pending, is_inviter: false, email_matches: false },
    { loggedIn: true }), "mismatch");
  // Invited email: accept. Unknown (old RPC): accept, as before.
  assert.equal(invitePreviewState(
    { ...pending, is_inviter: false, email_matches: true },
    { loggedIn: true }), "accept");
  assert.equal(invitePreviewState(
    { ...pending, email_matches: null }, { loggedIn: false }), "login");
  // Signed out, stale inviter flag must not leak into the login state.
  assert.equal(invitePreviewState(
    { ...pending, is_inviter: true }, { loggedIn: false }), "login");
  // Mid set-password beats accept/inviter/mismatch.
  assert.equal(invitePreviewState(
    { ...pending, email_matches: true },
    { loggedIn: true, settingPassword: true }), "setPassword");
  // Dead links stay dead in every session state.
  assert.equal(invitePreviewState(
    { found: true, status: "accepted", is_inviter: true },
    { loggedIn: true }), "already");
});

test("inviteErrorKey maps RPC errors to friendly keys", () => {
  assert.equal(inviteErrorKey(
    "This invitation was sent to a different email — sign in with that email to accept"),
    "invite.errorEmailMismatch");
  assert.equal(inviteErrorKey("You cannot accept your own invitation"),
    "invite.errorOwnInvitation");
  assert.equal(inviteErrorKey("This invitation has already been accepted"),
    "invite.errorAlreadyAnswered");
  assert.equal(inviteErrorKey("This invitation has expired — ask for a new one"),
    "invite.errorExpired");
  assert.equal(inviteErrorKey("This invitation link is not valid"),
    "invite.errorInvalid");
  assert.equal(inviteErrorKey(
    "This person is already linked to another user account"),
    "invite.errorAlreadyLinked");
  assert.equal(inviteErrorKey("network exploded"), null);
  assert.equal(inviteErrorKey(null), null);
});

test("normalizeInviteOutcome unwraps data and camelCase aliases", () => {
  const outcome = normalizeInviteOutcome(
    { data: { acceptUrl: " https://example.com/?invite=x ",
              emailSent: true, emailMethod: "resend" } },
    "Funda@Example.com");
  assert.equal(outcome.accept_url, "https://example.com/?invite=x");
  assert.equal(outcome.email_sent, true);
  assert.equal(outcome.email_method, "resend");
  // Missing email falls back to the address the user entered.
  assert.equal(outcome.email, "funda@example.com");
});

test("normalizeInviteOutcome: url/link aliases and empty means missing", () => {
  assert.equal(normalizeInviteOutcome(
    { url: "https://example.com/a" }, "a@b.com").accept_url,
    "https://example.com/a");
  assert.equal(normalizeInviteOutcome(
    { link: "https://example.com/b" }, "a@b.com").accept_url,
    "https://example.com/b");
  // The screenshot bug: no usable fields at all -> empty accept_url
  // (UI shows the linkMissing error) but email still filled in.
  const empty = normalizeInviteOutcome({}, "a@b.com");
  assert.equal(empty.accept_url, "");
  assert.equal(empty.email, "a@b.com");
  assert.equal(empty.email_sent, false);
  assert.equal(normalizeInviteOutcome(null, "a@b.com").accept_url, "");
  assert.equal(normalizeInviteOutcome(
    { accept_url: "  ", email_sent: "false" }, "a@b.com").email_sent, false);
});

test("normalizeInviteOutcome rebuilds the link from a bare token", () => {
  const outcome = normalizeInviteOutcome(
    { data: { token: "abc123" } }, "a@b.com",
    "https://serdarselcuk.github.io/soyAgaci/");
  assert.equal(outcome.accept_url,
    "https://serdarselcuk.github.io/soyAgaci/?invite=abc123");
});

test("hasUsableInviteOutcome rejects the Supabase template response", () => {
  // What an undeployed/default-template invite function returns:
  // HTTP 200, but no invitation was created and no email sent.
  assert.equal(hasUsableInviteOutcome(
    { message: "Hello undefined!" }, "funda@example.com",
    "https://serdarselcuk.github.io/soyAgaci/"), false);
  assert.equal(hasUsableInviteOutcome(null, "a@b.com"), false);
  assert.equal(hasUsableInviteOutcome({}, "a@b.com"), false);
  assert.equal(hasUsableInviteOutcome(
    { accept_url: "https://x/?invite=t", email_sent: false },
    "a@b.com"), true);
  assert.equal(hasUsableInviteOutcome(
    { email_sent: true, email: "a@b.com" }, "a@b.com"), true);
  assert.equal(hasUsableInviteOutcome(
    { token: "abc123" }, "a@b.com",
    "https://serdarselcuk.github.io/soyAgaci/"), true);
});

// Funda-shaped fixtures: her persona is linked in Serdar's tree.
const fundaTrees = [
  { id: "serdar-tree", owner_id: "serdar", name: "Selcuk" },
  { id: "funda-tree", owner_id: "funda", name: "Funda family tree" },
];
const fundaPersona = {
  id: "funda-persona", tree_id: "serdar-tree", linked_user_id: "funda",
  first_name: "Funda", last_name: "S",
};

test("chooseRecoveryPrompt: pending invitation beats everything", () => {
  const prompt = chooseRecoveryPrompt({
    pendingInvitations: [{ id: "inv1", person_name: "Funda S",
      expires_at: "2027-01-01T00:00:00Z" }],
    linkedPersonas: [fundaPersona], trees: fundaTrees,
    connections: [], userId: "funda",
    now: Date.parse("2026-12-24T00:00:00Z"),
  });
  assert.equal(prompt.kind, "invitation");
  assert.equal(prompt.invitation.id, "inv1");
  // Expired pending invitations are not offered again.
  assert.equal(chooseRecoveryPrompt({
    pendingInvitations: [{ id: "inv1",
      expires_at: "2026-12-01T00:00:00Z" }],
    userId: "funda", now: Date.parse("2026-12-24T00:00:00Z"),
  }), null);
});

test("chooseRecoveryPrompt: linked persona, no own tree -> adopt", () => {
  const prompt = chooseRecoveryPrompt({
    linkedPersonas: [fundaPersona],
    trees: [fundaTrees[0]], connections: [], userId: "funda",
  });
  assert.equal(prompt.kind, "adopt");
  assert.equal(prompt.tree.id, "serdar-tree");
  assert.equal(prompt.persona.id, "funda-persona");
});

test("chooseRecoveryPrompt: own tree but no connection -> connect", () => {
  // The reported case: Funda accepted (persona linked, "Connected
  // user" on Serdar's side), made her own tree, lands on it, and
  // Serdar's family is not merged into hers.
  const prompt = chooseRecoveryPrompt({
    linkedPersonas: [fundaPersona,
      { id: "funda-me", tree_id: "funda-tree", linked_user_id: "funda" }],
    trees: fundaTrees, connections: [], userId: "funda",
  });
  assert.equal(prompt.kind, "connect");
  assert.equal(prompt.tree.id, "serdar-tree");
  assert.equal(prompt.ownTree.id, "funda-tree");
});

test("chooseRecoveryPrompt: already connected -> nothing to recover", () => {
  const conn = { status: "active", relationship_type: "same_person",
    tree_a_id: "serdar-tree", person_a_id: "funda-persona",
    tree_b_id: "funda-tree", person_b_id: "funda-me" };
  assert.equal(chooseRecoveryPrompt({
    linkedPersonas: [fundaPersona], trees: fundaTrees,
    connections: [conn], userId: "funda",
  }), null);
  // A revoked connection, or a non-same_person one, still prompts.
  assert.equal(chooseRecoveryPrompt({
    linkedPersonas: [fundaPersona], trees: fundaTrees,
    connections: [{ ...conn, status: "revoked" }], userId: "funda",
  }).kind, "connect");
  assert.equal(chooseRecoveryPrompt({
    linkedPersonas: [fundaPersona], trees: fundaTrees,
    connections: [{ ...conn, relationship_type: "cousin_of" }],
    userId: "funda",
  }).kind, "connect");
});

test("chooseRecoveryPrompt: nothing linked / wrong user -> null", () => {
  assert.equal(chooseRecoveryPrompt({
    linkedPersonas: [], trees: fundaTrees, userId: "funda",
  }), null);
  // Persona linked to a DIFFERENT account (she may be logged in as
  // someone else) must not prompt — and cannot be fixed by the app.
  assert.equal(chooseRecoveryPrompt({
    linkedPersonas: [{ ...fundaPersona, linked_user_id: "other" }],
    trees: fundaTrees, userId: "funda",
  }), null);
  // Only my own tree's persona: normal, nothing to recover.
  assert.equal(chooseRecoveryPrompt({
    linkedPersonas: [{ id: "me", tree_id: "funda-tree",
      linked_user_id: "funda" }],
    trees: fundaTrees, userId: "funda",
  }), null);
});

test("isMissingRpcError recognises a not-yet-run SQL file", () => {
  assert.equal(isMissingRpcError(
    { code: "PGRST202", message: "Could not find the function" },
    "connect_my_tree"), true);
  assert.equal(isMissingRpcError(
    { message: "Could not find the function public.connect_my_tree " +
      "in the schema cache" }, "connect_my_tree"), true);
  assert.equal(isMissingRpcError(
    { message: "That persona is not linked to your account" },
    "connect_my_tree"), false);
  assert.equal(isMissingRpcError(null, "connect_my_tree"), false);
});

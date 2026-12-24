// Soy Ağacı UI — vanilla JS + Supabase (Auth + Postgres + RLS).
// With no keys in config.js it runs in demo mode (localStorage only),
// so the whole flow — including accepting a connection request and
// defining the persona-to-persona link — can be tried before setup.

import { buildImportPlan, matchPhotoFiles, looksLikeLegacySheet }
  from "./importer.js?v=20261224a";
import { classifyIdentifier, isAutoUsername, validateUsername }
  from "./identifier.js?v=20261224a";
import { buildGraph, pickRoot, createTree3D, linkedPerson,
         initialExpansion, revealExpansion,
         toggleChildrenSet, toggleParentsSet }
  from "./tree3d.js?v=20261224a";
import { nodeInteraction } from "./interaction.js?v=20261224a";
import { validatePersonEdit, diffPerson, detectApprover,
         wouldCreateCycle, planRelationshipChange, buildChangeSummary }
  from "./editing.js?v=20261224a";
import { t, setLanguage, getLanguage, resolveLanguage, applyTranslations,
         formatDate, formatDateTime, formatNumber }
  from "./i18n.js?v=20261224a";
import { INVITE_TOKEN_KEY, validateEmail, buildAcceptUrl, parseInviteToken,
         mailtoLink, normalizeInviteOutcome, hasUsableInviteOutcome,
         effectiveInviteStatus, invitePreviewState, inviteErrorKey,
         chooseRecoveryPrompt, isMissingRpcError }
  from "./invitations.js?v=20261224a";
import { splitFullName, searchPersons, exactNameMatches, foldName }
  from "./relpicker.js?v=20261224a";
import { mergeTreeData, connectionsForPerson }
  from "./merge.js?v=20261224a";

const config = window.FAMILY_TREE_CONFIG || {};
const isLive = Boolean(config.supabaseUrl && config.supabaseAnonKey);

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fullName = (p) => p ? `${p.first_name || ""} ${p.last_name || ""}`.trim() : "";
const relLabel = (type) =>
  ["same_person", "parent_of", "child_of", "spouse_of", "sibling_of",
   "cousin_of", "other"].includes(type) ? t(`rel.${type}`) : type;
const statusLabel = (status) =>
  ["pending", "approved", "rejected", "cancelled", "accepted",
   "declined", "active", "revoked", "expired"].includes(status)
    ? t(`status.${status}`) : status;
const visibilityLabel = (v) =>
  ["private", "shared", "public"].includes(v) ? t(`visibility.${v}`) : v;
const genderLabel = (g) =>
  ["female", "male", "other", "unknown"].includes(g)
    ? t(`gender.${g}`) : g;

let supabase = null;
// Set by the relation picker when it opens the add-new-person dialog:
// creates the person and links them to the details-panel subject.
let newPersonSubmit = null;
let newPersonExcludeId = null;

function updateNewPersonDuplicate() {
  const first = $("npFirst").value.trim();
  const last = $("npLast").value.trim();
  const dupes = exactNameMatches(state.persons, first, last,
                                 { excludeId: newPersonExcludeId });
  const box = $("newPersonDuplicate");
  box.hidden = !dupes.length;
  if (dupes.length) {
    box.textContent = t("newPerson.duplicate",
                        { name: `${first} ${last}`.trim() });
  }
}
const state = {
  user: null, profile: null, trees: [], currentTree: null,
  persons: [], parentChild: [], partnerships: [],
  requests: [], connections: [], changeRequests: [], invitations: [],
  changeRequestsUnavailable: false, invitationsUnavailable: false,
  profilesById: {}, changePhotoUrls: {},
  inviteToken: null, invitePreview: null, inviteMessage: "",
  pendingInvitation: null, // pending invite for my email, found by login
  recipient: null, accepting: null,
  authMode: "login", authSubmitting: false, resetSubmitting: false,
  photoUrls: {}, photoNotice: "",
  expanded: new Set(), expandedParents: new Set(), expandAll: false,
  expandedTreeId: null, expansionKey: null, activeView: "tree",
  focusOverrideId: null,
  selectedPersonId: null, detailsOpen: false, detailsPersonId: null,
  mePickerOpen: false,
};

function say(id, text, isError = false) {
  const el = $(id);
  el.textContent = text || "";
  el.classList.toggle("error", isError);
}
const appSay = (text, e) => say("appMessage", text, e);

// --- Boot hardening --------------------------------------------------------
// Both views start hidden; if startup fails or hangs the user must see
// an explanation + reload, never a header-only page. index.html shows
// #bootLoading by default and runs an 8s watchdog for module-load
// failures; markBooted() (called whenever a view renders) clears both.
function markBooted() {
  window.__soyBooted = true;
  if (window.__soyBootTimer) clearTimeout(window.__soyBootTimer);
  const loading = $("bootLoading");
  if (loading) loading.hidden = true;
}
function showBootError(error) {
  console.error("Boot error:", error);
  markBooted();
  const banner = $("bootError");
  if (banner) {
    banner.innerHTML =
      `${esc(t("app.bootError", { detail: error?.message || String(error) }))}
       <button type="button" id="bootReloadBtn">${esc(t("app.reload"))}</button>`;
    banner.hidden = false;
    $("bootReloadBtn")?.addEventListener("click", () => location.reload());
  }
  // Always leave a usable view on screen.
  $("authView").hidden = Boolean(state.user);
  $("appView").hidden = !state.user;
}
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(
      () => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms)),
  ]);
}

// --- Language preference ---------------------------------------------------
// Resolution: profile preference > localStorage > browser language.
// localStorage always persists the choice; logged-in users also save it
// to profiles.preferred_language (best effort: the UI keeps working
// before supabase/language-preference.sql has been run).
const LANG_KEY = "soyAgaciLanguage";
// Remember the last used login identifier (email/username only, never
// the password) so a refresh doesn't leave an empty identifier next
// to a password-manager-filled password.
const IDENTIFIER_KEY = "soyAgaciIdentifier";
function rememberIdentifier(identifier) {
  try { localStorage.setItem(IDENTIFIER_KEY, identifier); } catch {}
}
function prefillIdentifier() {
  const field = $("email");
  if (!field || field.value) return;
  try {
    const saved = localStorage.getItem(IDENTIFIER_KEY);
    if (saved) field.value = saved;
  } catch {}
}
const storedLanguage = () => {
  try { return localStorage.getItem(LANG_KEY); } catch { return null; }
};
setLanguage(resolveLanguage({
  storedLanguage: storedLanguage(),
  browserLanguage: navigator.language,
}));

function applyLanguage(language, { rerender = true } = {}) {
  setLanguage(language);
  document.documentElement.lang = getLanguage();
  document.title = t("app.title");
  applyTranslations(document);
  document.querySelectorAll("[data-lang]").forEach((b) =>
    b.classList.toggle("active", b.dataset.lang === getLanguage()));
  const importName = $("importTreeName");
  if (importName && ["Imported family tree",
      "İçe aktarılan aile ağacı"].includes(importName.value.trim())) {
    importName.value = t("import.defaultTreeName");
  }
  setAuthMode(state.authMode);
  updateResetSubmit();
  if (!rerender) return;
  const wasEditing = state.detailsOpen &&
    document.getElementById("detailsEditForm") &&
    !document.getElementById("detailsEditForm").hidden;
  renderAll();
  renderInviteBanner();
  if ($("adoptDialog")?.open && adoptCandidate) fillAdoptDialog();
  if (state.detailsOpen && state.detailsPersonId) {
    openPersonDetails(state.detailsPersonId);
    if (wasEditing) $("detailsEditForm").hidden = false;
  }
  if (importPlan) renderImportPreview();
  updateImportGate();
}

async function saveLanguagePreference(language) {
  try { localStorage.setItem(LANG_KEY, language); } catch { /* private mode */ }
  if (!state.user) return;
  if (!isLive) {
    if (demo?.profile) {
      demo.profile.preferred_language = language;
      demoSave(demo);
    }
    return;
  }
  if (state.profile) state.profile.preferred_language = language;
  // Ignore errors: column may not exist until the migration runs.
  const { error } = await supabase.from("profiles")
    .update({ preferred_language: language }).eq("id", state.user.id);
  if (error) console.warn("Language preference not saved to profile:", error);
}

async function switchLanguage(language) {
  if (language === getLanguage()) return;
  applyLanguage(language);
  await saveLanguagePreference(language);
}
// One OWNED tree per user; trees shared with you don't count.
const ownTree = () =>
  state.trees.find((t) => t.owner_id === state.user?.id) || null;
// The person in the current tree linked to my login ("this is me").
// Prefer my persona in the tree being viewed; merged connected
// trees may contain another persona linked to my login.
const mePerson = () =>
  state.persons.find((p) => p.tree_id === state.currentTree?.id &&
    p.linked_user_id === state.user?.id) ||
  linkedPerson(state.persons, state.user?.id);
const isOwnCurrentTree = () =>
  Boolean(state.currentTree && state.user &&
          state.currentTree.owner_id === state.user.id);
// Unique, searchable label for picker/search datalists (namesakes differ
// by birth year / generation / short id).
function personOptionLabel(person) {
  const bits = [];
  if (person.birth_date) bits.push(t("person.bornShort", { year: person.birth_date.slice(0, 4) }));
  if (person.generation) bits.push(t("person.genShort", { generation: person.generation }));
  const dupes = state.persons.filter(
    (p) => fullName(p) === fullName(person)).length;
  if (dupes > 1 && !bits.length) bits.push(`#${String(person.id).slice(0, 6)}`);
  return bits.length ? `${fullName(person)} (${bits.join(", ")})`
                     : fullName(person);
}
function findPersonByLabel(text) {
  const query = String(text || "").trim().toLowerCase();
  if (!query) return null;
  return state.persons.find(
      (p) => personOptionLabel(p).toLowerCase() === query) ||
    state.persons.find((p) => fullName(p).toLowerCase() === query) ||
    state.persons.find((p) => fullName(p).toLowerCase().includes(query)) ||
    null;
}

// ---------------------------------------------------------------------------
// Demo store (only used when Supabase is not configured)
// ---------------------------------------------------------------------------
const DEMO_KEY = "soyAgaciDemoV1";
function demoLoad() {
  try { return JSON.parse(localStorage.getItem(DEMO_KEY)) || null; }
  catch { return null; }
}
function demoSave(db) { localStorage.setItem(DEMO_KEY, JSON.stringify(db)); }
function demoSeed(email, username, displayName) {
  const uid = crypto.randomUUID();
  const cousinId = crypto.randomUUID();
  const treeId = crypto.randomUUID();
  const cousinTreeId = crypto.randomUUID();
  const rootId = crypto.randomUUID();
  const fatherId = crypto.randomUUID();
  const cousinPersonaId = crypto.randomUUID();
  const person = (id, tree_id, first_name, last_name, extra = {}) => ({
    id, tree_id, first_name, last_name, maiden_name: "",
    birth_date: null, birth_place: "", death_date: null, death_place: "",
    is_living: true, phone: "", email: "", generation: null,
    gender: null, notes: "", photo_path: null, photo_data: null,
    linked_user_id: null, ...extra,
  });
  return {
    user: { id: uid, email },
    profile: { id: uid, username: username || "demo_user",
               display_name: displayName || t("demo.user"), is_discoverable: true,
               preferred_language: getLanguage() },
    otherUsers: [{ id: cousinId, username: "demo_cousin",
                   display_name: t("demo.cousin"), is_discoverable: true }],
    trees: [
      { id: treeId, owner_id: uid, name: t("demo.myTree"),
        description: "", visibility: "private", root_person_id: rootId },
      { id: cousinTreeId, owner_id: cousinId, name: t("demo.cousinTree"),
        description: "", visibility: "private", root_person_id: cousinPersonaId },
    ],
    persons: [
      person(fatherId, treeId, "Demo", t("demo.grandfather"), { birth_date: "1940-01-01" }),
      person(rootId, treeId, displayName?.split(" ")[0] || "Demo", "User",
             { linked_user_id: uid }),
      person(cousinPersonaId, cousinTreeId, "Demo", t("demo.grandfather"),
             { birth_date: "1940-01-01" }),
    ],
    parentChild: [{ tree_id: treeId, parent_id: fatherId, child_id: rootId }],
    partnerships: [],
    requests: [{
      id: crypto.randomUUID(), requester_id: cousinId, recipient_id: uid,
      requester_tree_id: cousinTreeId, requester_person_id: cousinPersonaId,
      recipient_tree_id: null, recipient_person_id: null,
      relationship_type: "same_person", relationship_detail: "",
      message: t("demo.requestMessage"),
      status: "pending",
      requester_person_name: `Demo ${t("demo.grandfather")}`,
      requester_tree_name: t("demo.cousinTree"),
      recipient_person_name: "", recipient_tree_name: "",
      created_at: new Date().toISOString(),
    }],
    connections: [],
    changeRequests: [],
  };
}
let demo = isLive ? null : demoLoad();

// ---------------------------------------------------------------------------
// Data layer
// ---------------------------------------------------------------------------
async function loadProfileAndTrees() {
  if (!isLive) {
    state.profile = demo.profile;
    if (state.profile?.preferred_language &&
        state.profile.preferred_language !== getLanguage()) {
      applyLanguage(state.profile.preferred_language, { rerender: false });
    }
    const owned = demo.trees.filter((t) => t.owner_id === state.user.id);
    state.trees = owned.slice(0, 1); // one tree per user
    return;
  }
  const { data: profile, error } = await supabase
    .from("profiles").select("*").eq("id", state.user.id).single();
  if (error) throw error;
  state.profile = profile;
  // Profile preference wins over localStorage/browser; if the profile
  // has none yet, adopt (and save) the current local choice.
  if (profile.preferred_language) {
    if (profile.preferred_language !== getLanguage()) {
      applyLanguage(profile.preferred_language, { rerender: false });
      try { localStorage.setItem(LANG_KEY, getLanguage()); } catch {}
    }
  } else if (storedLanguage()) {
    saveLanguagePreference(getLanguage());
  }

  const { data: memberships, error: mErr } = await supabase
    .from("tree_members").select("tree_id, role").eq("user_id", state.user.id);
  if (mErr) throw mErr;
  const ids = memberships.map((m) => m.tree_id);
  if (!ids.length) { state.trees = []; return; }
  const { data: trees, error: tErr } = await supabase
    .from("family_trees").select("*").in("id", ids).order("created_at");
  if (tErr) throw tErr;
  const roleByTree = Object.fromEntries(memberships.map((m) => [m.tree_id, m.role]));
  state.trees = trees.map((t) => ({ ...t, my_role: roleByTree[t.id] }));
}

// Batch signed URLs for person photos (private bucket). Refreshed on
// every tree load; failures just mean initials avatars.
async function loadPhotoUrls() {
  state.photoUrls = {};
  state.photoNotice = "";
  if (!isLive) return;
  const paths = [...new Set(state.persons
    .map((person) => person.photo_path).filter(Boolean))];
  if (!paths.length) return;
  try {
    // createSignedUrls -> [{ path, signedUrl, error }, ...]
    const { data, error } = await supabase.storage
      .from("person-photos").createSignedUrls(paths, 3600);
    if (error) throw error;
    let failed = 0;
    for (const entry of data || []) {
      if (entry.signedUrl && !entry.error) {
        state.photoUrls[entry.path] = entry.signedUrl;
      } else {
        failed++;
        console.warn("Photo signed URL failed:", entry.path, entry.error);
      }
    }
    if (failed || Object.keys(state.photoUrls).length < paths.length) {
      state.photoNotice = t("tree.photoLoadFailed", {
        total: paths.length,
        failed: failed || paths.length - Object.keys(state.photoUrls).length,
      });
    }
  } catch (e) {
    console.warn("Photo signed URLs failed:", e);
    state.photoNotice = t("tree.photoLoadError",
      { total: paths.length, error: e.message });
  }
}
const photoUrlFor = (person) =>
  person?.photo_data ||
  (person?.photo_path && state.photoUrls[person.photo_path]) || null;

async function loadTreeData() {
  if (!state.currentTree) {
    state.persons = []; state.parentChild = []; state.partnerships = [];
    state.photoUrls = {};
    return;
  }
  const treeId = state.currentTree.id;
  if (!isLive) {
    state.persons = demo.persons.filter((p) => p.tree_id === treeId);
    state.parentChild = demo.parentChild.filter((r) => r.tree_id === treeId);
    state.partnerships = demo.partnerships.filter((r) => r.tree_id === treeId);
    state.photoUrls = {}; // demo photos ride on person.photo_data
    return;
  }
  // Connected trees are merged into this one at their anchor person:
  // load every tree joined to the current tree by an active
  // connection (and that we can actually view), then unify.
  const memberTreeIds = new Set(state.trees.map((t) => t.id));
  const connectedIds = [...new Set(state.connections
    .filter((c) => c.status === "active" &&
      (c.tree_a_id === treeId || c.tree_b_id === treeId))
    .map((c) => c.tree_a_id === treeId ? c.tree_b_id : c.tree_a_id)
    .filter((id) => memberTreeIds.has(id)))];
  const treeIds = [treeId, ...connectedIds];
  const [persons, links, partners] = await Promise.all([
    supabase.from("persons").select("*").in("tree_id", treeIds)
      .order("birth_date", { nullsFirst: false }),
    supabase.from("parent_child").select("*").in("tree_id", treeIds),
    supabase.from("partnerships").select("*").in("tree_id", treeIds),
  ]);
  for (const r of [persons, links, partners]) if (r.error) throw r.error;
  const merged = mergeTreeData({
    currentTreeId: treeId, persons: persons.data,
    parentChild: links.data, partnerships: partners.data,
    connections: state.connections,
  });
  state.persons = merged.persons;
  state.parentChild = merged.parentChild;
  state.partnerships = merged.partnerships;
  const linkedIds = [...new Set([
    ...state.persons.map((person) => person.linked_user_id),
    ...state.trees.map((tree) => tree.owner_id),
  ].filter((id) => id && id !== state.user.id))];
  if (linkedIds.length) {
    const { data: linkedProfiles } = await supabase
      .from("profiles").select("id, username, display_name")
      .in("id", linkedIds);
    for (const profile of linkedProfiles || []) {
      state.profilesById[profile.id] = profile;
    }
  }
  await loadPhotoUrls();
}

async function loadRequestsAndConnections() {
  if (!isLive) {
    state.requests = demo.requests
      .filter((r) => r.requester_id === state.user.id ||
                     r.recipient_id === state.user.id)
      .map((r) => ({ ...r, other_profile: r.other_profile ||
        demo.otherUsers.find((u) =>
          u.id === (r.requester_id === state.user.id
            ? r.recipient_id : r.requester_id)) || null }));
    state.connections = demo.connections;
    state.changeRequests = demo.changeRequests || [];
    state.invitations = [];
    state.invitationsUnavailable = false;
    state.profilesById = Object.fromEntries(
      demo.otherUsers.map((u) => [u.id, u]));
    return;
  }
  const { data: requests, error } = await supabase
    .from("connection_requests").select("*")
    .or(`requester_id.eq.${state.user.id},recipient_id.eq.${state.user.id}`)
    .order("created_at", { ascending: false });
  if (error) throw error;

  // Attach the other side's public profile (username/name) where visible.
  // Change-approval requests (table arrives with
  // supabase/change-requests.sql; until then, degrade gracefully).
  state.changeRequests = [];
  state.changeRequestsUnavailable = false;
  const { data: changeRequests, error: crErr } = await supabase
    .from("change_requests").select("*")
    .or(`requester_id.eq.${state.user.id},approver_id.eq.${state.user.id}`)
    .order("created_at", { ascending: false });
  if (crErr) {
    if (crErr.code === "PGRST205" || crErr.code === "42P01" ||
        /change_requests|schema cache/i.test(crErr.message || "")) {
      state.changeRequestsUnavailable = true;
      console.warn("change_requests table not found — run " +
        "supabase/change-requests.sql to enable change approvals.");
    } else throw crErr;
  } else {
    state.changeRequests = changeRequests;
  }

  // Invitations I've sent (table arrives with supabase/invitations.sql;
  // until then, degrade gracefully like change requests).
  state.invitations = [];
  state.invitationsUnavailable = false;
  const { data: invitations, error: invErr } = await supabase
    .from("invitations").select("*")
    .eq("inviter_id", state.user.id)
    .order("created_at", { ascending: false });
  if (invErr) {
    if (invErr.code === "PGRST205" || invErr.code === "42P01" ||
        /invitations|schema cache/i.test(invErr.message || "")) {
      state.invitationsUnavailable = true;
      console.warn("invitations table not found — run " +
        "supabase/invitations.sql to enable email invitations.");
    } else throw invErr;
  } else {
    state.invitations = invitations;
  }

  const otherIds = [...new Set([
    ...requests.map((r) =>
      r.requester_id === state.user.id ? r.recipient_id : r.requester_id),
    ...state.changeRequests.map((r) =>
      r.requester_id === state.user.id ? r.approver_id : r.requester_id),
  ])];
  let profilesById = {};
  if (otherIds.length) {
    const { data: profiles } = await supabase
      .from("profiles").select("id, username, display_name").in("id", otherIds);
    profilesById = Object.fromEntries((profiles || []).map((p) => [p.id, p]));
  }
  Object.assign(state.profilesById, profilesById);
  state.requests = requests.map((r) => ({
    ...r,
    other_profile: profilesById[
      r.requester_id === state.user.id ? r.recipient_id : r.requester_id] || null,
  }));

  const { data: connections, error: cErr } = await supabase
    .from("tree_connections").select("*")
    .order("created_at", { ascending: false }).limit(100);
  if (cErr) throw cErr;
  state.connections = connections;
}

async function refresh() {
  await loadProfileAndTrees();
  if (!state.currentTree || !state.trees.some((t) => t.id === state.currentTree.id)) {
    state.currentTree = ownTree() || state.trees[0] || null;
  } else {
    state.currentTree = state.trees.find((t) => t.id === state.currentTree.id);
  }
  // Connections first: loadTreeData merges connected trees into the
  // current one, so it needs the connection definitions.
  await loadRequestsAndConnections();
  await loadTreeData();
  renderAll();
  // A pending invitation for my email (lost link / dismissed banner)
  // outranks the username and adopt/connect prompts below.
  await checkPendingInvitations();
  maybeShowChooseUsername();
  await maybeShowAdoptOrConnect();
}

// Invited users arrive with an auto-generated username (user_<hex>).
// Offer the choose-your-username step once per session until they
// pick one; defer while an invitation acceptance is still on screen.
let usernamePromptShown = false;
function maybeShowChooseUsername() {
  if (!isLive || !state.user || usernamePromptShown) return;
  if (!isAutoUsername(state.profile?.username)) return;
  if (state.inviteToken && state.invitePreview?.status === "pending") return;
  if (state.pendingInvitation) return; // invitation banner first
  const dialog = $("chooseUsernameDialog");
  if (!dialog || dialog.open) return;
  usernamePromptShown = true;
  const me = mePerson();
  $("cuDisplayName").value = me ? fullName(me)
    : (isAutoUsername(state.profile.display_name)
        ? "" : state.profile.display_name || "");
  $("cuUsername").value = "";
  $("cuMessage").textContent = "";
  dialog.showModal();
  $("cuUsername").focus();
}

// ---------------------------------------------------------------------------
// Invitation recovery + adopt/connect prompts.
//
// An invited person can end up not seeing the family tree three ways:
//   1. the invitation was never accepted (emailed ?invite= token lost
//      in a redirect, or the banner was dismissed) — no tree shared;
//   2. they accepted and are linked to a persona in the inviter's
//      tree, but have no tree of their own — offer adopting it;
//   3. they accepted, later made their own tree, but the trees were
//      never connected — they land on their own tree and the family
//      is not merged into it. Offer connecting the trees.
// (1) is checked by email on login (my_pending_invitations); (2)/(3)
// look at personas linked to my account across ALL trees I can view,
// not just the tree currently open. Each prompt shows once per
// session; dismissing asks again next login.
// ---------------------------------------------------------------------------
let recoveryCheckedFor = null; // user id already checked this session
const dismissedInvitationIds = new Set();

async function checkPendingInvitations({ force = false } = {}) {
  if (!isLive || !supabase || !state.user) return;
  // A live invite-link banner owns the screen; recovery is the
  // fallback for when there is no token at all.
  if (state.inviteToken) return;
  if (!force && recoveryCheckedFor === state.user.id) return;
  recoveryCheckedFor = state.user.id;
  try {
    const { data, error } = await supabase.rpc("my_pending_invitations");
    if (error) throw error;
    const prompt = chooseRecoveryPrompt({
      pendingInvitations: (Array.isArray(data) ? data : [])
        .filter((inv) => !dismissedInvitationIds.has(inv.id)),
      userId: state.user.id,
    });
    state.pendingInvitation =
      prompt?.kind === "invitation" ? prompt.invitation : null;
  } catch (e) {
    // Before supabase/invitation-recovery.sql has been run this RPC
    // does not exist — that must never break login for everyone.
    console.warn("Pending-invitation check skipped:", e);
    state.pendingInvitation = null;
  }
  renderInviteBanner();
}

let adoptPromptShown = false;
let adoptCandidate = null; // { mode: "adopt"|"connect", tree, persona }
let adoptCheckKey = null;
async function maybeShowAdoptOrConnect() {
  if (!isLive || !supabase || !state.user || adoptPromptShown) return;
  if ($("chooseUsernameDialog")?.open) return; // username step first
  if (state.pendingInvitation) return; // invitation banner first
  if (state.inviteToken && state.invitePreview?.status === "pending") return;
  if (!state.trees.length) return;
  const checkKey = [state.user.id,
    ...state.trees.map((tree) => `${tree.id}:${tree.owner_id}`),
    state.connections.filter((c) => c.status === "active" &&
      c.relationship_type === "same_person").length,
    mePerson()?.id || "",
  ].join("|");
  if (checkKey === adoptCheckKey) return;
  adoptCheckKey = checkKey;
  // Personas linked to me across every tree I can view — the shared
  // tree may not be the one currently open (e.g. my own empty tree
  // is), which is exactly the case this prompt exists for.
  let linked = [];
  try {
    const { data, error } = await supabase.from("persons")
      .select("*")
      .eq("linked_user_id", state.user.id)
      .in("tree_id", state.trees.map((tree) => tree.id));
    if (error) throw error;
    linked = data || [];
  } catch (e) {
    console.warn("Adopt/connect check skipped:", e);
    return;
  }
  const prompt = chooseRecoveryPrompt({
    linkedPersonas: linked, trees: state.trees,
    connections: state.connections, userId: state.user.id,
  });
  if (!prompt || prompt.kind === "invitation") return;
  const dialog = $("adoptDialog");
  if (!dialog || dialog.open) return;
  adoptPromptShown = true;
  adoptCandidate = { mode: prompt.kind, tree: prompt.tree,
                     persona: prompt.persona };
  $("adoptMessage").textContent = "";
  fillAdoptDialog();
  dialog.showModal();
}

// The adopt dialog doubles as the connect dialog; only the wording
// (and the RPC behind the yes button) differs.
function fillAdoptDialog() {
  if (!adoptCandidate) return;
  const { mode, tree, persona } = adoptCandidate;
  const inviter = state.profilesById[tree.owner_id];
  const inviterName = inviter?.display_name ||
    (inviter?.username ? `@${inviter.username}` : "");
  $("adoptTitle").textContent =
    t(mode === "connect" ? "connect.title" : "adopt.title");
  $("adoptIntro").textContent = t(
    mode === "connect" ? "connect.intro" : "adopt.intro",
    { inviter: inviterName, name: fullName(persona), tree: tree.name });
  $("adoptYes").textContent =
    t(mode === "connect" ? "connect.yes" : "adopt.yes");
}

async function adoptInvitedTree() {
  if (!adoptCandidate) return;
  if (adoptCandidate.mode === "connect") return connectMyTree();
  const { tree, persona } = adoptCandidate;
  $("adoptYes").disabled = true;
  try {
    const { data, error } = await supabase.rpc("adopt_invited_tree", {
      p_tree_id: tree.id, p_person_id: persona.id,
      p_tree_name: t("adopt.treeName",
        { surname: persona.last_name || persona.first_name }),
    });
    if (error) {
      if (isMissingRpcError(error, "adopt_invited_tree")) {
        throw new Error(t("adopt.notSetUp"));
      }
      throw error;
    }
    $("adoptDialog").close();
    adoptCandidate = null;
    await refresh();
    await openOwnTreeCentred();
    treeToast(t("adopt.done"));
  } catch (err) {
    $("adoptMessage").textContent = err.message;
  } finally {
    $("adoptYes").disabled = false;
  }
}

// Connect my existing tree to the shared tree at my persona, then
// land in my tree with the family merged in around me.
async function connectMyTree() {
  const { tree, persona } = adoptCandidate;
  $("adoptYes").disabled = true;
  try {
    const { data, error } = await supabase.rpc("connect_my_tree", {
      p_tree_id: tree.id, p_person_id: persona.id,
    });
    if (error) {
      if (isMissingRpcError(error, "connect_my_tree")) {
        throw new Error(t("connect.notSetUp"));
      }
      throw error;
    }
    $("adoptDialog").close();
    adoptCandidate = null;
    await refresh();
    await openOwnTreeCentred();
    treeToast(t(data?.already_connected
      ? "connect.already" : "connect.done"));
  } catch (err) {
    $("adoptMessage").textContent = err.message;
  } finally {
    $("adoptYes").disabled = false;
  }
}

// Open my own tree me-centred with a fresh expansion and camera.
// The reset matters after adopt/connect: the tree id and focus may
// be unchanged, so the stale expansion/camera from the unmerged
// view would otherwise keep the newly merged family hidden or
// off-screen.
async function openOwnTreeCentred() {
  const own = ownTree();
  if (!own) return;
  state.currentTree = own;
  await loadTreeData();
  resetExpansion();
  renderAll();
  await renderTree();
  tree3d?.resetView();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderSession() {
  $("sessionBox").innerHTML = state.user
    ? `<span>${esc(state.profile?.display_name || state.user.email)}
         <small>@${esc(state.profile?.username || "")}</small></span>
       <button id="logoutBtn" type="button">${esc(t("auth.logout"))}</button>`
    : "";
  $("logoutBtn")?.addEventListener("click", logout);
  $("authView").hidden = Boolean(state.user);
  $("appView").hidden = !state.user;
  $("demoBanner").hidden = isLive;
  markBooted();
}

function renderTrees() {
  const own = ownTree();
  const shared = state.trees.filter((t) => t.owner_id !== state.user.id);
  const item = (tree, label) => `
        <li data-tree="${tree.id}" class="${tree.id === state.currentTree?.id ? "active" : ""}">
          <strong>${esc(tree.name)}</strong>
          <small>${esc(visibilityLabel(tree.visibility))} · ${esc(label)}</small>
        </li>`;
  $("treeList").innerHTML = own
    ? item(own, t("sidebar.yours"))
    : `<li class="muted">${esc(t("sidebar.noTreeYet"))}</li>`;
  $("sharedTreesHeading").hidden = !shared.length;
  $("sharedTreeList").innerHTML =
    shared.map((tree) => item(tree, t("sidebar.shared"))).join("");
  document.querySelectorAll("[data-tree]").forEach((li) =>
    li.addEventListener("click", async () => {
      state.currentTree = state.trees.find((t) => t.id === li.dataset.tree);
      await loadTreeData();
      renderAll();
    }));
  // One tree per user: no "+ New" once you own one.
  $("newTreeBtn").hidden = Boolean(own);
  if (own) $("newTreeForm").hidden = true;
  $("currentTreeName").textContent = state.currentTree?.name || t("sidebar.selectTree");
  const photoCount = state.persons.filter((p) => p.photo_path).length;
  $("currentTreeMeta").textContent = state.currentTree
    ? t("sidebar.peoplePhotos", {
        people: state.persons.length, photos: photoCount,
        visibility: visibilityLabel(state.currentTree.visibility) })
    : "";
  renderMeBanner();
  if (state.profile) {
    $("discoverableToggle").checked = Boolean(state.profile.is_discoverable);
    const me = mePerson();
    $("profileLine").textContent = t("sidebar.profileLine", {
      username: state.profile.username,
      linked: me && isOwnCurrentTree()
        ? t("sidebar.profileLinked", { name: fullName(me) }) : "",
    });
  }
  updateImportGate();
}

function renderMeBanner() {
  const banner = $("meBanner");
  if (!banner) return;
  const me = mePerson();
  const show = Boolean(state.currentTree && state.persons.length &&
                       (isOwnCurrentTree() || me));
  banner.hidden = !show;
  if (!show) return;
  $("meSearchList").innerHTML = state.persons
    .map((person) => `<option value="${esc(personOptionLabel(person))}"></option>`)
    .join("");
  const pickerOpen = !me || state.mePickerOpen;
  $("mePicker").hidden = !pickerOpen;
  $("meChangeBtn").hidden = !me || pickerOpen || !isOwnCurrentTree();
  $("meBannerTitle").textContent = me
    ? t("me.youAre", { name: fullName(me) })
    : t("me.which");
  $("meBannerText").textContent = me
    ? t("me.linkedText") : t("me.linkText");
}

async function setMe(personId) {
  const person = state.persons.find((p) => p.id === personId);
  if (!person || !isOwnCurrentTree()) return;
  try {
    if (!isLive) {
      for (const p of demo.persons) {
        if (p.tree_id === state.currentTree.id &&
            p.linked_user_id === state.user.id) p.linked_user_id = null;
      }
      const target = demo.persons.find((p) => p.id === personId);
      if (target) target.linked_user_id = state.user.id;
      demoSave(demo);
    } else {
      // Preferred: atomic RPC from supabase/link-me.sql. Fall back to two
      // updates (persons_update RLS allows the tree owner/editor) when
      // the migration has not been run yet.
      const { error } = await supabase.rpc("set_my_persona", {
        p_tree_id: state.currentTree.id, p_person_id: personId,
      });
      if (error) {
        const missingFn = error.code === "PGRST202" ||
          /set_my_persona|schema cache|not find/i.test(error.message || "");
        if (!missingFn) throw error;
        const { error: clearErr } = await supabase.from("persons")
          .update({ linked_user_id: null })
          .eq("tree_id", state.currentTree.id)
          .eq("linked_user_id", state.user.id);
        if (clearErr) throw clearErr;
        const { error: setErr } = await supabase.from("persons")
          .update({ linked_user_id: state.user.id })
          .eq("id", personId).eq("tree_id", state.currentTree.id);
        if (setErr) throw setErr;
      }
    }
    state.mePickerOpen = false;
    state.selectedPersonId = personId;
    state.expansionKey = null; // re-centre the space view on me
    tree3dFramedTreeId = null;
    await refresh();
    appSay(t("me.linked", { name: fullName(person) }));
  } catch (e) { appSay(e.message, true); }
}

function spouseNames(personId) {
  const byId = Object.fromEntries(state.persons.map((p) => [p.id, p]));
  return state.partnerships
    .filter((r) => r.person_a_id === personId || r.person_b_id === personId)
    .map((r) => fullName(byId[r.person_a_id === personId ? r.person_b_id : r.person_a_id]))
    .filter(Boolean);
}

function renderTreeFallback() {
  const canvas = $("treeCanvas");
  if (!state.currentTree) {
    canvas.innerHTML = `<p class="muted">${esc(t("tree.createTreeToStart"))}</p>`;
    return;
  }
  if (!state.persons.length) {
canvas.innerHTML = `<p class="muted">${esc(t("tree.noPeoplePeopleTab"))}</p>`;
    return;
  }
  const byId = Object.fromEntries(state.persons.map((p) => [p.id, p]));
  const childrenOf = {};
  const hasParent = new Set();
  for (const link of state.parentChild) {
    (childrenOf[link.parent_id] ||= []).push(link.child_id);
    hasParent.add(link.child_id);
  }
  const years = (p) => {
    const b = p.birth_date?.slice(0, 4), d = p.death_date?.slice(0, 4);
    return b || d ? `${b || "?"} – ${d || ""}` : "";
  };
  const seen = new Set();
  const node = (id) => {
    if (seen.has(id) || !byId[id]) return "";
    seen.add(id);
    const p = byId[id];
    const spouses = spouseNames(id);
    const kids = (childrenOf[id] || []).map(node).join("");
    const url = photoUrlFor(p);
    return `<li><span class="person-node">
        ${url ? `<img class="avatar" src="${esc(url)}" alt="" /> ` : ""}
        <strong>${esc(fullName(p))}</strong>
        ${spouses.length ? `<span class="spouse">⚭ ${esc(spouses.join(", "))}</span>` : ""}
        <small>${esc([years(p), p.birth_place].filter(Boolean).join(" · "))}</small>
      </span>${kids ? `<ul>${kids}</ul>` : ""}</li>`;
  };
  let roots = state.persons.filter((p) => !hasParent.has(p.id)).map((p) => p.id);
  if (state.currentTree.root_person_id && byId[state.currentTree.root_person_id]) {
    roots = [state.currentTree.root_person_id,
             ...roots.filter((id) => id !== state.currentTree.root_person_id)];
  }
  canvas.innerHTML = `<ul>${roots.map(node).join("")}</ul>` +
    (seen.size < state.persons.length
      ? `<p class="muted small">${esc(t("tree.notLinked",
          { count: state.persons.length - seen.size }))}</p>` : "");
}


// ---------------------------------------------------------------------------
// 3D space tree
// ---------------------------------------------------------------------------
let tree3d = null;
let tree3dLoading = null;
let tree3dFailed = false;
let tree3dFramedTreeId = null;

function currentGraph() {
  return buildGraph(state.persons, state.parentChild, state.partnerships);
}
function currentRootId(graph) {
  return pickRoot(state.persons, graph,
                  state.currentTree?.root_person_id || null);
}
// Space view focus: the node whose badge was last pressed (so closing
// a branch that contains me re-anchors the view on that node instead
// of keeping me visible as the focus), else me, else the tree root.
function focusPersonId(graph = currentGraph()) {
  if (state.focusOverrideId && graph.byId.has(state.focusOverrideId)) {
    return state.focusOverrideId;
  }
  return mePerson()?.id || currentRootId(graph);
}
// Start from me (parents + siblings + spouse + children) or, until me is
// linked, from the root (root + spouse + children). Never the whole tree.
function resetExpansion() {
  state.focusOverrideId = null;
  const me = mePerson();
  const focus = focusPersonId();
  const init = initialExpansion(focus, { includeParents: Boolean(me) });
  state.expanded = init.expandedChildren;
  state.expandedParents = init.expandedParents;
  state.expandAll = false;
  state.expandedTreeId = state.currentTree?.id || null;
  state.expansionKey = `${state.currentTree?.id || ""}:${focus || ""}`;
}

async function renderTree() {
  const stage = $("treeStage");
  const notice = $("treeNotice");
  if (!state.currentTree || !state.persons.length) {
    tree3d?.destroy(); tree3d = null;
    stage.innerHTML = `<p class="tree-empty">${esc(state.currentTree
      ? t("tree.noPeopleImport") : t("tree.createToStart"))}</p>`;
    $("treeCanvas").hidden = true;
    notice.textContent = "";
    return;
  }
  if (state.selectedPersonId &&
      !state.persons.some((person) => person.id === state.selectedPersonId)) {
    state.selectedPersonId = null;
    state.detailsOpen = false;
    state.detailsPersonId = null;
    $("personDetails").hidden = true;
  }
  const focusId = focusPersonId();
  if (state.expansionKey !== `${state.currentTree.id}:${focusId || ""}`) {
    resetExpansion();
  }
  $("treeSearchList").innerHTML = state.persons
    .map((person) => `<option value="${esc(personOptionLabel(person))}"></option>`)
    .join("");
  const photoCount = state.persons.filter((p) => p.photo_path).length;
  $("treePhotoMeta").textContent = photoCount
    ? t("tree.photoMeta",
        { people: state.persons.length, photos: photoCount })
    : t("tree.photoMetaNone", { people: state.persons.length });
  $("treeCenterMe").textContent = mePerson()
    ? t("tree.centerMe") : t("tree.centerRoot");
  // Expand-all is a toggle: once everything is open, the same button
  // offers to close it all back to my neighbourhood.
  $("treeExpandAll").textContent = state.expandAll
    ? t("tree.collapseAll") : t("tree.expandAll");
  $("treeExpandAll").setAttribute("aria-pressed", String(state.expandAll));
  if (state.activeView !== "tree") return; // lazy: build when tab shown
  if (tree3dFailed) { showTreeFallback(); return; }
  try {
    if (!tree3d) {
      if (!tree3dLoading) {
        stage.innerHTML = `<p class="tree-empty">${esc(t("tree.loading"))}</p>`;
        tree3dLoading = createTree3D(stage, {
          onNodeGesture: handleNodeGesture,
        }).then((instance) => { tree3d = instance; stage.querySelector(".tree-empty")?.remove(); })
          .finally(() => { tree3dLoading = null; });
      }
      await tree3dLoading;
    }
    $("treeCanvas").hidden = true;
    stage.hidden = false;
    await tree3d.setData({
      persons: state.persons,
      parentChild: state.parentChild,
      partnerships: state.partnerships,
      rootId: state.currentTree.root_person_id || null,
      focusId,
      meId: mePerson()?.id || null,
      selectedId: state.selectedPersonId,
      expandedChildren: state.expanded,
      expandedParents: state.expandedParents,
      expandAll: state.expandAll,
      photoUrlFor,
      labels: { you: t("person.you") },
    });
    notice.textContent = state.photoNotice || "";
    notice.classList.toggle("error", Boolean(state.photoNotice));
    if (tree3dFramedTreeId !== state.currentTree.id) {
      tree3dFramedTreeId = state.currentTree.id;
      tree3d.resetView();
    }
  } catch (e) {
    tree3dFailed = true;
    tree3d?.destroy(); tree3d = null;
    showTreeFallback(t("tree.fallback"));
  }
}

function showTreeFallback(message) {
  $("treeStage").hidden = true;
  $("treeCanvas").hidden = false;
  if (message) say("treeNotice", message, true);
  renderTreeFallback();
}

async function refreshTree3D(focusId = null) {
  await renderTree();
  if (focusId) tree3d?.focusPerson(focusId);
}

// Leaving expand-all via a toggle: materialise "everything expanded"
 // first so only the toggled branch changes, not the whole view.
function materialiseExpansion() {
  if (!state.expandAll) return;
  const graph = currentGraph();
  state.expanded = new Set(state.persons
    .filter((person) => (graph.childrenOf.get(person.id) || []).length)
    .map((person) => person.id));
  state.expandedParents = new Set(state.persons
    .filter((person) => (graph.parentsOf.get(person.id) || []).length)
    .map((person) => person.id));
  state.expandAll = false;
}
// Closing works from either parent / any sibling: the helpers switch
// off everyone whose expansion is keeping that branch visible. The
// clicked node is selected by the badge/menu interaction first, so
// after closing (even the branch containing where you started) you
// stay anchored on the node whose button you pressed.
function anchorOn(personId) {
  state.focusOverrideId = personId;
  state.selectedPersonId = personId;
  // Keep the expansion as-is; only the layout focus moves.
  state.expansionKey = `${state.currentTree?.id || ""}:${personId}`;
}
function toggleChildren(personId) {
  materialiseExpansion();
  const next = toggleChildrenSet(personId, currentGraph(),
                                 state.expanded, state.expandedParents);
  state.expanded = next.expandedChildren;
  state.expandedParents = next.expandedParents;
  anchorOn(personId);
  refreshTree3D().then(() =>
    tree3d?.focusPerson(personId, { gentle: true }));
  updateDetailsToggleButtons(personId);
}
function toggleParents(personId) {
  materialiseExpansion();
  const next = toggleParentsSet(personId, currentGraph(),
                                state.expanded, state.expandedParents);
  state.expanded = next.expandedChildren;
  state.expandedParents = next.expandedParents;
  anchorOn(personId);
  refreshTree3D().then(() =>
    tree3d?.focusPerson(personId, { gentle: true }));
  updateDetailsToggleButtons(personId);
}

// Node gestures (see interaction.js for the pure state logic):
//   click -> select/focus only; double-click -> Details;
//   right-click / long-press -> context menu (children/parents/details);
//   empty click / Esc -> deselect.
let toastTimer = null;
function treeToast(text) {
  const toast = $("treeToast");
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2200);
}

function applyInteraction(event) {
  const graph = currentGraph();
  const personId = event.personId ?? state.selectedPersonId;
  const result = nodeInteraction(
    { selectedId: state.selectedPersonId, detailsOpen: state.detailsOpen },
    { ...event,
      hasChildren: Boolean(personId &&
        (graph.childrenOf.get(personId) || []).length),
      hasParents: Boolean(personId &&
        (graph.parentsOf.get(personId) || []).length) });
  state.selectedPersonId = result.state.selectedId;
  state.detailsOpen = result.state.detailsOpen;
  for (const action of result.actions) {
    if (action === "select") renderTree(); // move the highlight ring
    else if (action === "deselect") renderTree();
    else if (action === "open-details" && state.selectedPersonId) {
      if ($("personDetails").hidden ||
          state.detailsPersonId !== state.selectedPersonId) {
        openPersonDetails(state.selectedPersonId);
      } else {
        updateDetailsToggleButtons(state.selectedPersonId);
      }
    } else if (action === "close-details") {
      state.detailsPersonId = null;
      $("personDetails").hidden = true;
    } else if (action === "open-menu") {
      openNodeMenu(event.x, event.y);
    } else if (action === "close-menu") {
      $("nodeMenu").hidden = true;
    } else if (action === "toggle-children") {
      toggleChildren(state.selectedPersonId);
    } else if (action === "toggle-parents") {
      toggleParents(state.selectedPersonId);
    } else if (action === "hint-no-children") {
      treeToast(t("tree.noChildren"));
    } else if (action === "hint-no-parents") {
      treeToast(t("tree.noParents"));
    } else if (action === "focus-gentle") {
      tree3d?.focusPerson(state.selectedPersonId, { gentle: true });
    } else if (action === "focus") {
      tree3d?.focusPerson(state.selectedPersonId);
    }
  }
  return result;
}

function handleNodeGesture({ type, personId, x, y }) {
  applyInteraction({ type, personId, x, y });
}

// Context menu for a node (right-click / long-press): explicit options
// for children, parents, and details — gestures are never the only way.
function openNodeMenu(x = innerWidth / 2, y = innerHeight / 2) {
  const personId = state.selectedPersonId;
  if (!personId) return;
  const labels = detailsToggleLabels(personId);
  const kidsBtn = $("menuChildren");
  const parentsBtn = $("menuParents");
  kidsBtn.textContent = labels.children;
  kidsBtn.disabled = labels.childrenDisabled;
  parentsBtn.textContent = labels.parents;
  parentsBtn.disabled = labels.parentsDisabled;
  const menu = $("nodeMenu");
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - rect.height - 8)}px`;
}

document.addEventListener("click", (e) => {
  if (!$("nodeMenu").hidden && !$("nodeMenu").contains(e.target)) {
    $("nodeMenu").hidden = true;
  }
});
$("menuChildren").addEventListener("click", () =>
  applyInteraction({ type: "menu-children" }));
$("menuParents").addEventListener("click", () =>
  applyInteraction({ type: "menu-parents" }));
$("menuDetails").addEventListener("click", () =>
  applyInteraction({ type: "menu-details" }));

function deselectPerson() {
  applyInteraction({ type: "escape" });
}

// Labels/state for the explicit children/parents buttons in Details,
// so the gestures are never the only way. Updated in place after a
// toggle so an open edit form is not wiped by a re-render.
function detailsToggleLabels(personId) {
  const graph = currentGraph();
  const kids = graph.childrenOf.get(personId) || [];
  const parents = graph.parentsOf.get(personId) || [];
  const kidsShown = state.expandAll || state.expanded.has(personId) ||
    (graph.spousesOf.get(personId) || [])
      .some((id) => state.expanded.has(id)) ||
    kids.some((id) => state.expandedParents.has(id));
  const parentsShown = state.expandAll ||
    state.expandedParents.has(personId) ||
    parents.some((parent) => state.expanded.has(parent) ||
      (graph.childrenOf.get(parent) || [])
        .some((id) => state.expandedParents.has(id)));
  return {
    children: !kids.length ? t("details.noChildren")
      : t(kidsShown ? "details.hideChildren" : "details.showChildren",
          { count: kids.length }),
    childrenDisabled: !kids.length,
    parents: !parents.length ? t("details.noParents")
      : t(parentsShown ? "details.hideParents" : "details.showParents",
          { count: parents.length }),
    parentsDisabled: !parents.length,
  };
}
function updateDetailsToggleButtons(personId) {
  const kidsBtn = $("detailsToggleChildren");
  const parentsBtn = $("detailsToggleParents");
  if (!kidsBtn || !parentsBtn ||
      state.selectedPersonId !== personId) return;
  const labels = detailsToggleLabels(personId);
  kidsBtn.textContent = labels.children;
  kidsBtn.disabled = labels.childrenDisabled;
  parentsBtn.textContent = labels.parents;
  parentsBtn.disabled = labels.parentsDisabled;
}

function initials(person) {
  return `${(person.first_name || "?")[0]}${(person.last_name || "")[0] || ""}`
    .toUpperCase();
}
function avatarHtml(person, cls = "avatar") {
  const url = photoUrlFor(person);
  return url
    ? `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" />`
    : `<span class="${cls} avatar-initials" aria-hidden="true">${esc(initials(person))}</span>`;
}

function openPersonDetails(personId) {
  const graph = currentGraph();
  const person = graph.byId.get(personId);
  if (!person) return;
  state.selectedPersonId = personId;
  state.detailsOpen = true;
  state.detailsPersonId = personId;
  const editable = canEditCurrentTree();
  const toggleLabels = detailsToggleLabels(personId);
  const approverId = approverFor(person);
  const years = [person.birth_date?.slice(0, 4),
                 person.death_date?.slice(0, 4)]
    .filter(Boolean).join(" – ");
  const row = (label, value) => value
    ? `<dt>${label}</dt><dd>${esc(value)}</dd>` : "";
  const url = photoUrlFor(person);
  const relSection = (title, kind, ids) => `
    <div class="rel-block">
      <h4>${title}</h4>
      ${ids.length ? ids.map((id) => {
        const rel = graph.byId.get(id);
        if (!rel) return "";
        return `<div class="rel-row">
          <button type="button" class="details-rel" data-fly="${rel.id}">
            ${avatarHtml(rel)}<span>${esc(fullName(rel))}</span></button>
          ${editable ? `<button type="button" class="small danger"
              data-unlink="${kind}:${rel.id}"
              title="${esc(t("details.unlinkTitle"))}">${esc(t("details.unlink"))}</button>` : ""}
        </div>`;
      }).join("") : `<p class="muted small">${esc(t("details.noneInTree"))}</p>`}
      ${editable ? `
        <div class="rel-picker">
          <input id="relSearch-${kind}" data-rel-picker="${kind}"
                 placeholder="${esc(t("details.searchOrAdd"))}"
                 autocomplete="off" role="combobox" aria-expanded="false"
                 aria-controls="relMenu-${kind}" />
          <div id="relMenu-${kind}" class="rel-menu" role="listbox" hidden></div>
        </div>` : ""}
    </div>`;

  // The connection definition, anchored on this person: which persona
  // in which tree they are joined to, and that the families merge here.
  const personConnections = connectionsForPerson(
    state.connections, person._mergedPersonIds || [personId]);
  const sourceTree = state.trees.find((t) => t.id === person.tree_id);
  const linkedProfile = person.linked_user_id &&
      person.linked_user_id !== state.user?.id
    ? state.profilesById[person.linked_user_id] : null;
  const connectionSection = `
    ${linkedProfile ? `<p class="conflict-note">${esc(t(
      "conn.connectedUser", { username: linkedProfile.username }))}</p>` : ""}
    ${person.tree_id !== state.currentTree?.id && sourceTree
      ? `<p class="conflict-note">${esc(t("conn.fromTree",
          { tree: sourceTree.name }))}</p>` : ""}
    ${personConnections.map((c) => {
      const otherTreeId = c.tree_a_id === person.tree_id
        ? c.tree_b_id : c.tree_a_id;
      const otherTree = state.trees.find((t) => t.id === otherTreeId);
      return `<div class="invite-block">
        <h4>${esc(t("conn.definitionTitle"))}</h4>
        <p class="small">${esc(t(
          c.relationship_type === "same_person"
            ? "conn.definitionSame" : "conn.definitionOther", {
            personA: c.person_a_name, treeA: c.tree_a_name,
            personB: c.person_b_name, treeB: c.tree_b_name,
            relationship: relLabel(c.relationship_type) }))}</p>
        ${c.relationship_detail
          ? `<p class="small muted">${esc(c.relationship_detail)}</p>` : ""}
        ${otherTree ? `<button type="button" class="small"
            data-open-tree="${otherTree.id}">${esc(t("conn.openTree",
            { tree: otherTree.name }))}</button>` : ""}
      </div>`;
    }).join("")}`;
  const pendingInvite = state.invitations.find((i) =>
    i.person_id === personId && i.tree_id === state.currentTree?.id &&
    effectiveInviteStatus(i) === "pending");
  const inviteSection = !isOwnCurrentTree() ||
      person.tree_id !== state.currentTree?.id ? "" : `
    <div class="invite-block">
      <h4>${esc(t("invite.title", { name: fullName(person) }))}</h4>
      ${pendingInvite && !person.linked_user_id
        ? `<p class="conflict-note">${esc(t("invite.pendingExists",
            { name: fullName(person), email: pendingInvite.email }))}</p>`
        : ""}
      ${!isLive
        ? `<p class="muted small">${esc(t("invite.demoNote"))}</p>`
        : person.linked_user_id
          ? (person.linked_user_id === state.user?.id ? ""
            : `<p class="muted small">${esc(t("invite.alreadyLinked"))}</p>`)
          : `<p class="muted small">${esc(t("invite.intro"))}</p>
             <form id="inviteForm" class="invite-form">
               <input id="inviteEmail" type="email" required
                 placeholder="${esc(t("invite.emailPlaceholder"))}"
                 value="${esc(person.email || "")}" autocomplete="email" />
               <button class="primary" type="submit" id="inviteSendBtn">
                 ${esc(t("invite.send"))}</button>
             </form>
             <div id="inviteResult" class="invite-result" role="status"></div>`}
    </div>`;

  $("personDetailsBody").innerHTML = `
    ${url ? `<img class="details-photo" src="${esc(url)}" alt="" />`
          : `<div class="details-photo details-initials">${esc(initials(person))}</div>`}
    <h2>${esc(fullName(person))}</h2>
    ${years ? `<p class="details-years">${esc(years)}</p>` : ""}
    ${person.linked_user_id === state.user?.id
      ? `<p class="details-years you-badge">${esc(t("me.thisIsYou"))}</p>`
      : isOwnCurrentTree()
        ? `<button type="button" class="primary details-me"
             data-set-me="${person.id}">${esc(t("me.thisIsMeStar"))}</button>` : ""}
    ${approverId ? `<p class="conflict-note">${esc(t("details.conflict",
        { approver: approverLabel(approverId) }))}</p>` : ""}
    ${!isLive && editable ? `<p class="muted small">${esc(t("details.demoNote"))}</p>` : ""}
    <div class="row details-toggle-row">
      <button type="button" id="detailsToggleChildren"
        ${toggleLabels.childrenDisabled ? "disabled" : ""}>
        ${esc(toggleLabels.children)}</button>
      <button type="button" id="detailsToggleParents"
        ${toggleLabels.parentsDisabled ? "disabled" : ""}>
        ${esc(toggleLabels.parents)}</button>
    </div>
    <p class="muted small">${esc(t("details.tip",
        { name: fullName(person) }))}</p>
    <dl class="details-rows">
      ${row(t("details.born"), [formatDate(person.birth_date),
        person.birth_place].filter(Boolean).join(" · "))}
      ${row(t("details.died"), [formatDate(person.death_date),
        person.death_place].filter(Boolean).join(" · "))}
      ${row(t("details.gender"),
        person.gender ? genderLabel(person.gender) : "")}
      ${row(t("details.maidenName"), person.maiden_name)}
      ${row(t("details.generation"),
        person.generation ? formatNumber(person.generation) : "")}
      ${row(t("details.phone"), person.phone)}
      ${row(t("details.email"), person.email)}
      ${row(t("details.notes"), person.notes)}
    </dl>
    ${editable ? `
    <div class="details-actions">
      <div class="row">
        <button type="button" id="detailsEditBtn">${esc(t("details.editInfo"))}</button>
        <button type="button" class="danger" id="detailsDeleteBtn">
          ${esc(t("details.deletePerson"))}</button>
      </div>
      <label class="small">${esc(person.photo_path ? t("details.replacePhoto") : t("details.addPhoto"))}
        <input id="detailsPhotoFile" type="file" accept="image/*" /></label>
      <div class="row">
        <button type="button" id="detailsPhotoBtn">
          ${esc(person.photo_path ? t("details.uploadNewPhoto") : t("details.uploadPhoto"))}</button>
        ${person.photo_path
          ? `<button type="button" class="danger" id="detailsPhotoRemoveBtn">
               ${esc(t("details.removePhoto"))}</button>` : ""}
      </div>
    </div>
    <form id="detailsEditForm" class="edit-form" hidden>
      <h4>${esc(t("details.editTitle", { name: fullName(person) }))}</h4>
      <label>${esc(t("details.firstName"))} <input id="eFirst" required
        value="${esc(person.first_name)}" /></label>
      <label>${esc(t("details.lastName"))} <input id="eLast"
        value="${esc(person.last_name || "")}" /></label>
      <label>${esc(t("details.maidenName"))} <input id="eMaiden"
        value="${esc(person.maiden_name || "")}" /></label>
      <label>${esc(t("details.gender"))}
        <select id="eGender">
          <option value="">—</option>
          ${["female", "male", "other", "unknown"].map((g) =>
            `<option value="${g}" ${person.gender === g ? "selected" : ""}>
               ${esc(genderLabel(g))}</option>`).join("")}
        </select></label>
      <label>${esc(t("details.born"))} <input id="eBirth" type="date"
        value="${esc(person.birth_date || "")}" /></label>
      <label>${esc(t("details.birthPlace"))} <input id="eBirthPlace"
        value="${esc(person.birth_place || "")}" /></label>
      <label class="check"><input type="checkbox" id="eLiving"
        ${person.is_living ? "checked" : ""} /> ${esc(t("details.living"))}</label>
      <label>${esc(t("details.died"))} <input id="eDeath" type="date"
        value="${esc(person.death_date || "")}" /></label>
      <label>${esc(t("details.deathPlace"))} <input id="eDeathPlace"
        value="${esc(person.death_place || "")}" /></label>
      <label>${esc(t("details.phone"))} <input id="ePhone" value="${esc(person.phone || "")}" /></label>
      <label>${esc(t("details.email"))} <input id="eEmail" type="email"
        value="${esc(person.email || "")}" /></label>
      <label>${esc(t("details.generation"))} <input id="eGeneration" type="number" min="1" max="99"
        value="${esc(person.generation ?? "")}" /></label>
      <label>${esc(t("details.notes"))} <textarea id="eNotes" rows="3">${esc(person.notes || "")}</textarea></label>
      <p class="message" id="detailsEditMessage" role="status"></p>
      <div class="row">
        <button class="primary" type="submit">
          ${esc(approverId ? t("details.sendForApproval")
                           : t("details.saveChanges"))}</button>
        <button type="button" id="detailsEditCancel">${esc(t("details.cancel"))}</button>
      </div>
    </form>` : ""}
    ${connectionSection}
    ${inviteSection}
    ${relSection(t("details.parents"), "parent", graph.parentsOf.get(personId) || [])}
    ${relSection(t("details.spousePartner"), "spouse", graph.spousesOf.get(personId) || [])}
    ${relSection(t("details.children"), "child", graph.childrenOf.get(personId) || [])}`;
  $("personDetails").hidden = false;

  $("detailsToggleChildren").addEventListener("click", () =>
    applyInteraction({ type: "key-children" }));
  $("detailsToggleParents").addEventListener("click", () =>
    applyInteraction({ type: "key-parents",
                       personId: state.selectedPersonId }));
  document.querySelectorAll("[data-fly]").forEach((b) =>
    b.addEventListener("click", () => flyToPerson(b.dataset.fly)));
  document.querySelector("[data-set-me]")?.addEventListener("click",
    async (e) => {
      await setMe(e.currentTarget.dataset.setMe);
      openPersonDetails(personId);
    });
  if (!editable) return;

  const guard = (fn) => async (e) => {
    try { await fn(e); } catch (err) {
      appSay(err.message, true);
      treeToast(err.message); // appMessage sits behind this panel
    }
  };

  $("inviteForm")?.addEventListener("submit", guard(async (e) => {
    e.preventDefault();
    await sendInvitation(person, $("inviteEmail").value);
  }));

  $("detailsEditBtn").addEventListener("click", () => {
    $("detailsEditForm").hidden = !$("detailsEditForm").hidden;
  });
  $("detailsEditCancel").addEventListener("click", () => {
    $("detailsEditForm").hidden = true;
  });
  $("eDeath").addEventListener("change", () => {
    if ($("eDeath").value) $("eLiving").checked = false;
  });
  $("detailsEditForm").addEventListener("submit", guard(async (e) => {
    e.preventDefault();
    const { ok, errors, values } = validatePersonEdit({
      first_name: $("eFirst").value, last_name: $("eLast").value,
      maiden_name: $("eMaiden").value, gender: $("eGender").value,
      birth_date: $("eBirth").value, birth_place: $("eBirthPlace").value,
      death_date: $("eDeath").value, death_place: $("eDeathPlace").value,
      is_living: $("eLiving").checked, phone: $("ePhone").value,
      email: $("eEmail").value, notes: $("eNotes").value,
      generation: $("eGeneration").value,
    }, t);
    if (!ok) return say("detailsEditMessage", errors.join(" "), true);
    const fields = diffPerson(person, values);
    if (!Object.keys(fields).length) {
      return say("detailsEditMessage", t("details.nothingChanged"));
    }
    const result = await submitPersonChange({
      person, changeType: "update_person", payload: { fields },
      direct: () => directUpdatePerson(person, fields),
    });
    if (result === "applied") appSay(t("details.saved"));
    await refreshAndReopen(personId);
  }));

  $("detailsPhotoBtn").addEventListener("click", guard(async () => {
    const file = $("detailsPhotoFile").files?.[0];
    if (!file) return appSay(t("details.choosePhotoFirst"), true);
    if (!file.type.startsWith("image/")) {
      return appSay(t("details.notImage"), true);
    }
    await submitPhotoChange(person, file);
    await refreshAndReopen(personId);
  }));
  $("detailsPhotoRemoveBtn")?.addEventListener("click", guard(async () => {
    if (!confirm(t("details.confirmRemovePhoto", { name: fullName(person) }))) return;
    await submitRemovePhoto(person);
    await refreshAndReopen(personId);
  }));

  $("detailsDeleteBtn").addEventListener("click", guard(async () => {
    if (person.linked_user_id === state.user.id) {
      return appSay(t("details.deleteMeGuard"), true);
    }
    if (!confirm(t("details.confirmDelete",
        { name: fullName(person) }))) return;
    // Deleting also unlinks relatives; if any of them is shared, the
    // deletion needs that user's approval (server derives approver).
    const relativeIds = [
      ...(graph.parentsOf.get(personId) || []),
      ...(graph.childrenOf.get(personId) || []),
      ...(graph.spousesOf.get(personId) || []),
    ];
    const sharedRelative = relativeIds
      .map((id) => graph.byId.get(id))
      .find((rel) => rel && approverFor(rel));
    if (!approverId && sharedRelative && isLive) {
      await createChangeRequest({
        anchor: person, changeType: "delete_person", payload: {},
      });
      appSay(t("details.deleteUnlinksShared", {
        name: fullName(person), relative: fullName(sharedRelative),
        approver: approverLabel(approverFor(sharedRelative)) }));
      await refreshAndReopen(personId);
      return;
    }
    const result = await submitPersonChange({
      person, changeType: "delete_person",
      direct: () => directDeletePerson(person),
    });
    if (result === "applied") {
      appSay(t("details.deleted", { name: fullName(person) }));
      state.selectedPersonId = null;
      state.detailsOpen = false;
      state.detailsPersonId = null;
      $("personDetails").hidden = true;
      await refresh();
    } else {
      await refreshAndReopen(personId);
    }
  }));

  const checkLink = (kind, related) => {
    if (related.id === personId) throw new Error(t("details.pickDifferent"));
    if (kind === "parent" &&
        wouldCreateCycle(state.parentChild, related.id, personId)) {
      throw new Error(t("details.cycle"));
    }
    if (kind === "child" &&
        wouldCreateCycle(state.parentChild, personId, related.id)) {
      throw new Error(t("details.cycle"));
    }
    const existing = kind === "parent"
      ? (graph.parentsOf.get(personId) || []).includes(related.id)
      : kind === "child"
        ? (graph.childrenOf.get(personId) || []).includes(related.id)
        : (graph.spousesOf.get(personId) || []).includes(related.id);
    if (existing) throw new Error(t("details.linkExists"));
  };
  const afterLink = async (kind, result) => {
    if (result === "applied") {
      appSay(t("details.linkAdded"));
      treeToast(t("details.linkAdded"));
      if (kind === "child") state.expanded.add(personId);
      if (kind === "parent") state.expandedParents.add(personId);
    }
    await refreshAndReopen(personId);
  };

  document.querySelectorAll("[data-open-tree]").forEach((b) =>
    b.addEventListener("click", async () => {
      const tree = state.trees.find((t) => t.id === b.dataset.openTree);
      if (!tree) return;
      state.currentTree = tree;
      await loadTreeData();
      renderAll();
      const merged = state.persons.find((p) =>
        (p._mergedPersonIds || [p.id]).includes(personId));
      if (merged) openPersonDetails(merged.id);
    }));

  document.querySelectorAll("[data-unlink]").forEach((b) =>
    b.addEventListener("click", guard(async () => {
      const [kind, relatedId] = b.dataset.unlink.split(":");
      const related = graph.byId.get(relatedId);
      if (!related) return;
      if (!confirm(t("details.confirmUnlink", {
          name: fullName(person), related: fullName(related) }))) return;
      const result = await submitRelationshipChange(
        `remove_${kind}`, person, related);
      if (result === "applied") appSay(t("details.linkRemoved"));
      await refreshAndReopen(personId);
    })));

  // Unified relation picker: one search box per section. The first
  // entry is always "add new" (name pre-filled from what was typed,
  // last word as surname); existing matches follow, click to link.
  // Not guard()-wrapped: guard forwards only the event argument,
  // which would drop `related` and fail the link silently.
  const linkExisting = async (kind, related) => {
    try {
      checkLink(kind, related);
      const result = await submitRelationshipChange(
        `add_${kind}`, person, related);
      await afterLink(kind, result);
    } catch (err) {
      appSay(err.message, true);
      treeToast(err.message);
    }
  };

  const openNewPerson = (kind, typed) => {
    const { firstName, lastName } = splitFullName(typed);
    $("npFirst").value = firstName;
    $("npLast").value = lastName;
    $("npGender").value = "";
    $("npBirth").value = "";
    $("npLiving").checked = true;
    $("newPersonSummary").textContent = t(
      kind === "child" ? "newPerson.asChild"
        : kind === "parent" ? "newPerson.asParent" : "newPerson.asSpouse",
      { name: fullName(person) });
    newPersonExcludeId = personId;
    $("newPersonMessage").textContent = "";
    updateNewPersonDuplicate();
    newPersonSubmit = async (details) => {
      const related = await createPersonInline(
        details.firstName, details.lastName, details);
      const result = await submitRelationshipChange(
        `add_${kind}`, person, related);
      if (result === "requested") {
        appSay(t("details.createdLinkWaits",
          { name: fullName(related) }));
        treeToast(t("details.createdLinkWaits",
          { name: fullName(related) }));
      }
      await afterLink(kind, result);
    };
    $("newPersonDialog").showModal();
    $("npFirst").focus();
    $("npFirst").select();
  };

  document.querySelectorAll("[data-rel-picker]").forEach((input) => {
    const kind = input.dataset.relPicker;
    const menu = $(`relMenu-${kind}`);
    let items = [];      // [{type:"new"} | {type:"person", person}]
    let active = 0;
    let userMoved = false;

    const close = () => {
      menu.hidden = true;
      input.setAttribute("aria-expanded", "false");
    };
    const choose = (item) => {
      if (!item) return;
      close();
      if (item.type === "new") openNewPerson(kind, input.value);
      else linkExisting(kind, item.person);
    };
    const render = () => {
      const typed = input.value.trim();
      const matches = searchPersons(state.persons, typed,
                                    { excludeId: personId });
      items = [{ type: "new" },
               ...matches.map((p) => ({ type: "person", person: p }))];
      if (!userMoved) {
        // Enter should link an exact existing match, not duplicate it;
        // otherwise the pinned "add new" entry is the default.
        const exact = matches.findIndex(
          (p) => foldName(fullName(p)) === foldName(typed));
        active = exact >= 0 ? exact + 1 : 0;
      }
      active = Math.min(active, items.length - 1);
      menu.innerHTML = items.map((item, i) => item.type === "new"
        ? `<button type="button" role="option" data-rel-item="${i}"
             class="rel-item rel-item-new${i === active ? " active" : ""}">
             <span class="rel-plus" aria-hidden="true">＋</span>
             <span>${esc(typed
               ? t("details.addNewNamed", { name: typed })
               : t("details.addNewPerson"))}</span></button>`
        : `<button type="button" role="option" data-rel-item="${i}"
             class="rel-item${i === active ? " active" : ""}">
             ${avatarHtml(item.person, "avatar avatar-small")}
             <span>${esc(personOptionLabel(item.person))}</span></button>`
      ).join("") + (typed && !matches.length
        ? `<p class="rel-nomatch">${esc(t("details.noMatchNew"))}</p>` : "");
      menu.hidden = false;
      input.setAttribute("aria-expanded", "true");
      menu.querySelectorAll("[data-rel-item]").forEach((b) =>
        // mousedown, not click: fires before the input's blur closes us
        b.addEventListener("mousedown", (e) => {
          e.preventDefault();
          choose(items[Number(b.dataset.relItem)]);
        }));
    };

    input.addEventListener("focus", () => { userMoved = false; render(); });
    input.addEventListener("input", () => { userMoved = false; render(); });
    input.addEventListener("blur", close);
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (menu.hidden) { render(); return; }
        userMoved = true;
        active = (active + (e.key === "ArrowDown" ? 1 : -1) +
                  items.length) % items.length;
        render();
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (menu.hidden) render();
        else choose(items[active]);
      } else if (e.key === "Escape" && !menu.hidden) {
        e.stopPropagation(); // don't also deselect / close details
        close();
      }
    });
  });
}


async function flyToPerson(personId) {
  // Make sure the person is visible: reveal the path from the focus
  // person (me / root) to them through parents, children and spouses.
  const graph = currentGraph();
  const revealed = revealExpansion(focusPersonId(graph), personId, graph,
                                   state.expanded, state.expandedParents);
  if (revealed && !state.expandAll) {
    state.expanded = revealed.expandedChildren;
    state.expandedParents = revealed.expandedParents;
  } else if (!revealed) {
    state.expandAll = true; // disconnected branch: show everything
  }
  state.selectedPersonId = personId;
  if (state.activeView !== "tree") {
    document.querySelector('[data-view="tree"]')?.click();
  }
  await refreshTree3D(personId);
  openPersonDetails(personId);
}

async function searchPerson() {
  if (!$("treeSearch").value.trim()) return;
  const match = findPersonByLabel($("treeSearch").value);
  if (!match) {
    say("treeNotice", t("tree.nobodyMatching", { query: $("treeSearch").value }), true);
    return;
  }
  say("treeNotice", "");
  await flyToPerson(match.id);
}

// ---------------------------------------------------------------------------
// Person editing + change-approval requests.
// Edits to a purely local persona apply immediately. Edits to a persona
// shared with another user (linked to their account, or connected to
// their tree) become a change request for that user to approve — the
// database guard triggers enforce the same rule for direct API writes.
// ---------------------------------------------------------------------------
const canEditCurrentTree = () =>
  Boolean(state.currentTree && state.user &&
          (state.currentTree.owner_id === state.user.id ||
           ["owner", "editor"].includes(state.currentTree.my_role)));

function approverFor(person) {
  if (!isLive || !person) return null; // demo: edits apply locally
  const treeOwners = Object.fromEntries(
    state.trees.map((t) => [t.id, t.owner_id]));
  const detected = detectApprover({
    person, currentUserId: state.user.id,
    connections: state.connections,
    connectionRequests: state.requests, treeOwners,
  });
  if (detected) return detected;
  // A person merged in from a connected tree belongs to that tree's
  // owner: edits go to them for approval, never direct writes.
  const owner = treeOwners[person.tree_id];
  return owner && owner !== state.user.id ? owner : null;
}
const usernameFor = (userId) =>
  state.profilesById[userId]?.username || null;
const approverLabel = (userId) => {
  const username = usernameFor(userId);
  return username ? `@${username}` : t("change.anotherUser");
};

async function createChangeRequest({ anchor, changeType, payload, related }) {
  const summary = buildChangeSummary({
    changeType, personName: fullName(anchor), payload,
    relatedName: related ? fullName(related) : "",
    requesterUsername: state.profile?.username || "",
  });
  const { error } = await supabase.rpc("create_change_request", {
    p_tree_id: anchor.tree_id, p_person_id: anchor.id,
    p_change_type: changeType, p_payload: payload,
  });
  if (error) {
    if (error.code === "PGRST202" ||
        /create_change_request|schema cache|not find/i.test(error.message || "")) {
      throw new Error(t("change.notSetUp"));
    }
    throw error;
  }
  return summary;
}

// Apply now if local, else send for approval. Returns "applied"|"requested".
async function submitPersonChange({ person, changeType, payload = {},
                                    related = null, direct }) {
  const approverId = approverFor(person);
  if (!approverId) {
    await direct();
    return "applied";
  }
  await createChangeRequest({ anchor: person, changeType, payload, related });
  appSay(t("change.sentForApproval",
    { approver: approverLabel(approverId) }));
  return "requested";
}

async function refreshAndReopen(personId) {
  await refresh();
  if (personId && state.persons.some((p) => p.id === personId)) {
    openPersonDetails(personId);
  } else if (personId) {
    if (state.selectedPersonId === personId) {
      state.selectedPersonId = null;
      state.detailsOpen = false;
      state.detailsPersonId = null;
    }
    $("personDetails").hidden = true;
  }
}

// --- direct writes ---------------------------------------------------------
async function directUpdatePerson(person, fields) {
  if (!isLive) {
    Object.assign(demo.persons.find((p) => p.id === person.id), fields);
    demoSave(demo);
    return;
  }
  const { error } = await supabase.from("persons").update(fields)
    .eq("id", person.id).eq("tree_id", person.tree_id);
  if (error) throw error;
}

async function directDeletePerson(person) {
  if (!isLive) {
    demo.persons = demo.persons.filter((p) => p.id !== person.id);
    demo.parentChild = demo.parentChild.filter(
      (r) => r.parent_id !== person.id && r.child_id !== person.id);
    demo.partnerships = demo.partnerships.filter(
      (r) => r.person_a_id !== person.id && r.person_b_id !== person.id);
    for (const t of demo.trees) {
      if (t.root_person_id === person.id) t.root_person_id = null;
    }
    demoSave(demo);
    return;
  }
  const { error } = await supabase.from("persons").delete()
    .eq("id", person.id).eq("tree_id", person.tree_id);
  if (error) throw error;
  if (person.photo_path) {
    await supabase.storage.from("person-photos")
      .remove([person.photo_path]).catch(() => {});
  }
}

// changeType is from the subject's perspective: add_parent means
// "related becomes subject's parent", etc.
async function directRelationship(changeType, subject, related) {
  const treeId = state.currentTree.id;
  const adding = changeType.startsWith("add_");
  if (changeType.endsWith("_spouse")) {
    const [a, b] = [subject.id, related.id].sort();
    if (!isLive) {
      if (adding) {
        if (!demo.partnerships.some((r) => r.tree_id === treeId &&
            r.person_a_id === a && r.person_b_id === b)) {
          demo.partnerships.push({ id: crypto.randomUUID(), tree_id: treeId,
            person_a_id: a, person_b_id: b, status: "married" });
        }
      } else {
        demo.partnerships = demo.partnerships.filter((r) =>
          !(r.tree_id === treeId && r.person_a_id === a && r.person_b_id === b));
      }
      demoSave(demo);
      return;
    }
    const query = adding
      ? supabase.from("partnerships").insert({
          tree_id: treeId, person_a_id: a, person_b_id: b,
          created_by: state.user.id })
      : supabase.from("partnerships").delete()
          .eq("tree_id", treeId).eq("person_a_id", a).eq("person_b_id", b);
    const { error } = await query;
    if (error) throw error;
    return;
  }
  const parentId = changeType.endsWith("_parent") ? related.id : subject.id;
  const childId = changeType.endsWith("_parent") ? subject.id : related.id;
  if (!isLive) {
    if (adding) {
      if (!demo.parentChild.some((r) => r.tree_id === treeId &&
          r.parent_id === parentId && r.child_id === childId)) {
        demo.parentChild.push({ tree_id: treeId,
          parent_id: parentId, child_id: childId });
      }
    } else {
      demo.parentChild = demo.parentChild.filter((r) =>
        !(r.tree_id === treeId && r.parent_id === parentId &&
          r.child_id === childId));
    }
    demoSave(demo);
    return;
  }
  const query = adding
    ? supabase.from("parent_child").insert({
        tree_id: treeId, parent_id: parentId, child_id: childId,
        created_by: state.user.id })
    : supabase.from("parent_child").delete()
        .eq("tree_id", treeId).eq("parent_id", parentId)
        .eq("child_id", childId);
  const { error } = await query;
  if (error) throw error;
}

// Relationship change with conflict routing (either side may be shared).
async function submitRelationshipChange(changeType, subject, related) {
  const plan = planRelationshipChange({
    changeType, subject, related, approverOf: approverFor,
  });
  if (!plan.conflict) {
    await directRelationship(changeType, subject, related);
    return "applied";
  }
  const anchor = plan.anchorPersonId === subject.id ? subject : related;
  const other = anchor.id === subject.id ? related : subject;
  await createChangeRequest({
    anchor, changeType: plan.changeType,
    payload: { related_person_id: other.id }, related: other,
  });
  appSay(t("change.involvesSent",
    { approver: approverLabel(plan.approverId) }));
  treeToast(t("change.involvesSent",
    { approver: approverLabel(plan.approverId) }));
  return "requested";
}

async function createPersonInline(firstName, lastName, extra = {}) {
  const treeId = state.currentTree.id;
  if (!isLive) {
    const person = { id: crypto.randomUUID(), tree_id: treeId,
      first_name: firstName, last_name: lastName, maiden_name: "",
      birth_date: extra.birthDate || null, birth_place: "",
      death_date: null, death_place: "",
      is_living: extra.isLiving !== false, phone: "", email: "",
      generation: null, gender: extra.gender || null, notes: "",
      photo_path: null, photo_data: null, linked_user_id: null };
    demo.persons.push(person);
    demoSave(demo);
    return person;
  }
  const { data, error } = await supabase.from("persons").insert({
    tree_id: treeId, created_by: state.user.id,
    first_name: firstName, last_name: lastName,
    gender: extra.gender || null,
    birth_date: extra.birthDate || null,
    is_living: extra.isLiving !== false,
  }).select("*").single();
  if (error) throw error;
  return data;
}

// --- photo -----------------------------------------------------------------
async function uploadPersonPhoto(person, file) {
  if (!isLive) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const target = demo.persons.find((p) => p.id === person.id);
    if (target) { target.photo_data = dataUrl; target.photo_path = "demo"; }
    demoSave(demo);
    return "demo";
  }
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "-");
  const path = `${state.currentTree.id}/${person.id}/` +
    `${Date.now()}-${safeName}`;
  const { error } = await supabase.storage.from("person-photos")
    .upload(path, file, { upsert: true, contentType: file.type });
  if (error) throw error;
  return path;
}

async function submitPhotoChange(person, file) {
  const approverId = approverFor(person);
  const oldPath = person.photo_path;
  const path = await uploadPersonPhoto(person, file);
  if (!approverId) {
    if (isLive) {
      await directUpdatePerson(person, { photo_path: path });
      if (oldPath && oldPath !== path) {
        await supabase.storage.from("person-photos")
          .remove([oldPath]).catch(() => {});
      }
    }
    appSay(t("change.photoUpdated"));
    return "applied";
  }
  try {
    await createChangeRequest({ anchor: person, changeType: "set_photo",
      payload: { photo_path: path } });
  } catch (e) {
    await supabase.storage.from("person-photos").remove([path])
      .catch(() => {});
    throw e;
  }
  appSay(t("change.photoSent",
    { approver: approverLabel(approverId) }));
  return "requested";
}

async function submitRemovePhoto(person) {
  const result = await submitPersonChange({
    person, changeType: "remove_photo",
    direct: async () => {
      if (!isLive) {
        const target = demo.persons.find((p) => p.id === person.id);
        if (target) { target.photo_data = null; target.photo_path = null; }
        demoSave(demo);
        return;
      }
      await directUpdatePerson(person, { photo_path: null });
      if (person.photo_path) {
        await supabase.storage.from("person-photos")
          .remove([person.photo_path]).catch(() => {});
      }
    },
  });
  if (result === "applied") appSay(t("change.photoRemoved"));
  return result;
}

// --- email invitations -------------------------------------------------------
// Click a node -> Details -> invite by email. Primary path is the
// `invite` Edge Function (creates the invitation + emails the link).
// If it isn't deployed yet, fall back to the create_invitation RPC and
// show a copyable accept link + mailto. The raw token exists only in
// that link; the database stores its hash.
async function sendInvitation(person, rawEmail) {
  const email = validateEmail(rawEmail);
  const resultBox = $("inviteResult");
  if (!email) {
    resultBox.innerHTML =
      `<p class="message error">${esc(t("invite.invalidEmail"))}</p>`;
    return;
  }
  // One live invitation per person: sending to a different email
  // cancels the pending link, so two accounts can't both join as
  // this person. Make the inviter confirm that replacement.
  const pending = state.invitations.find((i) =>
    i.person_id === person.id && i.tree_id === state.currentTree?.id &&
    effectiveInviteStatus(i) === "pending");
  if (pending && pending.email.toLowerCase() !== email &&
      !confirm(t("invite.confirmReplace", {
        name: fullName(person), oldEmail: pending.email,
        newEmail: email }))) {
    return;
  }
  const btn = $("inviteSendBtn");
  btn.disabled = true;
  btn.textContent = t("invite.sending");
  try {
    let outcome = null;
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const res = await fetch(`${config.supabaseUrl}/functions/v1/invite`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: config.supabaseAnonKey,
          Authorization: `Bearer ${sessionData.session?.access_token || ""}`,
        },
        body: JSON.stringify({
          tree_id: state.currentTree.id, person_id: person.id,
          email, language: getLanguage(),
        }),
      });
      if (res.status !== 404) {
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error(body?.error || t("invite.invalidEmail"));
        // A 200 alone proves nothing: a function left as Supabase's
        // default template answers {"message":"Hello undefined!"}
        // and creates no invitation. Only a response carrying an
        // accept link or a sent-email confirmation counts; anything
        // else falls through to the RPC below, which creates the
        // invitation directly and gives us a copyable link.
        if (hasUsableInviteOutcome(body, email,
            window.location.origin + window.location.pathname)) {
          outcome = body;
        }
      }
    } catch (e) {
      // A validation/owner error from the function is final; only a
      // network failure (function unreachable) falls through to the RPC.
      if (!(e instanceof TypeError)) throw e;
    }
    if (!outcome) {
      const { data, error } = await supabase.rpc("create_invitation", {
        p_tree_id: state.currentTree.id, p_person_id: person.id,
        p_email: email,
      });
      if (error) throw error;
      outcome = {
        email_sent: false, email,
        accept_url: buildAcceptUrl(
          window.location.origin + window.location.pathname, data.token),
      };
    }
    renderInviteResult(person, normalizeInviteOutcome(outcome, email,
      window.location.origin + window.location.pathname), email);
    // Refresh the Connections list without reopening Details (the
    // accept link above is shown only once).
    await loadRequestsAndConnections();
    renderConnections();
  } finally {
    btn.disabled = false;
    btn.textContent = t("invite.send");
  }
}

function renderInviteResult(person, rawOutcome, fallbackEmail = "") {
  const box = $("inviteResult");
  if (!box) return;
  // Never render undefineds from a drifted Edge Function response:
  // unwrap { data }, accept camelCase aliases, and fall back to the
  // email the user entered (see normalizeInviteOutcome).
  const outcome = normalizeInviteOutcome(rawOutcome, fallbackEmail,
    window.location.origin + window.location.pathname);
  if (outcome.email_sent) {
    box.innerHTML = `<p>${esc(t(
      outcome.email_method === "supabase_invite"
        ? "invite.emailSentSupabase" : "invite.emailSent",
      { email: outcome.email }))}</p>`;
    return;
  }
  if (!outcome.accept_url) {
    // Invitation exists but its one-time link never reached us; the
    // token can't be recovered (only its hash is stored), so the
    // only fix is revoke + resend. No empty input / copy buttons.
    box.innerHTML = `<p class="message error">${esc(t(
      "invite.linkMissing", { email: outcome.email }))}</p>`;
    return;
  }
  const mailto = mailtoLink(outcome.email,
    t("invite.mailSubject", {
      inviter: state.profile?.display_name || state.user.email }),
    t("invite.mailBody", {
      person: fullName(person), url: outcome.accept_url }));
  box.innerHTML = `
    <p>${esc(t("invite.notEmailed", { email: outcome.email }))}</p>
    <input class="invite-link" id="inviteLink" readonly
      value="${esc(outcome.accept_url)}" />
    <div class="row">
      <button type="button" id="inviteCopyBtn">${esc(t("invite.copyLink"))}</button>
      <a class="button" href="${esc(mailto)}">${esc(t("invite.mailto"))}</a>
    </div>
    <p class="message" id="inviteCopyMessage" role="status"></p>`;
  $("inviteCopyBtn").addEventListener("click", async () => {
    if (!outcome.accept_url) {
      say("inviteCopyMessage", t("invite.copyFailed"), true);
      return;
    }
    try {
      await navigator.clipboard.writeText(outcome.accept_url);
      say("inviteCopyMessage", t("invite.copied"));
    } catch {
      $("inviteLink").select();
      say("inviteCopyMessage", t("invite.copyFailed"), true);
    }
  });
}

function invitationCard(inv) {
  const status = effectiveInviteStatus(inv);
  return `<div class="request">
    <strong>${esc(t("invite.toPerson",
      { person: inv.person_name, email: inv.email }))}</strong>
    <div class="small muted">${esc(t("change.status",
        { status: statusLabel(status) }))} ·
      ${esc(formatDateTime(inv.created_at))} ·
      ${esc(t("invite.expires", { date: formatDate(inv.expires_at) }))}</div>
    ${status === "pending" ? `<div class="row">
        <button class="danger" data-invite-revoke="${inv.id}" type="button">
          ${esc(t("invite.revoke"))}</button>
      </div>` : ""}
  </div>`;
}

async function revokeInvitation(invitationId) {
  const inv = state.invitations.find((i) => i.id === invitationId);
  if (!confirm(t("invite.confirmRevoke",
      { person: inv?.person_name || "", email: inv?.email || "" }))) return;
  try {
    const { error } = await supabase.rpc("revoke_invitation",
      { p_invitation_id: invitationId });
    if (error) throw error;
    await refresh();
    appSay(t("invite.revoked"));
  } catch (e) { appSay(e.message, true); }
}

// --- change request cards ----------------------------------------------------
function changeRequestCard(r, incoming) {
  const otherId = incoming ? r.requester_id : r.approver_id;
  const other = state.profilesById[otherId]
    ? `${esc(state.profilesById[otherId].display_name)} ` +
      `(@${esc(state.profilesById[otherId].username)})`
    : t("conn.anotherUser");
  const photoPath = r.change_type === "set_photo"
    ? r.payload?.photo_path : null;
  return `<div class="request">
    <strong>${t(incoming ? "change.from" : "change.to", { name: other })}</strong>
    <div>${esc(r.summary)}</div>
    <div class="small muted">${esc(t("change.status",
        { status: statusLabel(r.status) }))} ·
      ${esc(formatDateTime(r.created_at))}</div>
    ${incoming && r.status === "pending" && photoPath
      ? `<img class="change-photo-preview" data-change-photo="${esc(photoPath)}"
           alt="${esc(t("change.proposedPhotoAlt"))}" />` : ""}
    ${incoming && r.status === "pending" ? `<div class="row">
        <button class="primary" data-change-approve="${r.id}" type="button">${esc(t("change.approve"))}</button>
        <button class="danger" data-change-reject="${r.id}" type="button">${esc(t("change.reject"))}</button>
      </div>` : ""}
    ${!incoming && r.status === "pending"
      ? `<div class="row"><button data-change-cancel="${r.id}" type="button">${esc(t("change.cancelRequest"))}</button></div>`
      : ""}
  </div>`;
}

async function loadChangePhotoPreviews() {
  if (!isLive) return;
  for (const img of document.querySelectorAll("[data-change-photo]")) {
    const path = img.dataset.changePhoto;
    if (!state.changePhotoUrls[path]) {
      const { data } = await supabase.storage.from("person-photos")
        .createSignedUrl(path, 3600);
      if (data?.signedUrl) state.changePhotoUrls[path] = data.signedUrl;
    }
    if (state.changePhotoUrls[path]) img.src = state.changePhotoUrls[path];
    else img.alt = t("change.photoPreviewUnavailable");
  }
}

async function answerChangeRequest(requestId, action) {
  try {
    const rpc = { approve: "approve_change_request",
                  reject: "reject_change_request",
                  cancel: "cancel_change_request" }[action];
    const { error } = await supabase.rpc(rpc, { p_request_id: requestId });
    if (error) throw error;
    await refresh();
    appSay(t(action === "approve" ? "change.approvedApplied"
      : action === "reject" ? "change.rejected"
      : "change.cancelled"));
  } catch (e) { appSay(e.message, true); }
}


function renderPeople() {
  // New-person parent/spouse choices must be personas in this tree
  // (links are tree-scoped); merged connected people are listed
  // below with their source tree, but can't be link targets here.
  const ownPersons = state.persons.filter(
    (p) => p.tree_id === state.currentTree?.id);
  const options = ownPersons.map(
    (p) => `<option value="${p.id}">${esc(fullName(p))}</option>`).join("");
  $("pParent").innerHTML = `<option value="">${esc(t("people.noneOption"))}</option>` + options;
  $("pSpouse").innerHTML = `<option value="">${esc(t("people.noneOption"))}</option>` + options;
  $("myPersona").innerHTML = options ||
    `<option value="">${esc(t("people.addFirst"))}</option>`;
  $("peopleList").innerHTML = state.persons.length
    ? state.persons.map((p) => `<li class="person-row" data-person="${p.id}"
        title="${esc(t("people.openDetails"))}">${avatarHtml(p)}
        <span><strong>${esc(fullName(p))}</strong>${p.linked_user_id === state.user?.id ? ` <span class="you-badge">${esc(t("me.youBadge"))}</span>` : ""}${p.tree_id !== state.currentTree?.id ? ` <span class="you-badge">🔗 ${esc(state.trees.find((tr) => tr.id === p.tree_id)?.name || "")}</span>` : ""}${p.linked_user_id && p.linked_user_id !== state.user?.id && state.profilesById[p.linked_user_id] ? ` <span class="you-badge">👤 @${esc(state.profilesById[p.linked_user_id].username)}</span>` : ""}
        <small>${esc([formatDate(p.birth_date), p.birth_place].filter(Boolean).join(" · ") || "—")}</small></span></li>`).join("")
    : `<li class="muted">${esc(t("people.nobodyYet"))}</li>`;
  document.querySelectorAll("[data-person]").forEach((li) =>
    li.addEventListener("click", () => openPersonDetails(li.dataset.person)));
}

function requestCard(r, incoming) {
  const other = r.other_profile
    ? `${esc(r.other_profile.display_name)} (@${esc(r.other_profile.username)})`
    : (incoming ? t("conn.anotherUser") : t("conn.theOtherUser"));
  const persona = incoming ? r.requester_person_name : r.recipient_person_name;
  const tree = incoming ? r.requester_tree_name : r.recipient_tree_name;
  const rel = r.relationship_type
    ? ` ${esc(t("conn.proposed",
        { relationship: relLabel(r.relationship_type) }))}`
    : "";
  return `<div class="request">
    <strong>${t(incoming ? "change.from" : "change.to", { name: other })}</strong>
    <div class="small muted">${esc(t("change.status",
        { status: statusLabel(r.status) }))}
      ${persona ? ` · ${esc(t("conn.persona", { name: persona }))}${tree ? ` (${esc(tree)})` : ""}` : ""}</div>
    ${r.message ? `<p>${esc(r.message)}</p>` : ""}
    ${incoming && r.status === "pending" ? `<p class="small">${rel}</p>
      <div class="row">
        <button class="primary" data-accept="${r.id}" type="button">${esc(t("conn.defineAccept"))}</button>
        <button class="danger" data-decline="${r.id}" type="button">${esc(t("conn.decline"))}</button>
      </div>` : ""}
    ${!incoming && r.status === "pending"
      ? `<div class="row"><button data-cancel="${r.id}" type="button">${esc(t("conn.cancelRequest"))}</button></div>`
      : ""}
  </div>`;
}

function renderConnections() {
  const incoming = state.requests.filter((r) => r.recipient_id === state.user.id);
  const sent = state.requests.filter((r) => r.requester_id === state.user.id);
  const incomingChanges = state.changeRequests
    .filter((r) => r.approver_id === state.user.id);
  const outgoingChanges = state.changeRequests
    .filter((r) => r.requester_id === state.user.id);
  const pending = incoming.filter((r) => r.status === "pending").length +
    incomingChanges.filter((r) => r.status === "pending").length;
  $("incomingChangeRequests").innerHTML = state.changeRequestsUnavailable
    ? `<p class="muted" >${t("conn.changeNotSetUp")}</p>`
    : incomingChanges.length
      ? incomingChanges.map((r) => changeRequestCard(r, true)).join("")
      : `<p class="muted">${esc(t("conn.noChangeWaiting"))}</p>`;
  $("sentInvitations").innerHTML = state.invitationsUnavailable
    ? `<p class="muted">${t("invite.notSetUp")}</p>`
    : state.invitations.length
      ? state.invitations.map(invitationCard).join("")
      : `<p class="muted">${esc(t("invite.noneSent"))}</p>`;
  document.querySelectorAll("[data-invite-revoke]").forEach((b) =>
    b.addEventListener("click", () =>
      revokeInvitation(b.dataset.inviteRevoke)));
  $("outgoingChangeRequests").innerHTML = outgoingChanges.length
    ? outgoingChanges.map((r) => changeRequestCard(r, false)).join("")
    : `<p class="muted">${esc(t("conn.noChangeSent"))}</p>`;
  document.querySelectorAll("[data-change-approve]").forEach((b) =>
    b.addEventListener("click", () =>
      answerChangeRequest(b.dataset.changeApprove, "approve")));
  document.querySelectorAll("[data-change-reject]").forEach((b) =>
    b.addEventListener("click", () =>
      answerChangeRequest(b.dataset.changeReject, "reject")));
  document.querySelectorAll("[data-change-cancel]").forEach((b) =>
    b.addEventListener("click", () =>
      answerChangeRequest(b.dataset.changeCancel, "cancel")));
  loadChangePhotoPreviews();
  $("pendingBadge").hidden = !pending;
  $("pendingBadge").textContent = pending ? formatNumber(pending) : "";
  $("incomingRequests").innerHTML = incoming.length
    ? incoming.map((r) => requestCard(r, true)).join("")
    : `<p class="muted">${esc(t("conn.noIncoming"))}</p>`;
  $("sentRequests").innerHTML = sent.length
    ? sent.map((r) => requestCard(r, false)).join("")
    : `<p class="muted">${esc(t("conn.noSent"))}</p>`;
  $("treeConnections").innerHTML = state.connections
    .filter((c) => c.status === "active")
    .map((c) => `<div class="request">
        🌳 ${esc(t("conn.connectedLine", {
          personA: c.person_a_name, treeA: c.tree_a_name,
          relationship: relLabel(c.relationship_type),
          personB: c.person_b_name, treeB: c.tree_b_name }))}
        ${c.relationship_detail ? `<div class="small muted">${esc(c.relationship_detail)}</div>` : ""}
      </div>`).join("");

  document.querySelectorAll("[data-accept]").forEach((b) =>
    b.addEventListener("click", () => openAcceptDialog(b.dataset.accept)));
  document.querySelectorAll("[data-decline]").forEach((b) =>
    b.addEventListener("click", () => answerRequest(b.dataset.decline, "declined")));
  document.querySelectorAll("[data-cancel]").forEach((b) =>
    b.addEventListener("click", () => answerRequest(b.dataset.cancel, "cancelled")));
}

function renderAll() {
  renderSession();
  if (!state.user) return;
  renderTrees();
  renderTree();
  renderPeople();
  renderConnections();
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
async function createTree(name, rootFirst, rootLast) {
  if (ownTree()) {
    throw new Error(t("import.alreadyHaveTree"));
  }
  if (!isLive) {
    const tree = { id: crypto.randomUUID(), owner_id: state.user.id, name,
      description: "", visibility: "private", root_person_id: null };
    demo.trees.push(tree);
    if (rootFirst) {
      const root = { id: crypto.randomUUID(), tree_id: tree.id,
        first_name: rootFirst, last_name: rootLast || "", birth_date: null,
        birth_place: "", death_date: null, gender: null, notes: "",
        photo_path: null, linked_user_id: state.user.id };
      demo.persons.push(root);
      tree.root_person_id = root.id;
    }
    demoSave(demo);
    state.currentTree = tree;
    return tree;
  }
  const { data, error } = await supabase.rpc("create_family_tree", {
    p_name: name, p_description: "",
    p_root_first_name: rootFirst || null, p_root_last_name: rootLast || "",
  });
  if (error) throw error;
  state.currentTree = data;
  return data;
}

async function addPerson(form) {
  const treeId = state.currentTree.id;
  const person = {
    tree_id: treeId, created_by: state.user.id,
    first_name: form.first, last_name: form.last,
    birth_date: form.birth || null, birth_place: form.birthPlace,
    death_date: form.death || null,
    is_living: !form.death,
    gender: form.gender || null, notes: form.notes,
  };
  let created;
  if (!isLive) {
    created = { id: crypto.randomUUID(), maiden_name: "", death_place: "",
      phone: "", email: "", generation: null, photo_path: null,
      photo_data: null, linked_user_id: null, ...person };
    demo.persons.push(created);
    demoSave(demo);
  } else {
    const { data, error } = await supabase
      .from("persons").insert(person).select("*").single();
    if (error) throw error;
    created = data;
  }
  // Parent/spouse links: if that person is shared with another user,
  // the link waits for their approval (the new person exists either way).
  const messages = [t("people.added")];
  const byId = Object.fromEntries(state.persons.map((p) => [p.id, p]));
  if (form.parentId && byId[form.parentId]) {
    const result = await submitRelationshipChange(
      "add_child", byId[form.parentId], created);
    if (result === "requested") {
      messages.push(t("people.parentLinkApproval"));
    }
  }
  if (form.spouseId && byId[form.spouseId]) {
    const result = await submitRelationshipChange(
      "add_spouse", byId[form.spouseId], created);
    if (result === "requested") {
      messages.push(t("people.spouseLinkApproval"));
    }
  }
  return messages.join(" ");
}

async function searchUsers(query) {
  if (!isLive) {
    return demo.otherUsers.filter((u) =>
      (u.username + " " + u.display_name).toLowerCase()
        .includes(query.toLowerCase()));
  }
  const q = query.replace(/[%_]/g, "");
  const { data, error } = await supabase
    .from("profiles").select("id, username, display_name")
    .eq("is_discoverable", true).neq("id", state.user.id)
    .or(`username.ilike.%${q}%,display_name.ilike.%${q}%`)
    .limit(10);
  if (error) throw error;
  return data;
}

async function sendRequest(recipient, myPersonId, relationship, message) {
  const mine = ownTree();
  if (!mine) {
    throw new Error(t("conn.createTreeFirstOwner"));
  }
  if (!isLive) {
    const persona = state.persons.find((p) => p.id === myPersonId);
    demo.requests.push({
      id: crypto.randomUUID(), requester_id: state.user.id,
      recipient_id: recipient.id, requester_tree_id: mine.id,
      requester_person_id: myPersonId, recipient_tree_id: null,
      recipient_person_id: null, relationship_type: relationship || null,
      relationship_detail: "", message, status: "pending",
      requester_person_name: fullName(persona),
      requester_tree_name: mine.name,
      recipient_person_name: "", recipient_tree_name: "",
      created_at: new Date().toISOString(),
      other_profile: recipient,
    });
    demoSave(demo);
    return;
  }
  const { error } = await supabase.from("connection_requests").insert({
    requester_id: state.user.id, recipient_id: recipient.id,
    requester_tree_id: mine.id,
    requester_person_id: myPersonId,
    relationship_type: relationship || null, message,
  });
  if (error) throw error;
}

async function answerRequest(requestId, status) {
  try {
    if (!isLive) {
      const r = demo.requests.find((x) => x.id === requestId);
      if (r) r.status = status;
      demoSave(demo);
    } else {
      const { error } = await supabase.from("connection_requests")
        .update({ status }).eq("id", requestId);
      if (error) throw error;
    }
    await refresh();
    appSay(t(status === "declined" ? "conn.requestDeclined" : "conn.requestCancelled"));
  } catch (e) { appSay(e.message, true); }
}

async function openAcceptDialog(requestId) {
  state.accepting = state.requests.find((r) => r.id === requestId);
  const mine = ownTree() ? [ownTree()] : [];
  $("acceptTree").innerHTML = mine.length
    ? mine.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join("")
    : `<option value="">${esc(t("conn.createTreeFirst"))}</option>`;
  $("acceptSummary").textContent = t("conn.acceptSummary", {
    name: state.accepting.requester_person_name,
    tree: state.accepting.requester_tree_name });
  if (state.accepting.relationship_type) {
    $("acceptRelationship").value = state.accepting.relationship_type;
  }
  await fillAcceptPersonas();
  $("acceptDialog").showModal();
}

async function personsOfTree(treeId) {
  if (state.currentTree?.id === treeId) return state.persons;
  if (!isLive) return demo.persons.filter((p) => p.tree_id === treeId);
  const { data, error } = await supabase
    .from("persons").select("*").eq("tree_id", treeId);
  if (error) throw error;
  return data;
}

async function fillAcceptPersonas() {
  const persons = await personsOfTree($("acceptTree").value);
  $("acceptPersona").innerHTML = persons.length
    ? persons.map((p) => `<option value="${p.id}">${esc(fullName(p))}</option>`).join("")
    : `<option value="">${esc(t("conn.noPeopleYet"))}</option>`;
}

async function acceptRequest() {
  const treeId = $("acceptTree").value;
  const personId = $("acceptPersona").value;
  const relationship = $("acceptRelationship").value;
  const detail = $("acceptDetail").value.trim();
  const grantView = true; // connection = mutual view + merged family
  if (!personId) throw new Error(t("conn.addPersonFirstAccept"));

  if (!isLive) {
    const r = demo.requests.find((x) => x.id === state.accepting.id);
    const tree = demo.trees.find((t) => t.id === treeId);
    const persona = demo.persons.find((p) => p.id === personId);
    Object.assign(r, { status: "accepted", recipient_tree_id: treeId,
      recipient_person_id: personId, relationship_type: relationship,
      relationship_detail: detail,
      recipient_person_name: fullName(persona), recipient_tree_name: tree.name });
    demo.connections.push({
      id: crypto.randomUUID(), connection_request_id: r.id,
      tree_a_id: r.requester_tree_id, person_a_id: r.requester_person_id,
      tree_b_id: treeId, person_b_id: personId,
      relationship_type: relationship, relationship_detail: detail,
      person_a_name: r.requester_person_name, tree_a_name: r.requester_tree_name,
      person_b_name: fullName(persona), tree_b_name: tree.name,
      status: "active",
    });
    demoSave(demo);
    return;
  }
  const { error } = await supabase.rpc("accept_connection_request", {
    p_request_id: state.accepting.id,
    p_recipient_tree_id: treeId,
    p_recipient_person_id: personId,
    p_relationship_type: relationship,
    p_relationship_detail: detail,
    p_grant_view_access: grantView,
  });
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Excel import (legacy aileAgaci.xlsx -> your one tree; replaces if confirmed)
// Pure parsing/resolution lives in importer.js; this is the UI + writes.
// ---------------------------------------------------------------------------
let importPlan = null;
let importBusy = false;
const SHEETJS_URL =
  "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js";

function loadSheetJs() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SHEETJS_URL;
    script.onload = () => window.XLSX
      ? resolve(window.XLSX)
      : reject(new Error(t("import.excelReaderInit")));
    script.onerror = () => reject(new Error(t("import.excelReaderCdn")));
    document.head.appendChild(script);
  });
}

const importSay = (text, e) => say("importStatus", text, e);

// One tree per user: importing over an existing owned tree is an explicit
// replace, gated on a confirm checkbox.
function updateImportGate() {
  const own = state.user ? ownTree() : null;
  const wrap = $("importReplaceWrap");
  if (!wrap) return;
  wrap.hidden = !own;
  if (own) {
    $("importReplaceText").textContent =
      t("import.replaceText", { name: own.name });
  } else {
    $("importReplaceConfirm").checked = false;
  }
  $("importBtn").disabled =
    !importPlan || importBusy || Boolean(own && !$("importReplaceConfirm").checked);
}

async function handleImportFile(file) {
  importPlan = null;
  $("importBtn").disabled = true;
  $("importPreview").hidden = true;
  $("importReport").innerHTML = "";
  if (!file) return;
  importSay(t("import.reading"));
  try {
    const XLSX = await loadSheetJs();
    const data = await file.arrayBuffer();
    const workbook = XLSX.read(data, { type: "array", cellDates: true });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) throw new Error(t("import.noSheets"));
    const grid = XLSX.utils.sheet_to_json(sheet,
      { header: 1, defval: null, raw: true });
    const headers = (grid[0] || []).map((h) => String(h ?? ""));
    if (!looksLikeLegacySheet(headers)) {
      throw new Error(t("import.notLegacy"));
    }
    const rows = [];
    grid.slice(1).forEach((cells, i) => {
      if (!cells || cells.every((c) => c === null || c === "")) return;
      const row = { _sheetRow: i + 2 };
      headers.forEach((h, j) => { if (h) row[h] = cells[j] ?? null; });
      rows.push(row);
    });
    if (!rows.length) throw new Error(t("import.noRows"));
    importPlan = buildImportPlan(rows);
    renderImportPreview();
    updateImportGate();
    importSay(isLive ? t("import.previewReady") : t("import.previewDemo"));
  } catch (e) {
    importSay(e.message, true);
  }
}

function renderImportPreview() {
  const s = importPlan.stats;
  const photoFiles = [...($("importPhotos").files || [])];
  const photoMatch = photoFiles.length
    ? matchPhotoFiles(importPlan, photoFiles) : null;
  const line = (label, value) =>
    `<tr><td>${esc(label)}</td><td>${esc(typeof value === "number"
      ? formatNumber(value) : value)}</td></tr>`;
  const warnings = importPlan.warnings.map((w) => {
    let m = /^Row (\d+): no first name/.exec(w);
    if (m) return t("import.warnRowNoName", { row: Number(m[1]) });
    m = /^Row (\d+): death date before birth/.exec(w);
    if (m) return t("import.warnDeathBeforeBirth", { row: Number(m[1]) });
    return w;
  });
  if (s.fatherAmbiguous || s.motherAmbiguous || s.spouseAmbiguous) {
    warnings.push(t("import.warnAmbiguous", {
      count: s.fatherAmbiguous + s.motherAmbiguous + s.spouseAmbiguous }));
  }
  if (s.birthYearOnly || s.birthUnknown || s.birthMalformed) {
    warnings.push(t("import.warnBirth", {
      yearOnly: s.birthYearOnly, unknown: s.birthUnknown,
      malformed: s.birthMalformed }));
  }
  if (s.deathUnknown) {
    warnings.push(t("import.warnDeathUnknown", { count: s.deathUnknown }));
  }
  if (s.skippedSelfLinks || s.skippedCycleLinks) {
    warnings.push(t("import.warnSkippedLinks",
      { count: s.skippedSelfLinks + s.skippedCycleLinks }));
  }
  const own = ownTree();
  $("importPreview").innerHTML = `
    <strong>${esc(own
      ? t("import.previewReplace", { oldName: own.name,
          newName: $("importTreeName").value.trim() ||
            t("import.defaultTreeName") })
      : t("import.previewCreate", {
          newName: $("importTreeName").value.trim() ||
            t("import.defaultTreeName") }))}</strong>
    ${own ? `<p class="error">${esc(t("import.replaceWarning"))}</p>` : ""}
    <table>
      ${line(t("import.rows"), s.rows)}
      ${line(t("import.peopleFromRows"), s.rowPersons)}
      ${line(t("import.createdFathers"), s.createdFathers)}
      ${line(t("import.createdMothers"), s.createdMothers)}
      ${line(t("import.createdSpouses"), s.createdSpouses)}
      ${line(t("import.totalPeople"), s.totalPersons)}
      ${line(t("import.parentLinks"), s.parentLinks)}
      ${line(t("import.partnerships"), s.partnerships)}
      ${line(t("import.fathersMatched"), s.fatherMatched)}
      ${line(t("import.mothersMatched"), s.motherMatched)}
      ${line(t("import.spousesMatched"), s.spouseMatched)}
      ${line(t("import.photosReferenced"), s.photosReferenced)}
      ${photoMatch ? line(t("import.photoFilesMatched"),
        t("import.ofCount", { matched: photoMatch.matched.length,
          total: photoFiles.length })) : ""}
    </table>
    ${warnings.length
      ? `<ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}`;
  $("importPreview").hidden = false;
  updateImportGate();
}

async function insertChunks(table, rows, select, onProgress) {
  const inserted = [];
  const CHUNK = 200;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    let query = supabase.from(table).insert(slice);
    if (select) query = query.select(select);
    const { data, error } = await query;
    if (error) throw error;
    if (data) inserted.push(...data);
    onProgress?.(Math.min(i + CHUNK, rows.length), rows.length);
  }
  return inserted;
}

async function runImport() {
  if (!importPlan || importBusy) return;
  if (!isLive) {
    importSay(t("import.demoCannot"), true);
    return;
  }
  const treeName = $("importTreeName").value.trim() || t("import.defaultTreeName");
  const existing = ownTree();
  if (existing && !$("importReplaceConfirm").checked) {
    importSay(t("import.tickReplace"), true);
    return;
  }
  importBusy = true;
  $("importBtn").disabled = true;
  $("importReport").innerHTML = "";
  const plan = importPlan;
  const progress = { stage: t("import.stageCreating"), people: 0,
                     parentLinks: 0, partnerships: 0, photos: 0,
                     replaced: false };
  let tree = null;
  try {
    if (existing) {
      progress.stage = t("import.stageDeleting");
      importSay(t("import.deletingTree", { name: existing.name }));
      const { error: delErr } = await supabase.from("family_trees")
        .delete().eq("id", existing.id).eq("owner_id", state.user.id);
      if (delErr) throw delErr;
      progress.replaced = true;
      state.trees = state.trees.filter((t) => t.id !== existing.id);
      if (state.currentTree?.id === existing.id) state.currentTree = null;
      $("importReplaceConfirm").checked = false;
    }
    tree = await createTree(treeName, "", "");
    const treeId = tree.id;

    progress.stage = t("import.stagePeople");
    const personRows = plan.persons.map((p) => ({
      tree_id: treeId, created_by: state.user.id,
      first_name: p.first_name, last_name: p.last_name,
      gender: p.gender, birth_date: p.birth_date,
      birth_place: p.birth_place, death_date: p.death_date,
      is_living: p.is_living, phone: p.phone, email: p.email,
      notes: p.notes, generation: p.generation, legacy_id: p.legacy_id,
    }));
    const inserted = await insertChunks("persons", personRows,
      "id, legacy_id",
      (done, total) => importSay(t("import.insertingPeople", { done, total })));
    progress.people = inserted.length;
    const idByLegacy = Object.fromEntries(
      inserted.map((r) => [r.legacy_id, r.id]));
    const idByKey = {};
    for (const p of plan.persons) idByKey[p.key] = idByLegacy[p.legacy_id];
    if (plan.persons.some((p) => !idByKey[p.key])) {
      throw new Error(t("import.peopleNotReturned"));
    }

    progress.stage = t("import.stageParentLinks");
    await insertChunks("parent_child", plan.parentLinks.map((l) => ({
      tree_id: treeId, parent_id: idByKey[l.parentKey],
      child_id: idByKey[l.childKey], created_by: state.user.id,
    })), null,
    (done, total) => importSay(t("import.linkingParents", { done, total })));
    progress.parentLinks = plan.parentLinks.length;

    progress.stage = t("import.stagePartnerships");
    await insertChunks("partnerships", plan.partnerships.map((l) => {
      const [a, b] = [idByKey[l.aKey], idByKey[l.bKey]].sort(); // schema: a < b
      return { tree_id: treeId, person_a_id: a, person_b_id: b,
               created_by: state.user.id };
    }), null,
    (done, total) => importSay(t("import.linkingPartners", { done, total })));
    progress.partnerships = plan.partnerships.length;

    // Point the tree at its earliest-generation person (best effort).
    if (plan.rootKey && idByKey[plan.rootKey]) {
      await supabase.from("family_trees")
        .update({ root_person_id: idByKey[plan.rootKey] }).eq("id", treeId);
    }

    // Photos: match selected files to Fotograf filenames, upload to the
    // private bucket at <tree_id>/<person_id>/<filename>.
    progress.stage = t("import.stagePhotos");
    const photoFiles = [...($("importPhotos").files || [])];
    let photoReport = "";
    if (photoFiles.length) {
      const { matched, unmatchedFiles, missingFilenames } =
        matchPhotoFiles(plan, photoFiles);
      let uploaded = 0;
      const failures = [];
      for (const { file, person } of matched) {
        const filename = file.name.split(/[\\/]/).pop();
        const path = `${treeId}/${idByKey[person.key]}/${filename}`;
        importSay(t("import.uploadingPhotos", { done: uploaded + failures.length + 1, total: matched.length }));
        const { error: upErr } = await supabase.storage
          .from("person-photos")
          .upload(path, file, { upsert: true, contentType: file.type || undefined });
        if (upErr) { failures.push(filename); continue; }
        const { error: updErr } = await supabase.from("persons")
          .update({ photo_path: path }).eq("id", idByKey[person.key]);
        if (updErr) { failures.push(filename); continue; }
        uploaded++;
      }
      progress.photos = uploaded;
      photoReport = `<p>${esc(t("import.photosReport", {
        uploaded, unmatched: unmatchedFiles.length,
        missing: missingFilenames.length,
        failed: failures.length
          ? t("import.photosFailedPart", { count: failures.length }) : "",
      }))}</p>`;
    } else if (plan.stats.photosReferenced) {
      photoReport = `<p>${esc(t("import.photosNoneSelected",
        { count: plan.stats.photosReferenced }))}</p>`;
    }

    const s = plan.stats;
    $("importReport").innerHTML = `
      <div class="import-preview">
        <strong>${esc(t("import.completeTitle"))}</strong>
        <p>${esc(t(progress.replaced ? "import.completeReplaced"
            : "import.completeCreated", {
          name: treeName, people: progress.people,
          rowPeople: s.rowPersons, fathers: s.createdFathers,
          mothers: s.createdMothers, spouses: s.createdSpouses,
          parentLinks: progress.parentLinks,
          partnerships: progress.partnerships }))}</p>
        ${photoReport}
        <p><strong>${esc(t("import.nextPickMe"))}</strong></p>
        <div class="row">
          <button id="importPickMeBtn" class="primary" type="button">
            ${esc(t("import.pickYourself"))}</button>
          <button id="importViewTreeBtn" type="button">${esc(t("import.viewTree"))}</button>
          <button id="importDeleteTreeBtn" class="danger" type="button">
            ${esc(t("import.deleteImported"))}</button>
        </div>
      </div>`;
    importSay(t("import.complete"));
    wireImportReportButtons(treeId);
    state.currentTree = tree;
    state.expansionKey = null;
    tree3dFramedTreeId = null;
    await refresh();
  } catch (e) {
    // Honest partial-state report: the new tree (and whatever landed in
    // it) stays; nothing was merged into any pre-existing tree.
    $("importReport").innerHTML = `
      <div class="import-preview">
        <strong>${esc(t("import.stopped", { stage: progress.stage }))}</strong>
        <p>${esc(e.message)}</p>
        <p>${esc(t("import.insertedSoFar", {
            people: progress.people, parentLinks: progress.parentLinks,
            partnerships: progress.partnerships, photos: progress.photos }))}
          ${esc(tree ? t("import.partialInTree", { name: treeName })
            : progress.replaced ? t("import.previousDeleted")
            : t("import.noTreeCreated"))}</p>
        ${tree ? `<div class="row">
          <button id="importDeleteTreeBtn" class="danger" type="button">
            ${esc(t("import.deletePartial"))}</button></div>` : ""}
      </div>`;
    importSay(t("import.failed"), true);
    if (tree) {
      wireImportReportButtons(tree.id);
      state.currentTree = tree;
      await refresh().catch(() => {});
    }
  } finally {
    importBusy = false;
    updateImportGate();
  }
}

function wireImportReportButtons(treeId) {
  const goTree = () => document.querySelector('[data-view="tree"]')?.click();
  $("importViewTreeBtn")?.addEventListener("click", goTree);
  $("importPickMeBtn")?.addEventListener("click", () => {
    goTree();
    setTimeout(() => $("meSearch")?.focus(), 350);
  });
  $("importDeleteTreeBtn")?.addEventListener("click", async () => {
    if (!confirm(t("import.confirmDeleteTree"))) return;
    try {
      const { error } = await supabase.from("family_trees")
        .delete().eq("id", treeId);
      if (error) throw error;
      $("importReport").innerHTML = "";
      importSay(t("import.treeDeleted"));
      if (state.currentTree?.id === treeId) state.currentTree = null;
      await refresh();
    } catch (e) { importSay(e.message, true); }
  });
}

// ---------------------------------------------------------------------------
// Email invitation landing (?invite=token)
// The token is kept in sessionStorage across login/signup (and the
// set-password step of a Supabase invite email), and removed from the
// URL immediately so it doesn't linger in history/screenshots.
// ---------------------------------------------------------------------------
function captureInviteToken() {
  const fromUrl = parseInviteToken(window.location.search);
  if (fromUrl) {
    state.inviteToken = fromUrl;
    try { sessionStorage.setItem(INVITE_TOKEN_KEY, fromUrl); } catch {}
    history.replaceState(null, "",
      window.location.pathname + window.location.hash);
    return;
  }
  try { state.inviteToken = sessionStorage.getItem(INVITE_TOKEN_KEY); }
  catch { state.inviteToken = null; }
}

function clearInvite({ recover = true } = {}) {
  state.inviteToken = null;
  state.invitePreview = null;
  state.inviteMessage = "";
  try { sessionStorage.removeItem(INVITE_TOKEN_KEY); } catch {}
  renderInviteBanner();
  // With the link banner gone, a pending invitation for my email
  // (or the adopt/connect prompt) may still be waiting.
  if (recover && state.user) {
    checkPendingInvitations().then(() => {
      maybeShowChooseUsername();
      maybeShowAdoptOrConnect();
    });
  }
}

// Dismiss the recovery banner for this session only — the invitation
// stays pending and is offered again next login.
function dismissPendingInvitation() {
  if (state.pendingInvitation) {
    dismissedInvitationIds.add(state.pendingInvitation.id);
  }
  state.pendingInvitation = null;
  state.inviteMessage = "";
  renderInviteBanner();
  maybeShowChooseUsername();
  maybeShowAdoptOrConnect();
}

async function loadInvitePreview() {
  if (!state.inviteToken || !isLive || !supabase) return;
  const { data, error } = await supabase.rpc("get_invitation_preview",
    { p_token: state.inviteToken });
  if (error) {
    console.warn("Invitation preview failed:", error);
    return;
  }
  state.invitePreview = data;
  // Dead links shouldn't follow the user around; keep the preview so
  // the banner can explain, but drop the stored token. Live states
  // (incl. inviter/mismatch — the token is still needed after logout
  // or to copy the link again) keep it.
  if (["invalid", "expired", "already"].includes(
        invitePreviewState(data, inviteViewOptions()))) {
    try { sessionStorage.removeItem(INVITE_TOKEN_KEY); } catch {}
  }
  renderInviteBanner();
}

// Banner-state inputs for the current session. is_inviter falls back
// to a username comparison so the inviter trap is fixed even before
// the updated preview RPC is deployed.
function recoveryPreview() {
  const inv = state.pendingInvitation;
  if (!inv) return null;
  return {
    found: true, status: "pending",
    person_name: inv.person_name, tree_name: inv.tree_name,
    inviter_name: inv.inviter_name,
    inviter_username: inv.inviter_username,
    expires_at: inv.expires_at,
    is_inviter: false, email_matches: true,
  };
}

function inviteViewOptions(preview = state.invitePreview) {
  const username = state.profile?.username;
  return {
    loggedIn: Boolean(state.user),
    settingPassword: !$("resetForm")?.hidden,
    isInviter: preview?.is_inviter ??
      (Boolean(username) && username === preview?.inviter_username),
  };
}

function renderInviteBanner() {
  const banner = $("inviteBanner");
  if (!banner) return;
  const preview = state.invitePreview || recoveryPreview();
  if (!preview && !state.inviteMessage) { banner.hidden = true; return; }
  const view = invitePreviewState(preview, inviteViewOptions(preview));
  const inviter = preview?.inviter_name || preview?.inviter_username || "";
  const bannerText = `<p>${esc(t("invite.bannerText", {
      inviter, username: preview?.inviter_username || "",
      person: preview?.person_name || "", tree: preview?.tree_name || "",
    }))}</p>`;
  let body = "";
  if (view === "invalid") body = `<p>${esc(t("invite.invalid"))}</p>`;
  else if (view === "expired") body = `<p>${esc(t("invite.expired"))}</p>`;
  else if (view === "already") {
    body = `<p>${esc(t("invite.alreadyAnswered"))}</p>`;
  } else if (view === "inviter") {
    // The inviter opened their own link: never offer Accept (it can
    // only fail); let them copy the link again to re-share it.
    body = `<p>${esc(t("invite.bannerInviter",
      { person: preview.person_name || "" }))}</p>`;
  } else if (view === "mismatch") {
    body = bannerText + `<p>${esc(t("invite.bannerMismatch", {
      account: state.user?.email ||
        (state.profile?.username ? `@${state.profile.username}` : ""),
    }))}</p>`;
  } else if (view === "setPassword") {
    // Mid set-password (Supabase invite email): explain, don't offer
    // accept until the password step is done and we're in the app.
    body = bannerText + `<p>${esc(t("invite.bannerSetPassword"))}</p>`;
  } else {
    body = bannerText +
      (view === "login"
        ? `<p>${esc(t("invite.bannerLogin"))}</p>`
        : !state.inviteToken && state.pendingInvitation
          ? `<p>${esc(t("invite.bannerRecovery"))}</p>` : "");
  }
  banner.innerHTML = `<div class="invite-card">
      <h2>${esc(t(view === "inviter"
        ? "invite.bannerTitleInviter" : "invite.bannerTitle"))}</h2>
      ${body}
      ${state.inviteMessage
        ? `<p class="message error">${esc(state.inviteMessage)}</p>` : ""}
      <div class="row">
        ${view === "accept" ? `
          <button class="primary" id="inviteAcceptBtn" type="button">
            ${esc(t("invite.accept"))}</button>
          <button class="danger" id="inviteDeclineBtn" type="button">
            ${esc(t("invite.decline"))}</button>` : ""}
        ${view === "inviter" && state.inviteToken ? `
          <button class="primary" id="inviteCopyAgainBtn" type="button">
            ${esc(t("invite.copyLink"))}</button>` : ""}
        ${view === "mismatch" || view === "setPassword" ? `
          <button class="primary" id="inviteLogoutBtn" type="button">
            ${esc(t("invite.logoutContinue"))}</button>` : ""}
        <button id="inviteDismissBtn" type="button">
          ${esc(t("invite.dismiss"))}</button>
      </div>
    </div>`;
  banner.hidden = false;
  $("inviteAcceptBtn")?.addEventListener("click", () =>
    state.inviteToken ? acceptInvitation() : acceptMyInvitation());
  $("inviteDeclineBtn")?.addEventListener("click", () =>
    state.inviteToken ? declineInvitation() : declineMyInvitation());
  $("inviteDismissBtn")?.addEventListener("click", () =>
    state.inviteToken || state.invitePreview
      ? clearInvite() : dismissPendingInvitation());
  $("inviteLogoutBtn")?.addEventListener("click", logoutAndContinueInvite);
  $("inviteCopyAgainBtn")?.addEventListener("click", async (e) => {
    const url = buildAcceptUrl(
      window.location.origin + window.location.pathname,
      state.inviteToken);
    try {
      await navigator.clipboard.writeText(url);
      e.target.textContent = t("invite.copied");
    } catch {
      state.inviteMessage = t("invite.copyFailed");
      renderInviteBanner();
    }
  });
}

// Wrong account (or stuck mid set-password): sign out but KEEP the
// pending token, then show signup — the invitee is usually new.
async function logoutAndContinueInvite() {
  state.inviteMessage = "";
  await logout();
  $("resetForm").hidden = true;
  $("authForm").hidden = false;
  setAuthMode("signup");
  await loadInvitePreview();
}

// Land in the shared tree, centred on the invited persona.
async function landInSharedTree(data) {
  const shared = state.trees.find((tree) => tree.id === data.tree_id);
  if (!shared) return;
  state.currentTree = shared;
  await loadTreeData();
  renderAll();
  document.querySelector('[data-view="tree"]')?.click();
  resetExpansion();
  await flyToPerson(data.person_id);
}

async function acceptInvitation() {
  const btn = $("inviteAcceptBtn");
  if (btn) { btn.disabled = true; btn.textContent = t("invite.accepting"); }
  try {
    const { data, error } = await supabase.rpc("accept_invitation",
      { p_token: state.inviteToken });
    if (error) throw error;
    clearInvite({ recover: false }); // refresh() runs the checks
    recoveryCheckedFor = null; // another invitation may be pending
    await refresh();
    await landInSharedTree(data);
    appSay(t(data.connection_created
      ? "invite.acceptedConnected" : "invite.accepted",
      { person: data.person_name }));
  } catch (e) {
    const key = inviteErrorKey(e.message);
    // Refresh the preview so the banner flips to the right state
    // (e.g. mismatch) instead of offering Accept again.
    await loadInvitePreview();
    state.inviteMessage = key ? t(key) : e.message;
    renderInviteBanner();
  }
}

// Accept the pending invitation found by login email — same landing
// as the emailed link, then refresh() offers adopt/connect.
async function acceptMyInvitation() {
  const invitation = state.pendingInvitation;
  if (!invitation) return;
  const btn = $("inviteAcceptBtn");
  if (btn) { btn.disabled = true; btn.textContent = t("invite.accepting"); }
  try {
    const { data, error } = await supabase.rpc("accept_my_invitation",
      { p_invitation_id: invitation.id });
    if (error) throw error;
    state.pendingInvitation = null;
    state.inviteMessage = "";
    recoveryCheckedFor = null; // another invitation may be pending
    await refresh();
    await landInSharedTree(data);
    appSay(t(data.connection_created
      ? "invite.acceptedConnected" : "invite.accepted",
      { person: data.person_name }));
  } catch (e) {
    const key = inviteErrorKey(e.message);
    state.inviteMessage = isMissingRpcError(e, "accept_my_invitation")
      ? t("invite.recoveryNotSetUp")
      : key ? t(key) : e.message;
    renderInviteBanner();
  }
}

async function declineInvitation() {
  try {
    const { error } = await supabase.rpc("decline_invitation",
      { p_token: state.inviteToken });
    if (error) throw error;
    clearInvite();
    appSay(t("invite.declined"));
  } catch (e) {
    const key = inviteErrorKey(e.message);
    // Refresh the preview so the banner flips to the right state
    // (e.g. mismatch) instead of offering Accept again.
    await loadInvitePreview();
    state.inviteMessage = key ? t(key) : e.message;
    renderInviteBanner();
  }
}

async function declineMyInvitation() {
  const invitation = state.pendingInvitation;
  if (!invitation) return;
  try {
    const { error } = await supabase.rpc("decline_my_invitation",
      { p_invitation_id: invitation.id });
    if (error) throw error;
    state.pendingInvitation = null;
    state.inviteMessage = "";
    appSay(t("invite.declined"));
    // Another invitation may be pending; then username/adopt prompts.
    await checkPendingInvitations({ force: true });
    maybeShowChooseUsername();
    await maybeShowAdoptOrConnect();
  } catch (e) {
    const key = inviteErrorKey(e.message);
    state.inviteMessage = isMissingRpcError(e, "decline_my_invitation")
      ? t("invite.recoveryNotSetUp")
      : key ? t(key) : e.message;
    renderInviteBanner();
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
function updateAuthSubmit() {
  const busy = state.authSubmitting;
  const submit = $("authSubmit");
  submit.disabled = busy;
  submit.textContent = busy
    ? t(state.authMode === "signup"
        ? "auth.creatingAccount" : "auth.loggingIn")
    : t(state.authMode === "signup" ? "auth.signup" : "auth.login");
  $("authForm").setAttribute("aria-busy", String(busy));
  $("tabLogin").disabled = busy;
  $("tabSignup").disabled = busy;
  $("forgotPassword").disabled = busy;
}

function updateResetSubmit() {
  const busy = state.resetSubmitting;
  const submit = $("resetSubmit");
  if (!submit) return;
  submit.disabled = busy;
  submit.textContent = t(busy ? "auth.savingPassword" : "auth.savePassword");
  $("resetForm").setAttribute("aria-busy", String(busy));
}

function setAuthMode(mode) {
  state.authMode = mode;
  $("tabLogin").classList.toggle("active", mode === "login");
  $("tabSignup").classList.toggle("active", mode === "signup");
  $("tabLogin").setAttribute("aria-selected", String(mode === "login"));
  $("tabSignup").setAttribute("aria-selected", String(mode === "signup"));
  $("displayNameField").hidden = mode !== "signup";
  $("usernameField").hidden = mode !== "signup";
  // Hidden signup fields must not compete for autofill: in login mode
  // they are disabled with autocomplete off, so password managers fill
  // the visible identifier + password pair only.
  $("displayName").disabled = mode !== "signup";
  $("username").disabled = mode !== "signup";
  $("displayName").autocomplete = mode === "signup" ? "name" : "off";
  $("username").autocomplete = mode === "signup" ? "username" : "off";
  $("confirmPasswordField").hidden = mode !== "signup";
  $("confirmPassword").required = mode === "signup";
  $("confirmPassword").disabled = mode !== "signup";
  $("confirmPassword").autocomplete =
    mode === "signup" ? "new-password" : "off";
  if (mode !== "signup") $("confirmPassword").value = "";
  updateAuthSubmit();
  $("forgotPassword").hidden = mode !== "login";
  // Login: one identifier field (email OR username). Signup: email.
  $("emailLabel").textContent =
    t(mode === "signup" ? "auth.email" : "auth.emailOrUsername");
  $("email").type = mode === "signup" ? "email" : "text";
  $("email").name = mode === "signup" ? "email" : "identifier";
  $("email").autocomplete = mode === "signup" ? "email" : "username";
  if (mode === "login") prefillIdentifier();
  $("email").placeholder = t(mode === "signup"
    ? "auth.emailPlaceholder" : "auth.identifierPlaceholder");
  $("password").autocomplete =
    mode === "signup" ? "new-password" : "current-password";
}

async function loginWithUsername(username, password) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let res;
  let body;
  try {
    res = await fetch(`${config.supabaseUrl}/functions/v1/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: config.supabaseAnonKey,
        Authorization: `Bearer ${config.supabaseAnonKey}`,
      },
      body: JSON.stringify({ identifier: username, password }),
      signal: controller.signal,
    });
    if (res.status !== 404) {
      body = await res.json().catch((e) => {
        if (e?.name === "AbortError") throw e;
        return null;
      });
    }
  } catch (e) {
    if (e?.name === "AbortError") {
      throw new Error(t("auth.usernameLoginTimedOut"));
    }
    throw new Error(t("auth.usernameLoginUnavailable"));
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 404) {
    throw new Error(t("auth.usernameLoginUnavailable"));
  }
  if (!res.ok || !body?.access_token) {
    if (res.status === 401) throw new Error(t("auth.invalidCredentials"));
    throw new Error(t("auth.usernameLoginUnavailable"));
  }
  const { data, error } = await supabase.auth.setSession({
    access_token: body.access_token,
    refresh_token: body.refresh_token,
  });
  if (error) throw error;
  return data.user;
}

function authValidationError(identifier, password) {
  // The forms use novalidate: native bubbles can block submit before
  // this handler runs (including for a stale, hidden username value),
  // which looks like a dead Log in button. Validate explicitly here.
  const signup = state.authMode === "signup";
  if (!identifier) {
    return { key: signup ? "auth.emailRequired" : "auth.identifierRequired",
             field: "email" };
  }
  const id = classifyIdentifier(identifier);
  if (signup && (id.kind !== "email" || !id.valid)) {
    return { key: "auth.emailInvalid", field: "email" };
  }
  if (!signup && !id.valid) {
    return { key: "auth.identifierInvalid", field: "email" };
  }
  if (signup) {
    const username = $("username").value.trim();
    if (username && !/^[A-Za-z0-9_]{3,30}$/.test(username)) {
      return { key: "auth.usernameInvalid", field: "username" };
    }
  }
  if (!password) return { key: "auth.passwordRequired", field: "password" };
  // Minimum length is a signup rule only. Existing accounts may have
  // shorter passwords, so login accepts any non-empty password.
  if (signup && password.length < 8) {
    return { key: "auth.passwordTooShort", field: "password" };
  }
  if (signup && $("confirmPassword").value !== password) {
    return { key: "auth.passwordMismatch", field: "confirmPassword" };
  }
  return null;
}

async function handleAuth(event) {
  event.preventDefault();
  if (state.authSubmitting) return;
  say("authMessage", "");
  const identifier = $("email").value.trim();
  const password = $("password").value;
  const invalid = authValidationError(identifier, password);
  if (invalid) {
    say("authMessage", t(invalid.key), true);
    $(invalid.field)?.focus();
    return;
  }
  if (isLive && !supabase) {
    say("authMessage", t("auth.connectionNotReady"), true);
    return;
  }
  state.authSubmitting = true;
  updateAuthSubmit();
  try {
    if (!isLive) {
      if (state.authMode === "signup" || !demo) {
        demo = demoSeed(identifier, $("username").value.trim(),
                        $("displayName").value.trim());
        demoSave(demo);
      }
      state.user = demo.user;
      rememberIdentifier(identifier);
      await refresh();
      return;
    }
    if (state.authMode === "signup") {
      const { data, error } = await supabase.auth.signUp({
        email: identifier, password,
        options: { data: {
          username: $("username").value.trim(),
          display_name: $("displayName").value.trim(),
        } },
      });
      if (error) throw error;
      if (!data.session) {
        rememberIdentifier(identifier);
        say("authMessage", t("auth.createdConfirm"));
        setAuthMode("login");
        return;
      }
      state.user = data.user;
    } else {
      const id = classifyIdentifier(identifier);
      if (id.kind === "username") {
        state.user = await loginWithUsername(id.value, password);
      } else {
        const { data, error } = await supabase.auth.signInWithPassword(
          { email: id.value, password });
        if (error) throw error;
        state.user = data.user;
      }
    }
    rememberIdentifier(identifier);
    await refresh();
    await loadInvitePreview();
  } catch (e) {
    say("authMessage", e?.message || String(e), true);
  } finally {
    state.authSubmitting = false;
    updateAuthSubmit();
  }
}

async function handleForgotPassword() {
  const id = classifyIdentifier($("email").value);
  if (id.kind !== "email") {
    return say("authMessage", t("auth.forgotNeedsEmail"), true);
  }
  const email = id.value;
  if (!isLive) {
    return say("authMessage", t("auth.forgotDemo"), true);
  }
  if (!supabase) {
    return say("authMessage", t("auth.connectionNotReady"), true);
  }
  try {
    // Supabase emails a one-time, expiring link back to this page. The
    // response is the same whether or not the email has an account, so
    // nobody can probe which emails are registered.
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin + window.location.pathname,
    });
    if (error) throw error;
    say("authMessage", t("auth.resetSent"));
  } catch (e) { say("authMessage", e.message, true); }
}

function showResetForm() {
  markBooted();
  $("authView").hidden = false;
  $("appView").hidden = true;
  $("authForm").hidden = true;
  $("resetForm").hidden = false;
  updateResetSubmit();
  renderInviteBanner();
}

async function handleResetPassword(event) {
  event.preventDefault();
  if (state.resetSubmitting) return;
  say("resetMessage", "");
  const password = $("newPassword").value;
  if (!password) {
    say("resetMessage", t("auth.passwordRequired"), true);
    $("newPassword")?.focus();
    return;
  }
  if (password.length < 8) {
    say("resetMessage", t("auth.passwordTooShort"), true);
    $("newPassword")?.focus();
    return;
  }
  if (!supabase) {
    say("resetMessage", t("auth.connectionNotReady"), true);
    return;
  }
  state.resetSubmitting = true;
  updateResetSubmit();
  try {
    const { data, error } = await supabase.auth.updateUser({ password });
    if (error) throw error;
    state.user = data.user;
    $("resetForm").hidden = true;
    $("authForm").hidden = false;
    history.replaceState(null, "", window.location.pathname);
    await refresh();
    appSay(t("auth.passwordUpdated"));
    await loadInvitePreview();
  } catch (e) {
    say("resetMessage", e?.message || String(e), true);
  } finally {
    state.resetSubmitting = false;
    updateResetSubmit();
  }
}

async function logout() {
  if (isLive) await supabase.auth.signOut();
  tree3d?.destroy(); tree3d = null;
  state.selectedPersonId = null;
  state.detailsOpen = false;
  state.detailsPersonId = null;
  $("personDetails").hidden = true;
  state.user = null; state.profile = null; state.trees = [];
  state.currentTree = null;
  // Per-login prompts start over for whoever logs in next.
  state.pendingInvitation = null;
  recoveryCheckedFor = null;
  dismissedInvitationIds.clear();
  adoptPromptShown = false;
  adoptCandidate = null;
  adoptCheckKey = null;
  usernamePromptShown = false;
  $("password").value = "";
  renderAll();
  prefillIdentifier();
  // A pending invitation survives logout (token stays in
  // sessionStorage; only Dismiss/accept/decline clears it). Refetch
  // the preview as signed-out so the banner shows the login state,
  // and default to signup — the invitee is usually new.
  if (state.inviteToken) {
    setAuthMode("signup");
    await loadInvitePreview();
  } else {
    renderInviteBanner();
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function wire() {
  document.querySelectorAll("[data-lang]").forEach((b) =>
    b.addEventListener("click", () => switchLanguage(b.dataset.lang)));
  $("tabLogin").addEventListener("click", () => setAuthMode("login"));
  $("tabSignup").addEventListener("click", () => setAuthMode("signup"));
  $("authForm").addEventListener("submit", handleAuth);
  $("forgotPassword").addEventListener("click", handleForgotPassword);
  document.querySelectorAll("[data-toggle-password]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = $(btn.dataset.togglePassword);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.textContent = show ? "🙈" : "👁";
      btn.setAttribute("aria-label",
        t(show ? "auth.hidePassword" : "auth.showPassword"));
      input.focus();
    });
  });
  $("resetForm").addEventListener("submit", handleResetPassword);

  document.querySelectorAll(".view-tab").forEach((tab) =>
    tab.addEventListener("click", () => {
      document.querySelectorAll(".view-tab").forEach(
        (t) => t.classList.toggle("active", t === tab));
      document.querySelectorAll(".view").forEach(
        (v) => { v.hidden = v.id !== `view-${tab.dataset.view}`; });
      state.activeView = tab.dataset.view;
      if (state.activeView === "tree") renderTree();
    }));

  // 3D tree toolbar + person menu/details
  $("treeSearchBtn").addEventListener("click", searchPerson);
  $("treeSearch").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); searchPerson(); }
  });
  $("treeCenterMe").addEventListener("click", async () => {
    // Select me (or root) and centre; Details stays as it was — open
    // panel follows to me, closed panel stays closed.
    resetExpansion();
    const focusId = focusPersonId();
    state.selectedPersonId = focusId;
    await refreshTree3D();
    if (state.detailsOpen && focusId) openPersonDetails(focusId);
    tree3d?.resetView();
  });
  $("treeExpandAll").addEventListener("click", async () => {
    if (state.expandAll) {
      // Collapse all: back to my neighbourhood (or the root's).
      resetExpansion();
      if (!state.selectedPersonId) {
        state.selectedPersonId = focusPersonId();
      }
      await refreshTree3D();
      tree3d?.resetView();
    } else {
      state.expandAll = true;
      refreshTree3D();
    }
  });
  $("treeCollapseAll").addEventListener("click", async () => {
    // Back to my neighbourhood (or the root's, until me is linked).
    resetExpansion();
    if (!state.selectedPersonId) {
      state.selectedPersonId = focusPersonId();
    }
    await refreshTree3D();
    tree3d?.resetView();
  });
  $("treeResetView").addEventListener("click", () => tree3d?.resetView());
  $("meSetBtn").addEventListener("click", async () => {
    const match = findPersonByLabel($("meSearch").value);
    if (!match) {
      return appSay(t("me.pickFirst"), true);
    }
    await setMe(match.id);
  });
  $("meSearch").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("meSetBtn").click(); }
  });
  $("meChangeBtn").addEventListener("click", () => {
    state.mePickerOpen = true;
    renderMeBanner();
    $("meSearch")?.focus();
  });
  $("personDetailsClose").addEventListener("click", deselectPerson);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { deselectPerson(); return; }
    if (state.activeView !== "tree" || !state.selectedPersonId) return;
    const target = e.target;
    if (target?.closest?.("input, textarea, select, [contenteditable]")) {
      return; // typing in a form: arrows belong to the field
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      applyInteraction({ type: "key-children" });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      applyInteraction({ type: "key-parents" });
    }
  });

  $("newTreeBtn").addEventListener("click", () => {
    $("newTreeForm").hidden = !$("newTreeForm").hidden;
  });
  $("newTreeForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await createTree($("newTreeName").value.trim(),
        $("rootFirstName").value.trim(), $("rootLastName").value.trim());
      $("newTreeForm").hidden = true;
      e.target.reset();
      await refresh();
      appSay(t("sidebar.treeCreated"));
    } catch (err) { appSay(err.message, true); }
  });

  $("discoverableToggle").addEventListener("change", async (e) => {
    try {
      if (!isLive) {
        demo.profile.is_discoverable = e.target.checked;
        demoSave(demo);
      } else {
        const { error } = await supabase.from("profiles")
          .update({ is_discoverable: e.target.checked })
          .eq("id", state.user.id);
        if (error) throw error;
      }
      state.profile.is_discoverable = e.target.checked;
      appSay(t(e.target.checked
        ? "sidebar.nowFindable" : "sidebar.noLongerFindable"));
    } catch (err) { appSay(err.message, true); }
  });

  $("personForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.currentTree) return appSay(t("people.createTreeFirst"), true);
    try {
      const message = await addPerson({
        first: $("pFirst").value.trim(), last: $("pLast").value.trim(),
        birth: $("pBirth").value, birthPlace: $("pBirthPlace").value.trim(),
        death: $("pDeath").value, gender: $("pGender").value,
        parentId: $("pParent").value, spouseId: $("pSpouse").value,
        notes: $("pNotes").value.trim(),
      });
      e.target.reset();
      await refresh();
      appSay(message);
    } catch (err) { appSay(err.message, true); }
  });

  $("importFile").addEventListener("change", (e) =>
    handleImportFile(e.target.files?.[0] || null));
  $("importPhotos").addEventListener("change", () => {
    if (importPlan) renderImportPreview();
  });
  $("importTreeName").addEventListener("input", () => {
    if (importPlan) renderImportPreview();
  });
  $("importBtn").addEventListener("click", runImport);
  $("importReplaceConfirm").addEventListener("change", updateImportGate);

  $("userSearchBtn").addEventListener("click", async () => {
    try {
      const users = await searchUsers($("userSearch").value.trim());
      $("userResults").innerHTML = users.length
        ? users.map((u) => `<li><strong>${esc(u.display_name)}</strong>
            <small>@${esc(u.username)}</small>
            <button type="button" data-recipient="${u.id}">${esc(t("conn.connectButton"))}</button></li>`).join("")
        : `<li class="muted">${esc(t("conn.nobodyFound"))}</li>`;
      document.querySelectorAll("[data-recipient]").forEach((b) =>
        b.addEventListener("click", async () => {
          state.recipient = users.find((u) => u.id === b.dataset.recipient);
          const mine = ownTree();
          const persons = mine ? await personsOfTree(mine.id).catch(() => []) : [];
          $("myPersona").innerHTML = persons.length
            ? persons.map((p) =>
                `<option value="${p.id}">${esc(fullName(p))}</option>`).join("")
            : `<option value="">${esc(t("people.addFirst"))}</option>`;
          $("recipientName").textContent =
            `${state.recipient.display_name} (@${state.recipient.username})`;
          $("sendRequestForm").hidden = false;
        }));
    } catch (err) { appSay(err.message, true); }
  });

  $("sendRequestForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await sendRequest(state.recipient, $("myPersona").value,
        $("proposedRelationship").value, $("requestMessage").value.trim());
      $("sendRequestForm").hidden = true;
      e.target.reset();
      await refresh();
      appSay(t("conn.requestSent"));
    } catch (err) { appSay(err.message, true); }
  });

  $("acceptTree").addEventListener("change", fillAcceptPersonas);
  $("acceptCancel").addEventListener("click", () => $("acceptDialog").close());

  $("newPersonCancel").addEventListener("click",
    () => $("newPersonDialog").close());
  $("npFirst").addEventListener("input", updateNewPersonDuplicate);
  $("npLast").addEventListener("input", updateNewPersonDuplicate);
  $("newPersonForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const firstName = $("npFirst").value.trim();
    if (!firstName) {
      $("newPersonMessage").textContent = t("details.giveFirstName");
      return appSay(t("details.giveFirstName"), true);
    }
    if (!newPersonSubmit) return $("newPersonDialog").close();
    const submit = newPersonSubmit;
    newPersonSubmit = null;
    $("newPersonSubmit").disabled = true;
    try {
      await submit({
        firstName,
        lastName: $("npLast").value.trim(),
        gender: $("npGender").value || null,
        birthDate: $("npBirth").value || null,
        isLiving: $("npLiving").checked,
      });
      $("newPersonDialog").close();
    } catch (err) {
      appSay(err.message, true);
      $("newPersonMessage").textContent = err.message;
      newPersonSubmit = submit; // let them fix and retry
    } finally {
      $("newPersonSubmit").disabled = false;
    }
  });
  $("cuSkip").addEventListener("click", () => {
    $("chooseUsernameDialog").close();
    maybeShowAdoptOrConnect();
  });
  $("adoptLater").addEventListener("click",
    () => $("adoptDialog").close());
  $("adoptYes").addEventListener("click", adoptInvitedTree);
  $("chooseUsernameForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const username = validateUsername($("cuUsername").value);
    if (!username) {
      $("cuMessage").textContent = t("username.invalid");
      return;
    }
    const displayName = $("cuDisplayName").value.trim() || username;
    $("cuSave").disabled = true;
    try {
      const { data, error } = await supabase.from("profiles")
        .update({ username, display_name: displayName })
        .eq("id", state.user.id).select("*").single();
      if (error) throw error;
      state.profile = data;
      $("chooseUsernameDialog").close();
      treeToast(t("username.saved", { username }));
      renderAll();
      maybeShowAdoptOrConnect();
    } catch (err) {
      $("cuMessage").textContent =
        err.code === "23505" || /duplicate|unique/i.test(err.message || "")
          ? t("username.taken") : err.message;
    } finally {
      $("cuSave").disabled = false;
    }
  });
  $("acceptForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await acceptRequest();
      $("acceptDialog").close();
      await refresh();
      appSay(t("conn.treesConnected"));
    } catch (err) { appSay(err.message, true); }
  });
}

async function init() {
  try {
    captureInviteToken();
    try { wire(); }
    catch (e) { showBootError(e); } // keep booting; banner explains
    applyLanguage(getLanguage(), { rerender: false });
    // Arriving via an invite link: the invitee is usually new.
    setAuthMode(state.inviteToken ? "signup" : "login");
    if (isLive) {
      const { createClient } = await withTimeout(import(
        "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm"),
        10000, "Loading the Supabase library");
      supabase = createClient(config.supabaseUrl, config.supabaseAnonKey);
      const { data, error } = await withTimeout(
        supabase.auth.getSession(), 10000, "Checking your session");
      if (error) throw error;
      state.user = data.session?.user || null;
      supabase.auth.onAuthStateChange((event, session) => {
        state.user = session?.user || null;
        if (event === "PASSWORD_RECOVERY") { showResetForm(); return; }
        if (!state.user) renderAll();
      });
      if (window.location.hash.includes("type=recovery") ||
          window.location.hash.includes("type=invite")) showResetForm();
    } else if (demo?.user) {
      state.user = demo.user;
    }
    if (state.user && !$("resetForm").hidden) {
      renderSession();
      showResetForm();
    } else if (state.user) {
      try { await refresh(); }
      catch (e) { appSay(e.message, true); renderAll(); }
    } else {
      renderAll();
    }
    try { await loadInvitePreview(); }
    catch (e) { console.warn("Invitation preview failed:", e); }
  } catch (e) {
    // CDN import / session check / language / render failure: surface
    // it with a reload button and a visible view, never header-only.
    showBootError(e);
  }
}

init();

// Soy Ağacı UI — vanilla JS + Supabase (Auth + Postgres + RLS).
// With no keys in config.js it runs in demo mode (localStorage only),
// so the whole flow — including accepting a connection request and
// defining the persona-to-persona link — can be tried before setup.

import { buildImportPlan, matchPhotoFiles, looksLikeLegacySheet }
  from "./importer.js?v=20261222b";
import { classifyIdentifier } from "./identifier.js?v=20261222b";
import { buildGraph, pickRoot, createTree3D, linkedPerson,
         initialExpansion, revealExpansion }
  from "./tree3d.js?v=20261222b";
import { nodeInteraction } from "./interaction.js?v=20261222b";
import { validatePersonEdit, diffPerson, detectApprover,
         wouldCreateCycle, planRelationshipChange, buildChangeSummary }
  from "./editing.js?v=20261222b";

const config = window.FAMILY_TREE_CONFIG || {};
const isLive = Boolean(config.supabaseUrl && config.supabaseAnonKey);

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fullName = (p) => p ? `${p.first_name || ""} ${p.last_name || ""}`.trim() : "";
const RELATIONSHIP_LABELS = {
  same_person: "the same person as", parent_of: "parent of",
  child_of: "child of", spouse_of: "spouse of", sibling_of: "sibling of",
  cousin_of: "cousin of", other: "related to",
};

let supabase = null;
const state = {
  user: null, profile: null, trees: [], currentTree: null,
  persons: [], parentChild: [], partnerships: [],
  requests: [], connections: [], changeRequests: [],
  changeRequestsUnavailable: false, profilesById: {}, changePhotoUrls: {},
  recipient: null, accepting: null,
  authMode: "login", photoUrls: {}, photoNotice: "",
  expanded: new Set(), expandedParents: new Set(), expandAll: false,
  expandedTreeId: null, expansionKey: null, activeView: "tree",
  selectedPersonId: null, detailsOpen: false, detailsPersonId: null,
  mePickerOpen: false,
};

function say(id, text, isError = false) {
  const el = $(id);
  el.textContent = text || "";
  el.classList.toggle("error", isError);
}
const appSay = (t, e) => say("appMessage", t, e);
// One OWNED tree per user; trees shared with you don't count.
const ownTree = () =>
  state.trees.find((t) => t.owner_id === state.user?.id) || null;
// The person in the current tree linked to my login ("this is me").
const mePerson = () => linkedPerson(state.persons, state.user?.id);
const isOwnCurrentTree = () =>
  Boolean(state.currentTree && state.user &&
          state.currentTree.owner_id === state.user.id);
// Unique, searchable label for picker/search datalists (namesakes differ
// by birth year / generation / short id).
function personOptionLabel(person) {
  const bits = [];
  if (person.birth_date) bits.push(`b. ${person.birth_date.slice(0, 4)}`);
  if (person.generation) bits.push(`gen ${person.generation}`);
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
               display_name: displayName || "Demo User", is_discoverable: true },
    otherUsers: [{ id: cousinId, username: "demo_cousin",
                   display_name: "Demo Cousin", is_discoverable: true }],
    trees: [
      { id: treeId, owner_id: uid, name: "My family (demo)",
        description: "", visibility: "private", root_person_id: rootId },
      { id: cousinTreeId, owner_id: cousinId, name: "Cousin's family (demo)",
        description: "", visibility: "private", root_person_id: cousinPersonaId },
    ],
    persons: [
      person(fatherId, treeId, "Demo", "Grandfather", { birth_date: "1940-01-01" }),
      person(rootId, treeId, displayName?.split(" ")[0] || "Demo", "User",
             { linked_user_id: uid }),
      person(cousinPersonaId, cousinTreeId, "Demo", "Grandfather",
             { birth_date: "1940-01-01" }),
    ],
    parentChild: [{ tree_id: treeId, parent_id: fatherId, child_id: rootId }],
    partnerships: [],
    requests: [{
      id: crypto.randomUUID(), requester_id: cousinId, recipient_id: uid,
      requester_tree_id: cousinTreeId, requester_person_id: cousinPersonaId,
      recipient_tree_id: null, recipient_person_id: null,
      relationship_type: "same_person", relationship_detail: "",
      message: "Demo request: I think the grandfather in my tree is the same person as in yours.",
      status: "pending",
      requester_person_name: "Demo Grandfather",
      requester_tree_name: "Cousin's family (demo)",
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
    const owned = demo.trees.filter((t) => t.owner_id === state.user.id);
    state.trees = owned.slice(0, 1); // one tree per user
    return;
  }
  const { data: profile, error } = await supabase
    .from("profiles").select("*").eq("id", state.user.id).single();
  if (error) throw error;
  state.profile = profile;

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
      state.photoNotice =
        `${paths.length} photo(s) are recorded in this tree but ` +
        `${failed || paths.length - Object.keys(state.photoUrls).length} ` +
        `could not be loaded from storage — check the person-photos ` +
        `bucket / re-import with the resimler/ files.`;
    }
  } catch (e) {
    console.warn("Photo signed URLs failed:", e);
    state.photoNotice =
      `${paths.length} photo(s) are recorded in this tree but could ` +
      `not be loaded from storage (${e.message}).`;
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
  const [persons, links, partners] = await Promise.all([
    supabase.from("persons").select("*").eq("tree_id", treeId)
      .order("birth_date", { nullsFirst: false }),
    supabase.from("parent_child").select("*").eq("tree_id", treeId),
    supabase.from("partnerships").select("*").eq("tree_id", treeId),
  ]);
  for (const r of [persons, links, partners]) if (r.error) throw r.error;
  state.persons = persons.data;
  state.parentChild = links.data;
  state.partnerships = partners.data;
  const linkedIds = [...new Set(state.persons
    .map((person) => person.linked_user_id)
    .filter((id) => id && id !== state.user.id))];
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
  await Promise.all([loadTreeData(), loadRequestsAndConnections()]);
  renderAll();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderSession() {
  $("sessionBox").innerHTML = state.user
    ? `<span>${esc(state.profile?.display_name || state.user.email)}
         <small>@${esc(state.profile?.username || "")}</small></span>
       <button id="logoutBtn" type="button">Log out</button>`
    : "";
  $("logoutBtn")?.addEventListener("click", logout);
  $("authView").hidden = Boolean(state.user);
  $("appView").hidden = !state.user;
  $("demoBanner").hidden = isLive;
}

function renderTrees() {
  const own = ownTree();
  const shared = state.trees.filter((t) => t.owner_id !== state.user.id);
  const item = (t, label) => `
        <li data-tree="${t.id}" class="${t.id === state.currentTree?.id ? "active" : ""}">
          <strong>${esc(t.name)}</strong>
          <small>${esc(t.visibility)} · ${label}</small>
        </li>`;
  $("treeList").innerHTML = own
    ? item(own, "yours")
    : `<li class="muted">No tree yet — create yours, or import one.</li>`;
  $("sharedTreesHeading").hidden = !shared.length;
  $("sharedTreeList").innerHTML =
    shared.map((t) => item(t, "shared with you")).join("");
  document.querySelectorAll("[data-tree]").forEach((li) =>
    li.addEventListener("click", async () => {
      state.currentTree = state.trees.find((t) => t.id === li.dataset.tree);
      await loadTreeData();
      renderAll();
    }));
  // One tree per user: no "+ New" once you own one.
  $("newTreeBtn").hidden = Boolean(own);
  if (own) $("newTreeForm").hidden = true;
  $("currentTreeName").textContent = state.currentTree?.name || "Select a tree";
  const photoCount = state.persons.filter((p) => p.photo_path).length;
  $("currentTreeMeta").textContent = state.currentTree
    ? `${state.persons.length} people · ${photoCount} with photos · ` +
      `${state.currentTree.visibility} tree`
    : "";
  renderMeBanner();
  if (state.profile) {
    $("discoverableToggle").checked = Boolean(state.profile.is_discoverable);
    const me = mePerson();
    $("profileLine").textContent =
      `You are @${state.profile.username}` +
      (me && isOwnCurrentTree()
        ? `, linked to ${fullName(me)} in your tree.`
        : ".") +
      ` Relatives can only request a connection while this is on.`;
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
    ? `★ You are ${fullName(me)} in this tree`
    : "Which person are you?";
  $("meBannerText").textContent = me
    ? "The space view starts from you. Wrong person? Change it here, " +
      "or from anyone's Details panel."
    : "Link your login to your person in this tree and the space view " +
      "will start from you — parents, spouse and children around you.";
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
    appSay(`★ You are ${fullName(person)} — the tree now starts from you.`);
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
    canvas.innerHTML = `<p class="muted">Create a tree to get started.</p>`;
    return;
  }
  if (!state.persons.length) {
    canvas.innerHTML = `<p class="muted">No people yet. Add the first person
      in the People tab.</p>`;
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
      ? `<p class="muted small">${state.persons.length - seen.size} person(s) ` +
        `not linked to a parent yet — see the People tab.</p>` : "");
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
// Space view focus: me when linked, else the tree root.
function focusPersonId(graph = currentGraph()) {
  return mePerson()?.id || currentRootId(graph);
}
// Start from me (parents + siblings + spouse + children) or, until me is
// linked, from the root (root + spouse + children). Never the whole tree.
function resetExpansion() {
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
    stage.innerHTML = `<p class="tree-empty">${state.currentTree
      ? "No people yet. Add the first person in the People tab, or import your Excel file."
      : "Create your tree to get started."}</p>`;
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
    ? `${state.persons.length} people · ${photoCount} with photos.`
    : `${state.persons.length} people · 0 with photos — no photos in ` +
      `this tree; re-import selecting the resimler/ files to add them.`;
  $("treeCenterMe").textContent = mePerson()
    ? "★ Center on me" : "Center on root";
  if (state.activeView !== "tree") return; // lazy: build when tab shown
  if (tree3dFailed) { showTreeFallback(); return; }
  try {
    if (!tree3d) {
      if (!tree3dLoading) {
        stage.innerHTML = `<p class="tree-empty">Loading the 3D tree…</p>`;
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
    showTreeFallback(
      "3D view could not load (WebGL or network) — showing the list view.");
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
function toggleChildren(personId) {
  materialiseExpansion();
  if (state.expanded.has(personId)) state.expanded.delete(personId);
  else state.expanded.add(personId);
  refreshTree3D().then(() =>
    tree3d?.focusPerson(personId, { gentle: true }));
  updateDetailsToggleButtons(personId);
}
function toggleParents(personId) {
  materialiseExpansion();
  if (state.expandedParents.has(personId)) {
    state.expandedParents.delete(personId);
  } else {
    state.expandedParents.add(personId);
  }
  refreshTree3D().then(() =>
    tree3d?.focusPerson(personId, { gentle: true }));
  updateDetailsToggleButtons(personId);
}

// Node gestures (see interaction.js for the pure state logic):
//   click unselected -> select + Details; click selected -> children;
//   right-click / long-press -> parents; empty click / Esc -> deselect.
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
    } else if (action === "toggle-children") {
      toggleChildren(state.selectedPersonId);
    } else if (action === "toggle-parents") {
      toggleParents(state.selectedPersonId);
    } else if (action === "hint-no-children") {
      treeToast("No children in this tree");
    } else if (action === "hint-no-parents") {
      treeToast("No parents in this tree");
    } else if (action === "focus-gentle") {
      tree3d?.focusPerson(state.selectedPersonId, { gentle: true });
    } else if (action === "focus") {
      tree3d?.focusPerson(state.selectedPersonId);
    }
  }
  return result;
}

function handleNodeGesture({ type, personId }) {
  applyInteraction({ type, personId });
}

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
  const kidsShown = state.expandAll || state.expanded.has(personId);
  const parentsShown = state.expandAll ||
    state.expandedParents.has(personId);
  return {
    children: !kids.length ? "No children"
      : `${kidsShown ? "Hide" : "Show"} children (${kids.length})`,
    childrenDisabled: !kids.length,
    parents: !parents.length ? "No parents"
      : `${parentsShown ? "Hide" : "Show"} parents (${parents.length})`,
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
              title="Remove this link (does not delete the person)">Unlink</button>` : ""}
        </div>`;
      }).join("") : `<p class="muted small">None in this tree.</p>`}
      ${editable ? `
        <div class="rel-add">
          <input id="relSearch-${kind}" list="relList-${kind}"
                 placeholder="Search existing person…" autocomplete="off" />
          <datalist id="relList-${kind}">${state.persons
            .filter((p) => p.id !== personId)
            .map((p) => `<option value="${esc(personOptionLabel(p))}"></option>`)
            .join("")}</datalist>
          <button type="button" class="small" data-rel-add="${kind}">Add</button>
        </div>
        <div class="rel-new">
          <input id="relNewFirst-${kind}" placeholder="New: first name" />
          <input id="relNewLast-${kind}" placeholder="Last name" />
          <button type="button" class="small" data-rel-create="${kind}">
            Create &amp; link</button>
        </div>` : ""}
    </div>`;

  $("personDetailsBody").innerHTML = `
    ${url ? `<img class="details-photo" src="${esc(url)}" alt="" />`
          : `<div class="details-photo details-initials">${esc(initials(person))}</div>`}
    <h2>${esc(fullName(person))}</h2>
    ${years ? `<p class="details-years">${esc(years)}</p>` : ""}
    ${person.linked_user_id === state.user?.id
      ? `<p class="details-years you-badge">★ This is you</p>`
      : isOwnCurrentTree()
        ? `<button type="button" class="primary details-me"
             data-set-me="${person.id}">★ This is me</button>` : ""}
    ${approverId ? `<p class="conflict-note">🔗 This person is connected
      to <strong>${esc(approverLabel(approverId))}</strong>. Edits, photo
      and relationship changes will be sent to them for approval instead
      of applying straight away.</p>` : ""}
    ${!isLive && editable ? `<p class="muted small">Demo mode: edits
      apply locally in this browser; change approvals need the live app.</p>` : ""}
    <div class="row details-toggle-row">
      <button type="button" id="detailsToggleChildren"
        ${toggleLabels.childrenDisabled ? "disabled" : ""}>
        ${esc(toggleLabels.children)}</button>
      <button type="button" id="detailsToggleParents"
        ${toggleLabels.parentsDisabled ? "disabled" : ""}>
        ${esc(toggleLabels.parents)}</button>
    </div>
    <p class="muted small">Tip: click ${esc(fullName(person))} again in
      the tree to toggle children; right-click (or long-press) for
      parents.</p>
    <dl class="details-rows">
      ${row("Born", [person.birth_date, person.birth_place]
        .filter(Boolean).join(" · "))}
      ${row("Died", [person.death_date, person.death_place]
        .filter(Boolean).join(" · "))}
      ${row("Gender", person.gender)}
      ${row("Maiden name", person.maiden_name)}
      ${row("Generation", person.generation)}
      ${row("Phone", person.phone)}
      ${row("Email", person.email)}
      ${row("Notes", person.notes)}
    </dl>
    ${editable ? `
    <div class="details-actions">
      <div class="row">
        <button type="button" id="detailsEditBtn">✏️ Edit info</button>
        <button type="button" class="danger" id="detailsDeleteBtn">
          Delete person</button>
      </div>
      <label class="small">${person.photo_path ? "Replace photo" : "Add photo"}
        <input id="detailsPhotoFile" type="file" accept="image/*" /></label>
      <div class="row">
        <button type="button" id="detailsPhotoBtn">
          ${person.photo_path ? "Upload new photo" : "Upload photo"}</button>
        ${person.photo_path
          ? `<button type="button" class="danger" id="detailsPhotoRemoveBtn">
               Remove photo</button>` : ""}
      </div>
    </div>
    <form id="detailsEditForm" class="edit-form" hidden>
      <h4>Edit ${esc(fullName(person))}</h4>
      <label>First name <input id="eFirst" required
        value="${esc(person.first_name)}" /></label>
      <label>Last name <input id="eLast"
        value="${esc(person.last_name || "")}" /></label>
      <label>Maiden name <input id="eMaiden"
        value="${esc(person.maiden_name || "")}" /></label>
      <label>Gender
        <select id="eGender">
          <option value="">—</option>
          ${["female", "male", "other", "unknown"].map((g) =>
            `<option value="${g}" ${person.gender === g ? "selected" : ""}>
               ${g[0].toUpperCase() + g.slice(1)}</option>`).join("")}
        </select></label>
      <label>Born <input id="eBirth" type="date"
        value="${esc(person.birth_date || "")}" /></label>
      <label>Birth place <input id="eBirthPlace"
        value="${esc(person.birth_place || "")}" /></label>
      <label class="check"><input type="checkbox" id="eLiving"
        ${person.is_living ? "checked" : ""} /> Living</label>
      <label>Died <input id="eDeath" type="date"
        value="${esc(person.death_date || "")}" /></label>
      <label>Death place <input id="eDeathPlace"
        value="${esc(person.death_place || "")}" /></label>
      <label>Phone <input id="ePhone" value="${esc(person.phone || "")}" /></label>
      <label>Email <input id="eEmail" type="email"
        value="${esc(person.email || "")}" /></label>
      <label>Generation <input id="eGeneration" type="number" min="1" max="99"
        value="${esc(person.generation ?? "")}" /></label>
      <label>Notes <textarea id="eNotes" rows="3">${esc(person.notes || "")}</textarea></label>
      <p class="message" id="detailsEditMessage" role="status"></p>
      <div class="row">
        <button class="primary" type="submit">
          ${approverId ? "Send change for approval" : "Save changes"}</button>
        <button type="button" id="detailsEditCancel">Cancel</button>
      </div>
    </form>` : ""}
    ${relSection("Parents", "parent", graph.parentsOf.get(personId) || [])}
    ${relSection("Spouse / partner", "spouse", graph.spousesOf.get(personId) || [])}
    ${relSection("Children", "child", graph.childrenOf.get(personId) || [])}`;
  $("personDetails").hidden = false;

  $("detailsToggleChildren").addEventListener("click", () =>
    applyInteraction({ type: "key-children" }));
  $("detailsToggleParents").addEventListener("click", () =>
    applyInteraction({ type: "parents",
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
    try { await fn(e); } catch (err) { appSay(err.message, true); }
  };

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
    });
    if (!ok) return say("detailsEditMessage", errors.join(" "), true);
    const fields = diffPerson(person, values);
    if (!Object.keys(fields).length) {
      return say("detailsEditMessage", "Nothing changed.");
    }
    const result = await submitPersonChange({
      person, changeType: "update_person", payload: { fields },
      direct: () => directUpdatePerson(person, fields),
    });
    if (result === "applied") appSay("Saved.");
    await refreshAndReopen(personId);
  }));

  $("detailsPhotoBtn").addEventListener("click", guard(async () => {
    const file = $("detailsPhotoFile").files?.[0];
    if (!file) return appSay("Choose a photo file first.", true);
    if (!file.type.startsWith("image/")) {
      return appSay("That file is not an image.", true);
    }
    await submitPhotoChange(person, file);
    await refreshAndReopen(personId);
  }));
  $("detailsPhotoRemoveBtn")?.addEventListener("click", guard(async () => {
    if (!confirm(`Remove the photo of ${fullName(person)}?`)) return;
    await submitRemovePhoto(person);
    await refreshAndReopen(personId);
  }));

  $("detailsDeleteBtn").addEventListener("click", guard(async () => {
    if (person.linked_user_id === state.user.id) {
      return appSay("This is you — link your account to someone else " +
        "(★ This is me on another person) before deleting.", true);
    }
    if (!confirm(`Delete ${fullName(person)} from this tree? ` +
        `Their parent/child/spouse links are removed too.`)) return;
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
      appSay(`Deleting ${fullName(person)} also unlinks ` +
        `${fullName(sharedRelative)}, who is connected to ` +
        `${approverLabel(approverFor(sharedRelative))} — sent for approval.`);
      await refreshAndReopen(personId);
      return;
    }
    const result = await submitPersonChange({
      person, changeType: "delete_person",
      direct: () => directDeletePerson(person),
    });
    if (result === "applied") {
      appSay(`${fullName(person)} deleted.`);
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
    if (related.id === personId) throw new Error("Pick a different person.");
    if (kind === "parent" &&
        wouldCreateCycle(state.parentChild, related.id, personId)) {
      throw new Error("That would create a cycle in the family tree.");
    }
    if (kind === "child" &&
        wouldCreateCycle(state.parentChild, personId, related.id)) {
      throw new Error("That would create a cycle in the family tree.");
    }
    const existing = kind === "parent"
      ? (graph.parentsOf.get(personId) || []).includes(related.id)
      : kind === "child"
        ? (graph.childrenOf.get(personId) || []).includes(related.id)
        : (graph.spousesOf.get(personId) || []).includes(related.id);
    if (existing) throw new Error("That link already exists.");
  };
  const afterLink = async (kind, result) => {
    if (result === "applied") {
      appSay("Link added.");
      if (kind === "child") state.expanded.add(personId);
      if (kind === "parent") state.expandedParents.add(personId);
    }
    await refreshAndReopen(personId);
  };

  document.querySelectorAll("[data-unlink]").forEach((b) =>
    b.addEventListener("click", guard(async () => {
      const [kind, relatedId] = b.dataset.unlink.split(":");
      const related = graph.byId.get(relatedId);
      if (!related) return;
      if (!confirm(`Remove the link between ${fullName(person)} and ` +
          `${fullName(related)}? Neither person is deleted.`)) return;
      const result = await submitRelationshipChange(
        `remove_${kind}`, person, related);
      if (result === "applied") appSay("Link removed.");
      await refreshAndReopen(personId);
    })));

  document.querySelectorAll("[data-rel-add]").forEach((b) =>
    b.addEventListener("click", guard(async () => {
      const kind = b.dataset.relAdd;
      const related = findPersonByLabel($(`relSearch-${kind}`).value);
      if (!related) {
        return appSay("Pick a person from the search list first.", true);
      }
      checkLink(kind, related);
      const result = await submitRelationshipChange(
        `add_${kind}`, person, related);
      await afterLink(kind, result);
    })));

  document.querySelectorAll("[data-rel-create]").forEach((b) =>
    b.addEventListener("click", guard(async () => {
      const kind = b.dataset.relCreate;
      const first = $(`relNewFirst-${kind}`).value.trim();
      const last = $(`relNewLast-${kind}`).value.trim();
      if (!first) return appSay("Give the new person a first name.", true);
      const related = await createPersonInline(first, last);
      const result = await submitRelationshipChange(
        `add_${kind}`, person, related);
      if (result === "requested") {
        appSay(`${fullName(related)} was created; the link itself ` +
          `waits for approval.`);
      }
      await afterLink(kind, result);
    })));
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
    say("treeNotice", `Nobody matching “${$("treeSearch").value}”.`, true);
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
  return detectApprover({
    person, currentUserId: state.user.id,
    connections: state.connections,
    connectionRequests: state.requests, treeOwners,
  });
}
const usernameFor = (userId) =>
  state.profilesById[userId]?.username || null;
const approverLabel = (userId) => {
  const username = usernameFor(userId);
  return username ? `@${username}` : "another user";
};

async function createChangeRequest({ anchor, changeType, payload, related }) {
  const summary = buildChangeSummary({
    changeType, personName: fullName(anchor), payload,
    relatedName: related ? fullName(related) : "",
    requesterUsername: state.profile?.username || "",
  });
  const { error } = await supabase.rpc("create_change_request", {
    p_tree_id: state.currentTree.id, p_person_id: anchor.id,
    p_change_type: changeType, p_payload: payload,
  });
  if (error) {
    if (error.code === "PGRST202" ||
        /create_change_request|schema cache|not find/i.test(error.message || "")) {
      throw new Error("Change approvals are not set up yet — run " +
        "supabase/change-requests.sql in the Supabase SQL Editor, then retry.");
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
  appSay(`This person is connected to ${approverLabel(approverId)} — ` +
    `your change was sent for their approval.`);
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
    .eq("id", person.id).eq("tree_id", state.currentTree.id);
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
    .eq("id", person.id).eq("tree_id", state.currentTree.id);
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
  appSay(`This involves a person connected to ` +
    `${approverLabel(plan.approverId)} — your change was sent for ` +
    `their approval.`);
  return "requested";
}

async function createPersonInline(firstName, lastName) {
  const treeId = state.currentTree.id;
  if (!isLive) {
    const person = { id: crypto.randomUUID(), tree_id: treeId,
      first_name: firstName, last_name: lastName, maiden_name: "",
      birth_date: null, birth_place: "", death_date: null, death_place: "",
      is_living: true, phone: "", email: "", generation: null,
      gender: null, notes: "", photo_path: null, photo_data: null,
      linked_user_id: null };
    demo.persons.push(person);
    demoSave(demo);
    return person;
  }
  const { data, error } = await supabase.from("persons").insert({
    tree_id: treeId, created_by: state.user.id,
    first_name: firstName, last_name: lastName,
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
    appSay("Photo updated.");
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
  appSay(`This person is connected to ${approverLabel(approverId)} — ` +
    `the new photo was sent for their approval.`);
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
  if (result === "applied") appSay("Photo removed.");
  return result;
}

// --- change request cards ----------------------------------------------------
function changeRequestCard(r, incoming) {
  const otherId = incoming ? r.requester_id : r.approver_id;
  const other = state.profilesById[otherId]
    ? `${esc(state.profilesById[otherId].display_name)} ` +
      `(@${esc(state.profilesById[otherId].username)})`
    : "Another user";
  const photoPath = r.change_type === "set_photo"
    ? r.payload?.photo_path : null;
  return `<div class="request">
    <strong>${incoming ? "From" : "To"} ${other}</strong>
    <div>${esc(r.summary)}</div>
    <div class="small muted">Status: ${esc(r.status)} ·
      ${esc(new Date(r.created_at).toLocaleString())}</div>
    ${incoming && r.status === "pending" && photoPath
      ? `<img class="change-photo-preview" data-change-photo="${esc(photoPath)}"
           alt="Proposed new photo" />` : ""}
    ${incoming && r.status === "pending" ? `<div class="row">
        <button class="primary" data-change-approve="${r.id}" type="button">Approve</button>
        <button class="danger" data-change-reject="${r.id}" type="button">Reject</button>
      </div>` : ""}
    ${!incoming && r.status === "pending"
      ? `<div class="row"><button data-change-cancel="${r.id}" type="button">Cancel request</button></div>`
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
    else img.alt = "Photo preview unavailable";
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
    appSay(action === "approve"
      ? "Change approved and applied in their tree."
      : action === "reject" ? "Change request rejected."
      : "Change request cancelled.");
  } catch (e) { appSay(e.message, true); }
}


function renderPeople() {
  const options = state.persons.map(
    (p) => `<option value="${p.id}">${esc(fullName(p))}</option>`).join("");
  $("pParent").innerHTML = `<option value="">— none —</option>` + options;
  $("pSpouse").innerHTML = `<option value="">— none —</option>` + options;
  $("myPersona").innerHTML = options ||
    `<option value="">Add a person to your tree first</option>`;
  $("peopleList").innerHTML = state.persons.length
    ? state.persons.map((p) => `<li class="person-row" data-person="${p.id}"
        title="Open details">${avatarHtml(p)}
        <span><strong>${esc(fullName(p))}</strong>${p.linked_user_id === state.user?.id ? ' <span class="you-badge">★ you</span>' : ""}
        <small>${esc([p.birth_date, p.birth_place].filter(Boolean).join(" · ") || "—")}</small></span></li>`).join("")
    : `<li class="muted">Nobody here yet.</li>`;
  document.querySelectorAll("[data-person]").forEach((li) =>
    li.addEventListener("click", () => openPersonDetails(li.dataset.person)));
}

function requestCard(r, incoming) {
  const other = r.other_profile
    ? `${esc(r.other_profile.display_name)} (@${esc(r.other_profile.username)})`
    : (incoming ? "Another user" : "The other user");
  const persona = incoming ? r.requester_person_name : r.recipient_person_name;
  const tree = incoming ? r.requester_tree_name : r.recipient_tree_name;
  const rel = r.relationship_type
    ? ` Proposed: their persona is <strong>${esc(RELATIONSHIP_LABELS[r.relationship_type] || r.relationship_type)}</strong> yours.`
    : "";
  return `<div class="request">
    <strong>${incoming ? "From" : "To"} ${other}</strong>
    <div class="small muted">Status: ${esc(r.status)}
      ${persona ? ` · Persona: ${esc(persona)}${tree ? ` (${esc(tree)})` : ""}` : ""}</div>
    ${r.message ? `<p>${esc(r.message)}</p>` : ""}
    ${incoming && r.status === "pending" ? `<p class="small">${rel}</p>
      <div class="row">
        <button class="primary" data-accept="${r.id}" type="button">Define connection &amp; accept</button>
        <button class="danger" data-decline="${r.id}" type="button">Decline</button>
      </div>` : ""}
    ${!incoming && r.status === "pending"
      ? `<div class="row"><button data-cancel="${r.id}" type="button">Cancel request</button></div>`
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
    ? `<p class="muted">Change approvals are not set up yet — run
         <code>supabase/change-requests.sql</code> in the Supabase SQL
         Editor.</p>`
    : incomingChanges.length
      ? incomingChanges.map((r) => changeRequestCard(r, true)).join("")
      : `<p class="muted">No change requests waiting for you.</p>`;
  $("outgoingChangeRequests").innerHTML = outgoingChanges.length
    ? outgoingChanges.map((r) => changeRequestCard(r, false)).join("")
    : `<p class="muted">You haven't sent any change requests. Editing a
         person connected to another user creates one.</p>`;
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
  $("pendingBadge").textContent = pending || "";
  $("incomingRequests").innerHTML = incoming.length
    ? incoming.map((r) => requestCard(r, true)).join("")
    : `<p class="muted">No incoming requests.</p>`;
  $("sentRequests").innerHTML = sent.length
    ? sent.map((r) => requestCard(r, false)).join("")
    : `<p class="muted">You haven't sent any requests.</p>`;
  $("treeConnections").innerHTML = state.connections
    .filter((c) => c.status === "active")
    .map((c) => `<div class="request">
        🌳 <strong>${esc(c.person_a_name)}</strong> (${esc(c.tree_a_name)})
        is ${esc(RELATIONSHIP_LABELS[c.relationship_type] || c.relationship_type)}
        <strong>${esc(c.person_b_name)}</strong> (${esc(c.tree_b_name)})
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
    throw new Error("You already have a family tree — each user has one " +
      "tree. Importing again replaces it.");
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
  const messages = ["Person added."];
  const byId = Object.fromEntries(state.persons.map((p) => [p.id, p]));
  if (form.parentId && byId[form.parentId]) {
    const result = await submitRelationshipChange(
      "add_child", byId[form.parentId], created);
    if (result === "requested") {
      messages.push("Parent link sent for approval.");
    }
  }
  if (form.spouseId && byId[form.spouseId]) {
    const result = await submitRelationshipChange(
      "add_spouse", byId[form.spouseId], created);
    if (result === "requested") {
      messages.push("Spouse link sent for approval.");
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
    throw new Error("Create your tree first — only its owner can offer it for a connection.");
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
    appSay(status === "declined" ? "Request declined." : "Request cancelled.");
  } catch (e) { appSay(e.message, true); }
}

async function openAcceptDialog(requestId) {
  state.accepting = state.requests.find((r) => r.id === requestId);
  const mine = ownTree() ? [ownTree()] : [];
  $("acceptTree").innerHTML = mine.length
    ? mine.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join("")
    : `<option value="">Create your tree first</option>`;
  $("acceptSummary").textContent =
    `${state.accepting.requester_person_name} (in “${state.accepting.requester_tree_name}”) ` +
    `wants to connect to a persona in your tree. You define who, and how they're related.`;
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
    : `<option value="">No people in this tree yet</option>`;
}

async function acceptRequest() {
  const treeId = $("acceptTree").value;
  const personId = $("acceptPersona").value;
  const relationship = $("acceptRelationship").value;
  const detail = $("acceptDetail").value.trim();
  const grantView = $("acceptGrantView").checked;
  if (!personId) throw new Error("Add a person to your tree first, then accept.");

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
      : reject(new Error("Excel reader loaded but did not initialise."));
    script.onerror = () => reject(new Error(
      "Could not load the Excel reader from the CDN. Check your " +
      "connection and select the file again to retry."));
    document.head.appendChild(script);
  });
}

const importSay = (t, e) => say("importStatus", t, e);

// One tree per user: importing over an existing owned tree is an explicit
// replace, gated on a confirm checkbox.
function updateImportGate() {
  const own = state.user ? ownTree() : null;
  const wrap = $("importReplaceWrap");
  if (!wrap) return;
  wrap.hidden = !own;
  if (own) {
    $("importReplaceText").textContent =
      `Replace my existing tree “${own.name}” — it and everyone in it ` +
      `will be deleted, then this import becomes my tree.`;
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
  importSay("Reading spreadsheet…");
  try {
    const XLSX = await loadSheetJs();
    const data = await file.arrayBuffer();
    const workbook = XLSX.read(data, { type: "array", cellDates: true });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) throw new Error("The workbook has no sheets.");
    const grid = XLSX.utils.sheet_to_json(sheet,
      { header: 1, defval: null, raw: true });
    const headers = (grid[0] || []).map((h) => String(h ?? ""));
    if (!looksLikeLegacySheet(headers)) {
      throw new Error(
        "This does not look like the legacy family sheet — expected " +
        "columns Nesil, Adi, Soyadi, Baba Adi, Anne Adi, … in row 1.");
    }
    const rows = [];
    grid.slice(1).forEach((cells, i) => {
      if (!cells || cells.every((c) => c === null || c === "")) return;
      const row = { _sheetRow: i + 2 };
      headers.forEach((h, j) => { if (h) row[h] = cells[j] ?? null; });
      rows.push(row);
    });
    if (!rows.length) throw new Error("No data rows found under the header.");
    importPlan = buildImportPlan(rows);
    renderImportPreview();
    updateImportGate();
    importSay(isLive
      ? "Preview ready — nothing has been written yet."
      : "Preview ready. Demo mode can preview but not import: " +
        "log in with a real account to write to the database.");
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
    `<tr><td>${esc(label)}</td><td>${esc(value)}</td></tr>`;
  const warnings = [...importPlan.warnings];
  if (s.fatherAmbiguous || s.motherAmbiguous || s.spouseAmbiguous) {
    warnings.push(
      `${s.fatherAmbiguous + s.motherAmbiguous + s.spouseAmbiguous} ` +
      `name(s) matched multiple rows (namesakes); a separate person was ` +
      `planned instead of guessing which row was meant.`);
  }
  if (s.birthYearOnly || s.birthUnknown || s.birthMalformed) {
    warnings.push(
      `${s.birthYearOnly} birth year(s) only, ${s.birthUnknown} unknown, ` +
      `${s.birthMalformed} unreadable — raw values are kept in notes.`);
  }
  if (s.deathUnknown) {
    warnings.push(`${s.deathUnknown} person(s) marked deceased with unknown death date.`);
  }
  if (s.skippedSelfLinks || s.skippedCycleLinks) {
    warnings.push(
      `${s.skippedSelfLinks + s.skippedCycleLinks} link(s) skipped ` +
      `(self-reference or cycle).`);
  }
  const own = ownTree();
  $("importPreview").innerHTML = `
    <strong>Preview — importing will ${own
      ? `REPLACE your existing tree “${esc(own.name)}” with`
      : "create your tree"} “${esc($("importTreeName").value.trim() || "Imported family tree")}”</strong>
    ${own ? `<p class="error">⚠️ Your current tree and everyone in it will
      be deleted first. Tick the confirmation below to proceed.</p>` : ""}
    <table>
      ${line("Spreadsheet rows", s.rows)}
      ${line("People from rows", s.rowPersons)}
      ${line("Created fathers (named, no row)", s.createdFathers)}
      ${line("Created mothers (named, no row)", s.createdMothers)}
      ${line("Created spouses (named, no row)", s.createdSpouses)}
      ${line("Total people to create", s.totalPersons)}
      ${line("Parent links", s.parentLinks)}
      ${line("Partnerships", s.partnerships)}
      ${line("Fathers matched to a row", s.fatherMatched)}
      ${line("Mothers matched (row or father's spouse)", s.motherMatched)}
      ${line("Spouses matched to a row", s.spouseMatched)}
      ${line("Photos referenced in sheet", s.photosReferenced)}
      ${photoMatch ? line("Selected photo files matched",
        `${photoMatch.matched.length} of ${photoFiles.length}`) : ""}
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
    importSay("Demo mode cannot import — log in with a real account " +
      "(Supabase connected) and try again. The preview above is exact.", true);
    return;
  }
  const treeName = $("importTreeName").value.trim() || "Imported family tree";
  const existing = ownTree();
  if (existing && !$("importReplaceConfirm").checked) {
    importSay("Tick the replace confirmation first — importing will " +
      "delete your existing tree.", true);
    return;
  }
  importBusy = true;
  $("importBtn").disabled = true;
  $("importReport").innerHTML = "";
  const plan = importPlan;
  const progress = { stage: "creating your tree", people: 0,
                     parentLinks: 0, partnerships: 0, photos: 0,
                     replaced: false };
  let tree = null;
  try {
    if (existing) {
      progress.stage = "deleting your existing tree (replace)";
      importSay(`Deleting your existing tree “${existing.name}”…`);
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

    progress.stage = "inserting people";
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
      (done, total) => importSay(`Inserting people… ${done}/${total}`));
    progress.people = inserted.length;
    const idByLegacy = Object.fromEntries(
      inserted.map((r) => [r.legacy_id, r.id]));
    const idByKey = {};
    for (const p of plan.persons) idByKey[p.key] = idByLegacy[p.legacy_id];
    if (plan.persons.some((p) => !idByKey[p.key])) {
      throw new Error("Some people were not returned after insert; " +
        "stopping before linking relationships.");
    }

    progress.stage = "inserting parent links";
    await insertChunks("parent_child", plan.parentLinks.map((l) => ({
      tree_id: treeId, parent_id: idByKey[l.parentKey],
      child_id: idByKey[l.childKey], created_by: state.user.id,
    })), null,
    (done, total) => importSay(`Linking parents… ${done}/${total}`));
    progress.parentLinks = plan.parentLinks.length;

    progress.stage = "inserting partnerships";
    await insertChunks("partnerships", plan.partnerships.map((l) => {
      const [a, b] = [idByKey[l.aKey], idByKey[l.bKey]].sort(); // schema: a < b
      return { tree_id: treeId, person_a_id: a, person_b_id: b,
               created_by: state.user.id };
    }), null,
    (done, total) => importSay(`Linking partners… ${done}/${total}`));
    progress.partnerships = plan.partnerships.length;

    // Point the tree at its earliest-generation person (best effort).
    if (plan.rootKey && idByKey[plan.rootKey]) {
      await supabase.from("family_trees")
        .update({ root_person_id: idByKey[plan.rootKey] }).eq("id", treeId);
    }

    // Photos: match selected files to Fotograf filenames, upload to the
    // private bucket at <tree_id>/<person_id>/<filename>.
    progress.stage = "uploading photos";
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
        importSay(`Uploading photos… ${uploaded + failures.length + 1}/${matched.length}`);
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
      photoReport = `<p>Photos: ${uploaded} uploaded, ` +
        `${unmatchedFiles.length} selected file(s) matched nobody, ` +
        `${missingFilenames.length} referenced photo(s) were not selected` +
        `${failures.length ? `, ${failures.length} failed` : ""}.</p>`;
    } else if (plan.stats.photosReferenced) {
      photoReport = `<p>Photos: none selected ` +
        `(${plan.stats.photosReferenced} referenced in the sheet).</p>`;
    }

    const s = plan.stats;
    $("importReport").innerHTML = `
      <div class="import-preview">
        <strong>Import complete 🌳</strong>
        <p>${progress.replaced ? "Replaced your old tree with" : "Created"}
          tree “${esc(treeName)}” with ${progress.people} people
          (${s.rowPersons} from rows, ${s.createdFathers} created fathers,
          ${s.createdMothers} created mothers, ${s.createdSpouses} created
          spouses), ${progress.parentLinks} parent links and
          ${progress.partnerships} partnerships.</p>
        ${photoReport}
        <p><strong>Next: tell the tree which person is you</strong> so
          the space view starts from you.</p>
        <div class="row">
          <button id="importPickMeBtn" class="primary" type="button">
            ★ Pick yourself in the tree</button>
          <button id="importViewTreeBtn" type="button">View imported tree</button>
          <button id="importDeleteTreeBtn" class="danger" type="button">
            Delete this imported tree</button>
        </div>
      </div>`;
    importSay("Import complete.");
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
        <strong>Import stopped while ${esc(progress.stage)}.</strong>
        <p>${esc(e.message)}</p>
        <p>Inserted so far: ${progress.people} people,
          ${progress.parentLinks} parent links,
          ${progress.partnerships} partnerships, ${progress.photos} photos.
          ${tree ? `These are in your tree “${esc(treeName)}”. You can ` +
            `delete it and retry the import.` :
            progress.replaced ? `Your previous tree was already deleted ` +
            `and no new tree was created — run the import again to ` +
            `recreate your tree from the spreadsheet.` :
            `No tree was created; your existing tree was not touched.`}</p>
        ${tree ? `<div class="row">
          <button id="importDeleteTreeBtn" class="danger" type="button">
            Delete the partial tree</button></div>` : ""}
      </div>`;
    importSay("Import failed — see the report below.", true);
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
    if (!confirm("Delete this imported tree and everyone in it? " +
                 "Uploaded photo files may remain in storage.")) return;
    try {
      const { error } = await supabase.from("family_trees")
        .delete().eq("id", treeId);
      if (error) throw error;
      $("importReport").innerHTML = "";
      importSay("Tree deleted — you have no tree now. You can import again.");
      if (state.currentTree?.id === treeId) state.currentTree = null;
      await refresh();
    } catch (e) { importSay(e.message, true); }
  });
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
function setAuthMode(mode) {
  state.authMode = mode;
  $("tabLogin").classList.toggle("active", mode === "login");
  $("tabSignup").classList.toggle("active", mode === "signup");
  $("displayNameField").hidden = mode !== "signup";
  $("usernameField").hidden = mode !== "signup";
  $("authSubmit").textContent = mode === "signup" ? "Create account" : "Log in";
  $("forgotPassword").hidden = mode !== "login";
  // Login: one identifier field (email OR username). Signup: email.
  $("emailLabel").textContent =
    mode === "signup" ? "Email" : "Email or username";
  $("email").type = mode === "signup" ? "email" : "text";
  $("email").autocomplete = mode === "signup" ? "email" : "username";
  $("email").placeholder =
    mode === "signup" ? "you@example.com" : "you@example.com or your_username";
  $("password").autocomplete =
    mode === "signup" ? "new-password" : "current-password";
}

async function loginWithUsername(username, password) {
  let res;
  try {
    res = await fetch(`${config.supabaseUrl}/functions/v1/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: config.supabaseAnonKey,
        Authorization: `Bearer ${config.supabaseAnonKey}`,
      },
      body: JSON.stringify({ identifier: username, password }),
    });
  } catch {
    throw new Error("Username login is not enabled yet — log in with " +
      "your email instead.");
  }
  if (res.status === 404) {
    throw new Error("Username login is not enabled yet — log in with " +
      "your email instead.");
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.access_token) {
    if (res.status === 401) throw new Error("Invalid login credentials");
    throw new Error("Username login is not enabled yet — log in with " +
      "your email instead.");
  }
  const { data, error } = await supabase.auth.setSession({
    access_token: body.access_token,
    refresh_token: body.refresh_token,
  });
  if (error) throw error;
  return data.user;
}

async function handleAuth(event) {
  event.preventDefault();
  say("authMessage", "");
  const identifier = $("email").value.trim();
  const password = $("password").value;
  try {
    if (!isLive) {
      if (state.authMode === "signup" || !demo) {
        demo = demoSeed(identifier, $("username").value.trim(),
                        $("displayName").value.trim());
        demoSave(demo);
      }
      state.user = demo.user;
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
        say("authMessage",
          "Account created — check your email to confirm, then log in.");
        setAuthMode("login");
        return;
      }
      state.user = data.user;
    } else {
      const id = classifyIdentifier(identifier);
      if (id.kind === "username") {
        if (!id.valid) throw new Error("Invalid login credentials");
        state.user = await loginWithUsername(id.value, password);
      } else {
        const { data, error } = await supabase.auth.signInWithPassword(
          { email: id.value, password });
        if (error) throw error;
        state.user = data.user;
      }
    }
    await refresh();
  } catch (e) { say("authMessage", e.message, true); }
}

async function handleForgotPassword() {
  const id = classifyIdentifier($("email").value);
  if (id.kind !== "email") {
    return say("authMessage",
      "Password reset works by email — enter your email address " +
      "(not your username), then tap Forgot password.", true);
  }
  const email = id.value;
  if (!isLive) {
    return say("authMessage",
      "Demo mode has no real accounts or email. Once Supabase is connected, " +
      "this sends a secure reset link to your email.", true);
  }
  try {
    // Supabase emails a one-time, expiring link back to this page. The
    // response is the same whether or not the email has an account, so
    // nobody can probe which emails are registered.
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin + window.location.pathname,
    });
    if (error) throw error;
    say("authMessage",
      "If that email has an account, a password-reset link is on its way.");
  } catch (e) { say("authMessage", e.message, true); }
}

function showResetForm() {
  $("authView").hidden = false;
  $("appView").hidden = true;
  $("authForm").hidden = true;
  $("resetForm").hidden = false;
}

async function handleResetPassword(event) {
  event.preventDefault();
  try {
    const { data, error } = await supabase.auth.updateUser({
      password: $("newPassword").value,
    });
    if (error) throw error;
    state.user = data.user;
    $("resetForm").hidden = true;
    $("authForm").hidden = false;
    history.replaceState(null, "", window.location.pathname);
    await refresh();
    appSay("Password updated — you're logged in.");
  } catch (e) { say("resetMessage", e.message, true); }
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
  renderAll();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function wire() {
  $("tabLogin").addEventListener("click", () => setAuthMode("login"));
  $("tabSignup").addEventListener("click", () => setAuthMode("signup"));
  $("authForm").addEventListener("submit", handleAuth);
  $("forgotPassword").addEventListener("click", handleForgotPassword);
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
  $("treeExpandAll").addEventListener("click", () => {
    state.expandAll = true;
    refreshTree3D();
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
      return appSay("Pick your person from the search list first.", true);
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
      appSay("Tree created.");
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
      appSay(e.target.checked
        ? "Relatives can now find you by username."
        : "You're no longer findable by username.");
    } catch (err) { appSay(err.message, true); }
  });

  $("personForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.currentTree) return appSay("Create a tree first.", true);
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
            <button type="button" data-recipient="${u.id}">Connect…</button></li>`).join("")
        : `<li class="muted">Nobody found. They need “findable by relatives” on.</li>`;
      document.querySelectorAll("[data-recipient]").forEach((b) =>
        b.addEventListener("click", async () => {
          state.recipient = users.find((u) => u.id === b.dataset.recipient);
          const mine = ownTree();
          const persons = mine ? await personsOfTree(mine.id).catch(() => []) : [];
          $("myPersona").innerHTML = persons.length
            ? persons.map((p) =>
                `<option value="${p.id}">${esc(fullName(p))}</option>`).join("")
            : `<option value="">Add a person to your tree first</option>`;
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
      appSay("Connection request sent. They'll choose their persona and define the link.");
    } catch (err) { appSay(err.message, true); }
  });

  $("acceptTree").addEventListener("change", fillAcceptPersonas);
  $("acceptCancel").addEventListener("click", () => $("acceptDialog").close());
  $("acceptForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await acceptRequest();
      $("acceptDialog").close();
      await refresh();
      appSay("Trees connected 🌳");
    } catch (err) { appSay(err.message, true); }
  });
}

async function init() {
  wire();
  setAuthMode("login");
  if (isLive) {
    const { createClient } = await import(
      "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm");
    supabase = createClient(config.supabaseUrl, config.supabaseAnonKey);
    const { data } = await supabase.auth.getSession();
    state.user = data.session?.user || null;
    supabase.auth.onAuthStateChange((event, session) => {
      state.user = session?.user || null;
      if (event === "PASSWORD_RECOVERY") { showResetForm(); return; }
      if (!state.user) renderAll();
    });
    if (window.location.hash.includes("type=recovery")) showResetForm();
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
}

init();

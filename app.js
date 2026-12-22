// Soy Ağacı UI — vanilla JS + Supabase (Auth + Postgres + RLS).
// With no keys in config.js it runs in demo mode (localStorage only),
// so the whole flow — including accepting a connection request and
// defining the persona-to-persona link — can be tried before setup.

import { buildImportPlan, matchPhotoFiles, looksLikeLegacySheet }
  from "./importer.js";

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
  requests: [], connections: [], recipient: null, accepting: null,
  authMode: "login",
};

function say(id, text, isError = false) {
  const el = $(id);
  el.textContent = text || "";
  el.classList.toggle("error", isError);
}
const appSay = (t, e) => say("appMessage", t, e);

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
    id, tree_id, first_name, last_name, birth_date: null, birth_place: "",
    death_date: null, gender: null, notes: "", ...extra,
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
      person(rootId, treeId, displayName?.split(" ")[0] || "Demo", "User"),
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
  };
}
let demo = isLive ? null : demoLoad();

// ---------------------------------------------------------------------------
// Data layer
// ---------------------------------------------------------------------------
async function loadProfileAndTrees() {
  if (!isLive) {
    state.profile = demo.profile;
    state.trees = demo.trees.filter((t) => t.owner_id === state.user.id);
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

async function loadTreeData() {
  if (!state.currentTree) {
    state.persons = []; state.parentChild = []; state.partnerships = [];
    return;
  }
  const treeId = state.currentTree.id;
  if (!isLive) {
    state.persons = demo.persons.filter((p) => p.tree_id === treeId);
    state.parentChild = demo.parentChild.filter((r) => r.tree_id === treeId);
    state.partnerships = demo.partnerships.filter((r) => r.tree_id === treeId);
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
    return;
  }
  const { data: requests, error } = await supabase
    .from("connection_requests").select("*")
    .or(`requester_id.eq.${state.user.id},recipient_id.eq.${state.user.id}`)
    .order("created_at", { ascending: false });
  if (error) throw error;

  // Attach the other side's public profile (username/name) where visible.
  const otherIds = [...new Set(requests.map((r) =>
    r.requester_id === state.user.id ? r.recipient_id : r.requester_id))];
  let profilesById = {};
  if (otherIds.length) {
    const { data: profiles } = await supabase
      .from("profiles").select("id, username, display_name").in("id", otherIds);
    profilesById = Object.fromEntries((profiles || []).map((p) => [p.id, p]));
  }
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
    state.currentTree = state.trees[0] || null;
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
  $("treeList").innerHTML = state.trees.length
    ? state.trees.map((t) => `
        <li data-tree="${t.id}" class="${t.id === state.currentTree?.id ? "active" : ""}">
          <strong>${esc(t.name)}</strong>
          <small>${esc(t.visibility)}${t.owner_id === state.user.id ? " · yours" : " · shared with you"}</small>
        </li>`).join("")
    : `<li class="muted">No trees yet — create your first one.</li>`;
  document.querySelectorAll("[data-tree]").forEach((li) =>
    li.addEventListener("click", async () => {
      state.currentTree = state.trees.find((t) => t.id === li.dataset.tree);
      await loadTreeData();
      renderAll();
    }));
  $("currentTreeName").textContent = state.currentTree?.name || "Select a tree";
  $("currentTreeMeta").textContent = state.currentTree
    ? `${state.persons.length} people · ${state.currentTree.visibility} tree`
    : "";
  if (state.profile) {
    $("discoverableToggle").checked = Boolean(state.profile.is_discoverable);
    $("profileLine").textContent =
      `You are @${state.profile.username}. Relatives can only request a ` +
      `connection while this is on.`;
  }
}

function spouseNames(personId) {
  const byId = Object.fromEntries(state.persons.map((p) => [p.id, p]));
  return state.partnerships
    .filter((r) => r.person_a_id === personId || r.person_b_id === personId)
    .map((r) => fullName(byId[r.person_a_id === personId ? r.person_b_id : r.person_a_id]))
    .filter(Boolean);
}

function renderTree() {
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
    return `<li><span class="person-node">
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

function renderPeople() {
  const options = state.persons.map(
    (p) => `<option value="${p.id}">${esc(fullName(p))}</option>`).join("");
  $("pParent").innerHTML = `<option value="">— none —</option>` + options;
  $("pSpouse").innerHTML = `<option value="">— none —</option>` + options;
  $("myPersona").innerHTML = options ||
    `<option value="">Add a person to your tree first</option>`;
  $("peopleList").innerHTML = state.persons.length
    ? state.persons.map((p) => `<li><strong>${esc(fullName(p))}</strong>
        <small>${esc([p.birth_date, p.birth_place].filter(Boolean).join(" · ") || "—")}</small></li>`).join("")
    : `<li class="muted">Nobody here yet.</li>`;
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
  const pending = incoming.filter((r) => r.status === "pending").length;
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
  if (!isLive) {
    const tree = { id: crypto.randomUUID(), owner_id: state.user.id, name,
      description: "", visibility: "private", root_person_id: null };
    demo.trees.push(tree);
    if (rootFirst) {
      const root = { id: crypto.randomUUID(), tree_id: tree.id,
        first_name: rootFirst, last_name: rootLast || "", birth_date: null,
        birth_place: "", death_date: null, gender: null, notes: "" };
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
  let personId;
  if (!isLive) {
    personId = crypto.randomUUID();
    demo.persons.push({ id: personId, ...person });
    if (form.parentId) demo.parentChild.push(
      { tree_id: treeId, parent_id: form.parentId, child_id: personId });
    if (form.spouseId) {
      const [a, b] = [personId, form.spouseId].sort();
      demo.partnerships.push({ id: crypto.randomUUID(), tree_id: treeId,
        person_a_id: a, person_b_id: b, status: "married" });
    }
    demoSave(demo);
    return;
  }
  const { data, error } = await supabase
    .from("persons").insert(person).select("id").single();
  if (error) throw error;
  personId = data.id;
  if (form.parentId) {
    const { error: e } = await supabase.from("parent_child").insert({
      tree_id: treeId, parent_id: form.parentId, child_id: personId,
      created_by: state.user.id,
    });
    if (e) throw e;
  }
  if (form.spouseId) {
    const [a, b] = [personId, form.spouseId].sort(); // schema: a < b
    const { error: e } = await supabase.from("partnerships").insert({
      tree_id: treeId, person_a_id: a, person_b_id: b,
      created_by: state.user.id,
    });
    if (e) throw e;
  }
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
  if (!state.currentTree || state.currentTree.owner_id !== state.user.id) {
    throw new Error("Select a tree you own — only the owner can offer it for a connection.");
  }
  if (!isLive) {
    const persona = state.persons.find((p) => p.id === myPersonId);
    demo.requests.push({
      id: crypto.randomUUID(), requester_id: state.user.id,
      recipient_id: recipient.id, requester_tree_id: state.currentTree.id,
      requester_person_id: myPersonId, recipient_tree_id: null,
      recipient_person_id: null, relationship_type: relationship || null,
      relationship_detail: "", message, status: "pending",
      requester_person_name: fullName(persona),
      requester_tree_name: state.currentTree.name,
      recipient_person_name: "", recipient_tree_name: "",
      created_at: new Date().toISOString(),
      other_profile: recipient,
    });
    demoSave(demo);
    return;
  }
  const { error } = await supabase.from("connection_requests").insert({
    requester_id: state.user.id, recipient_id: recipient.id,
    requester_tree_id: state.currentTree.id,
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
  const mine = state.trees.filter((t) => t.owner_id === state.user.id);
  $("acceptTree").innerHTML = mine.map(
    (t) => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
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
// Excel import (legacy aileAgaci.xlsx -> a brand-new tree)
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
    $("importBtn").disabled = false;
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
  $("importPreview").innerHTML = `
    <strong>Preview — importing will create a new tree
      “${esc($("importTreeName").value.trim() || "Imported family tree")}”</strong>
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
  importBusy = true;
  $("importBtn").disabled = true;
  $("importReport").innerHTML = "";
  const plan = importPlan;
  const progress = { stage: "creating the new tree", people: 0,
                     parentLinks: 0, partnerships: 0, photos: 0 };
  let tree = null;
  try {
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
        <p>Created tree “${esc(treeName)}” with ${progress.people} people
          (${s.rowPersons} from rows, ${s.createdFathers} created fathers,
          ${s.createdMothers} created mothers, ${s.createdSpouses} created
          spouses), ${progress.parentLinks} parent links and
          ${progress.partnerships} partnerships.</p>
        ${photoReport}
        <div class="row">
          <button id="importViewTreeBtn" type="button">View imported tree</button>
          <button id="importDeleteTreeBtn" class="danger" type="button">
            Delete this imported tree</button>
        </div>
      </div>`;
    importSay("Import complete.");
    wireImportReportButtons(treeId);
    state.currentTree = tree;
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
          ${tree ? `These are in the new tree “${esc(treeName)}” — your ` +
            `other trees were not touched. You can delete that tree and ` +
            `retry; a retry always creates another new tree, so partial ` +
            `data never duplicates into the same tree.` : ""}</p>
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
    $("importBtn").disabled = false;
  }
}

function wireImportReportButtons(treeId) {
  $("importViewTreeBtn")?.addEventListener("click", () => {
    document.querySelector('[data-view="tree"]')?.click();
  });
  $("importDeleteTreeBtn")?.addEventListener("click", async () => {
    if (!confirm("Delete this imported tree and everyone in it? " +
                 "Uploaded photo files may remain in storage.")) return;
    try {
      const { error } = await supabase.from("family_trees")
        .delete().eq("id", treeId);
      if (error) throw error;
      $("importReport").innerHTML = "";
      importSay("Imported tree deleted. You can run the import again.");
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
  $("password").autocomplete =
    mode === "signup" ? "new-password" : "current-password";
}

async function handleAuth(event) {
  event.preventDefault();
  say("authMessage", "");
  const email = $("email").value.trim();
  const password = $("password").value;
  try {
    if (!isLive) {
      if (state.authMode === "signup" || !demo) {
        demo = demoSeed(email, $("username").value.trim(),
                        $("displayName").value.trim());
        demoSave(demo);
      }
      state.user = demo.user;
      await refresh();
      return;
    }
    if (state.authMode === "signup") {
      const { data, error } = await supabase.auth.signUp({
        email, password,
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
      const { data, error } = await supabase.auth.signInWithPassword(
        { email, password });
      if (error) throw error;
      state.user = data.user;
    }
    await refresh();
  } catch (e) { say("authMessage", e.message, true); }
}

async function handleForgotPassword() {
  const email = $("email").value.trim();
  if (!email) return say("authMessage", "Enter your email first, then tap Forgot password.", true);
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
    }));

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
      await addPerson({
        first: $("pFirst").value.trim(), last: $("pLast").value.trim(),
        birth: $("pBirth").value, birthPlace: $("pBirthPlace").value.trim(),
        death: $("pDeath").value, gender: $("pGender").value,
        parentId: $("pParent").value, spouseId: $("pSpouse").value,
        notes: $("pNotes").value.trim(),
      });
      e.target.reset();
      await refresh();
      appSay("Person added.");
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

  $("userSearchBtn").addEventListener("click", async () => {
    try {
      const users = await searchUsers($("userSearch").value.trim());
      $("userResults").innerHTML = users.length
        ? users.map((u) => `<li><strong>${esc(u.display_name)}</strong>
            <small>@${esc(u.username)}</small>
            <button type="button" data-recipient="${u.id}">Connect…</button></li>`).join("")
        : `<li class="muted">Nobody found. They need “findable by relatives” on.</li>`;
      document.querySelectorAll("[data-recipient]").forEach((b) =>
        b.addEventListener("click", () => {
          state.recipient = users.find((u) => u.id === b.dataset.recipient);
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

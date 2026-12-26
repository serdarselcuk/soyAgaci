// Pure person-editing logic: validation, diffing, conflict detection and
// change-request summaries. No DOM / Supabase here so Node can test it;
// app.js does the actual writes and supabase/change-requests.sql mirrors
// the conflict rule + summary generation server-side (the server summary
// is authoritative — the client one is only a preview).

export const EDITABLE_FIELDS = [
  "first_name", "last_name", "maiden_name", "gender",
  "birth_date", "birth_place", "death_date", "death_place", "is_living",
  "phone", "email", "notes", "generation",
];

export const CHANGE_TYPES = [
  "update_person", "set_photo", "remove_photo",
  "add_parent", "remove_parent", "add_child", "remove_child",
  "add_spouse", "remove_spouse", "delete_person",
];

const GENDERS = ["female", "male", "other", "unknown"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const cleanText = (v) => String(v ?? "").trim();

// Normalise + validate an edit-form values object. Returns
// { ok, errors: [..], values } where values only carries editable fields,
// dates/gender/generation are null when blank, is_living is boolean.
const VALIDATION_MESSAGES = {
  "edit.generationInvalid":
    "Generation must be a whole number between 1 and 99.",
  "edit.genderInvalid": "Gender is not a valid choice.",
  "edit.birthDateInvalid": "Birth date is not a valid date.",
  "edit.deathDateInvalid": "Death date is not a valid date.",
  "edit.firstNameEmpty": "First name cannot be empty.",
  "edit.emailInvalid": "Email does not look like an email address.",
  "edit.deathBeforeBirth": "Death date cannot be before birth date.",
  "edit.livingWithDeath":
    "A living person cannot have a death date — untick “living” or clear the date.",
};

// translate(key) localises validation errors; default is English so
// existing callers/tests are unchanged. app.js passes i18n's t().
export function validatePersonEdit(input = {},
                                   translate = (key) =>
                                     VALIDATION_MESSAGES[key] || key) {
  const errors = [];
  const values = {};
  for (const field of EDITABLE_FIELDS) {
    if (!(field in input)) continue;
    const raw = input[field];
    if (field === "is_living") {
      values.is_living = Boolean(raw);
    } else if (field === "generation") {
      if (raw === null || raw === undefined || cleanText(raw) === "") {
        values.generation = null;
      } else {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 99) {
          errors.push(translate("edit.generationInvalid"));
        } else values.generation = n;
      }
    } else if (field === "gender") {
      const g = cleanText(raw).toLowerCase();
      if (!g) values.gender = null;
      else if (!GENDERS.includes(g)) errors.push(translate("edit.genderInvalid"));
      else values.gender = g;
    } else if (field === "birth_date" || field === "death_date") {
      const d = cleanText(raw);
      if (!d) values[field] = null;
      else if (!DATE_RE.test(d) || Number.isNaN(Date.parse(d))) {
        errors.push(translate(field === "birth_date"
          ? "edit.birthDateInvalid" : "edit.deathDateInvalid"));
      } else values[field] = d;
    } else {
      values[field] = cleanText(raw);
    }
  }
  if ("first_name" in values && !values.first_name) {
    errors.push(translate("edit.firstNameEmpty"));
  }
  if (values.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) {
    errors.push(translate("edit.emailInvalid"));
  }
  if (values.birth_date && values.death_date &&
      values.death_date < values.birth_date) {
    errors.push(translate("edit.deathBeforeBirth"));
  }
  if (values.is_living && values.death_date) {
    errors.push(translate("edit.livingWithDeath"));
  }
  return { ok: errors.length === 0, errors, values };
}

// Only the fields that actually changed vs the current person row.
// Returns {} when nothing changed.
export function diffPerson(person, values) {
  const diff = {};
  for (const field of EDITABLE_FIELDS) {
    if (!(field in values)) continue;
    const before = person?.[field] ?? null;
    const after = values[field] ?? null;
    // Text columns default to '' in the DB; treat '' and null as equal.
    const norm = (v) => (v === "" ? null : v);
    if (norm(before) !== norm(after)) diff[field] = after;
  }
  return diff;
}

// Who must approve edits to this persona, if anyone?
// A persona is shared when it is linked to another user, or an active
// tree_connection involves it and the other tree belongs to another user.
// Linked user wins over connection owner. Returns approver user id or null.
//
// connections: tree_connections rows (active ones are considered).
// connectionRequests: connection_requests rows, used to map a connection
//   to the other user (tree_connections rows carry no owner ids).
// treeOwners: optional { treeId: ownerId } map, used when available
//   (e.g. demo mode, or trees shared with me).
export function detectApprover({
  person, currentUserId, connections = [], connectionRequests = [],
  treeOwners = {},
} = {}) {
  if (!person || !currentUserId) return null;
  if (person.linked_user_id && person.linked_user_id !== currentUserId) {
    return person.linked_user_id;
  }
  const requestById = new Map(connectionRequests.map((r) => [r.id, r]));
  const candidates = [];
  for (const conn of connections) {
    if (conn.status && conn.status !== "active") continue;
    let otherTreeId = null;
    if (conn.tree_a_id === person.tree_id && conn.person_a_id === person.id) {
      otherTreeId = conn.tree_b_id;
    } else if (conn.tree_b_id === person.tree_id &&
               conn.person_b_id === person.id) {
      otherTreeId = conn.tree_a_id;
    } else continue;
    let otherUserId = treeOwners[otherTreeId] || null;
    if (!otherUserId) {
      const req = requestById.get(conn.connection_request_id);
      if (req) {
        otherUserId = req.requester_id === currentUserId
          ? req.recipient_id : req.requester_id;
      }
    }
    if (otherUserId && otherUserId !== currentUserId) {
      candidates.push(otherUserId);
    }
  }
  candidates.sort();
  return candidates[0] || null;
}

// Would making parentId a parent of childId create a cycle?
export function wouldCreateCycle(parentChild = [], parentId, childId) {
  if (!parentId || !childId) return false;
  if (parentId === childId) return true;
  const parentsOf = new Map();
  for (const link of parentChild) {
    if (!parentsOf.has(link.child_id)) parentsOf.set(link.child_id, []);
    parentsOf.get(link.child_id).push(link.parent_id);
  }
  const seen = new Set();
  const stack = [parentId];
  while (stack.length) {
    const id = stack.pop();
    if (id === childId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const p of parentsOf.get(id) || []) stack.push(p);
  }
  return false;
}

const RELATIONSHIP_FLIP = {
  add_parent: "add_child", remove_parent: "remove_child",
  add_child: "add_parent", remove_child: "remove_parent",
  add_spouse: "add_spouse", remove_spouse: "remove_spouse",
};

// Plan a relationship change between subject and related person.
// If either side is shared with another user, the change needs that
// user's approval and the request is anchored on the shared persona
// (flipping add_parent<->add_child when the anchor is the related side).
// approverOf(person) -> approver user id | null.
export function planRelationshipChange({
  changeType, subject, related, approverOf,
}) {
  const subjectApprover = approverOf(subject);
  if (subjectApprover) {
    return { conflict: true, approverId: subjectApprover,
             anchorPersonId: subject.id, changeType,
             relatedPersonId: related.id };
  }
  const relatedApprover = approverOf(related);
  if (relatedApprover) {
    return { conflict: true, approverId: relatedApprover,
             anchorPersonId: related.id,
             changeType: RELATIONSHIP_FLIP[changeType],
             relatedPersonId: subject.id };
  }
  return { conflict: false, approverId: null, anchorPersonId: subject.id,
           changeType, relatedPersonId: related.id };
}

const FIELD_LABELS = {
  first_name: "first name", last_name: "last name",
  maiden_name: "maiden name", gender: "gender",
  birth_date: "birth date", birth_place: "birth place",
  death_date: "death date", death_place: "death place",
  is_living: "living status", phone: "phone", email: "email",
  notes: "notes", generation: "generation",
};

const showValue = (v) => {
  if (v === null || v === undefined || v === "") return "(blank)";
  if (v === true) return "living";
  if (v === false) return "deceased";
  return String(v);
};

// Human-readable summary, mirroring the SQL generator. Name snapshots are
// baked in so the approver needs no access to the requester's tree.
export function buildChangeSummary({
  changeType, personName, payload = {}, relatedName = "",
  requesterUsername = "",
}) {
  const inTree = requesterUsername
    ? ` in @${requesterUsername}'s tree` : " in the requester's tree";
  switch (changeType) {
    case "update_person": {
      const fields = payload.fields || {};
      const parts = Object.keys(fields).map(
        (f) => `${FIELD_LABELS[f] || f} → ${showValue(fields[f])}`);
      return `Edit ${personName}${inTree}: ${parts.join(", ")}`;
    }
    case "set_photo":
      return `Change the photo of ${personName}${inTree}`;
    case "remove_photo":
      return `Remove the photo of ${personName}${inTree}`;
    case "add_parent":
      return `Add ${relatedName} as a parent of ${personName}${inTree}`;
    case "remove_parent":
      return `Remove ${relatedName} as a parent of ${personName}${inTree}`;
    case "add_child":
      return `Add ${relatedName} as a child of ${personName}${inTree}`;
    case "remove_child":
      return `Remove ${relatedName} as a child of ${personName}${inTree}`;
    case "add_spouse":
      return `Add ${relatedName} as spouse/partner of ${personName}${inTree}`;
    case "remove_spouse":
      return `Remove ${relatedName} as spouse/partner of ${personName}${inTree}`;
    case "delete_person":
      return `Delete ${personName}${inTree} (and their relationship links)`;
    default:
      return `Change ${personName}${inTree}`;
  }
}

// --- Closest-account approval -------------------------------------------
// Distance over the family graph (parent/child/spouse edges = 1 step).
// The editor may edit directly when nobody with an account is strictly
// closer to the person than the editor; otherwise the closest account
// holder must approve. Ties edit directly. Mirrored server-side by
// supabase/closest-approver.sql (private.person_approver).
export function familyDistances({ startId, parentChild = [], partnerships = [] } = {}) {
  const adj = new Map();
  const link = (a, b) => {
    if (!a || !b || a === b) return;
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a).add(b); adj.get(b).add(a);
  };
  for (const r of parentChild) link(r.parent_id, r.child_id);
  for (const r of partnerships) link(r.person_a_id, r.person_b_id);
  const dist = new Map([[startId, 0]]);
  const queue = [startId];
  while (queue.length) {
    const cur = queue.shift();
    for (const next of adj.get(cur) || []) {
      if (!dist.has(next)) { dist.set(next, dist.get(cur) + 1); queue.push(next); }
    }
  }
  return dist;
}

export function closestApprover({ person, persons = [], parentChild = [],
                                  partnerships = [], currentUserId } = {}) {
  if (!person || !currentUserId) return null;
  const dist = familyDistances({ startId: person.id, parentChild, partnerships });
  let editorDistance = Infinity;
  let best = null;
  for (const p of persons) {
    if (!p.linked_user_id || !dist.has(p.id)) continue;
    const d = dist.get(p.id);
    if (p.linked_user_id === currentUserId) {
      editorDistance = Math.min(editorDistance, d);
    } else if (!best || d < best.distance ||
               (d === best.distance && p.linked_user_id < best.approverId)) {
      best = { approverId: p.linked_user_id, approverPersonId: p.id, distance: d };
    }
  }
  if (!best || best.distance >= editorDistance) return null;
  return { ...best, editorDistance };
}

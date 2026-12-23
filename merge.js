// Pure merging of connected trees for display.
//
// A connection is anchored on one specific person in each tree.
// same_person connections unify the two personas into one node (the
// current tree's persona wins), and every relative from both trees
// hangs off that node — so accepting a connection adds the other
// family into your tree at that person, instead of leaving it as a
// separate tree you have to switch to. parent_of / child_of /
// spouse_of connections add the corresponding link between the two
// anchor personas. sibling/cousin/other are display-only definitions
// (shown in the person's details, no graph edge).
//
// Input persons/links may span several trees (each row carries its
// tree_id). Output rows keep the canonical persona's fields, with
// _mergedPersonIds listing every unified persona and _sourceTreeId
// naming the tree the shown persona belongs to.

export function mergeTreeData({ currentTreeId, persons = [],
                                parentChild = [], partnerships = [],
                                connections = [] } = {}) {
  const byId = new Map(persons.map((p) => [p.id, p]));
  const active = connections.filter((c) => !c.status || c.status === "active");

  // Union-find over same_person anchor pairs.
  const parent = new Map(persons.map((p) => [p.id, p.id]));
  const find = (id) => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    while (parent.get(id) !== root) {
      const next = parent.get(id);
      parent.set(id, root);
      id = next;
    }
    return root;
  };
  for (const c of active) {
    if (c.relationship_type !== "same_person") continue;
    if (!byId.has(c.person_a_id) || !byId.has(c.person_b_id)) continue;
    const ra = find(c.person_a_id);
    const rb = find(c.person_b_id);
    if (ra !== rb) parent.set(rb, ra);
  }

  const groups = new Map();
  for (const p of persons) {
    const root = find(p.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(p);
  }

  const canonicalOf = new Map(); // any persona id -> shown persona id
  const mergedPersons = [];
  for (const group of groups.values()) {
    const sorted = [...group].sort((a, b) =>
      (a.tree_id === currentTreeId ? 0 : 1) -
        (b.tree_id === currentTreeId ? 0 : 1) ||
      String(a.id).localeCompare(String(b.id)));
    const shown = { ...sorted[0] };
    // Fill gaps (photo, contact) from the unified duplicates.
    for (const dup of sorted.slice(1)) {
      for (const field of ["photo_path", "photo_data", "email", "phone",
                           "birth_date", "birth_place", "maiden_name"]) {
        if (!shown[field] && dup[field]) shown[field] = dup[field];
      }
      if (!shown.linked_user_id && dup.linked_user_id) {
        shown.linked_user_id = dup.linked_user_id;
      }
    }
    shown._sourceTreeId = shown.tree_id;
    shown._mergedPersonIds = sorted.map((p) => p.id);
    shown._connectedTreeIds = [...new Set(sorted.map((p) => p.tree_id))];
    for (const p of sorted) canonicalOf.set(p.id, shown.id);
    mergedPersons.push(shown);
  }
  const canon = (id) => canonicalOf.get(id) || id;

  const seenLinks = new Set();
  const mergedLinks = [];
  const addLink = (parentId, childId, treeId) => {
    const p = canon(parentId);
    const c = canon(childId);
    if (p === c || !byId.has(parentId) || !byId.has(childId)) return;
    const key = `${p}|${c}`;
    if (seenLinks.has(key)) return;
    seenLinks.add(key);
    mergedLinks.push({ tree_id: treeId, parent_id: p, child_id: c });
  };
  for (const link of parentChild) {
    addLink(link.parent_id, link.child_id, link.tree_id);
  }

  const seenPartners = new Set();
  const mergedPartners = [];
  const addPartners = (aId, bId, treeId) => {
    const a = canon(aId);
    const b = canon(bId);
    if (a === b || !byId.has(aId) || !byId.has(bId)) return;
    const [x, y] = [a, b].sort();
    const key = `${x}|${y}`;
    if (seenPartners.has(key)) return;
    seenPartners.add(key);
    mergedPartners.push({ tree_id: treeId, person_a_id: x, person_b_id: y });
  };
  for (const link of partnerships) {
    addPartners(link.person_a_id, link.person_b_id, link.tree_id);
  }

  // Non-same_person connections define a relationship between the two
  // anchor personas: person_a is <relationship_type> person_b.
  for (const c of active) {
    if (c.relationship_type === "parent_of") {
      addLink(c.person_a_id, c.person_b_id, c.tree_a_id);
    } else if (c.relationship_type === "child_of") {
      addLink(c.person_b_id, c.person_a_id, c.tree_b_id);
    } else if (c.relationship_type === "spouse_of") {
      addPartners(c.person_a_id, c.person_b_id, c.tree_a_id);
    }
  }

  return { persons: mergedPersons, parentChild: mergedLinks,
           partnerships: mergedPartners };
}

// Active connections anchored on any of these persona ids (a merged
// node stands for several personas), for the details-panel definition.
export function connectionsForPerson(connections = [], personIds = []) {
  const ids = new Set(personIds);
  return connections.filter((c) =>
    (!c.status || c.status === "active") &&
    (ids.has(c.person_a_id) || ids.has(c.person_b_id)));
}

// 3D "space" family tree.
//
// Pure layout/visibility logic (buildGraph, computeLayout, ancestorsOf)
// has no DOM/Three.js dependency and is unit-tested in Node. The renderer
// (createTree3D) lazy-loads Three.js from a pinned CDN only when the
// Tree tab is shown, so the rest of the app never pays for it and a CDN /
// WebGL failure can fall back to the 2D list.

export const THREE_VERSION = "0.160.0";

// ---------------------------------------------------------------------------
// Pure graph + layout logic
// ---------------------------------------------------------------------------

const byBirthThenName = (a, b) =>
  String(a.birth_date || "9999").localeCompare(String(b.birth_date || "9999")) ||
  `${a.first_name} ${a.last_name}`.localeCompare(`${b.first_name} ${b.last_name}`);

export function buildGraph(persons, parentChild, partnerships) {
  const byId = new Map(persons.map((p) => [p.id, p]));
  const childrenOf = new Map(persons.map((p) => [p.id, []]));
  const parentsOf = new Map(persons.map((p) => [p.id, []]));
  const spousesOf = new Map(persons.map((p) => [p.id, []]));
  for (const link of parentChild || []) {
    if (!byId.has(link.parent_id) || !byId.has(link.child_id)) continue;
    if (link.parent_id === link.child_id) continue;
    if (!childrenOf.get(link.parent_id).includes(link.child_id)) {
      childrenOf.get(link.parent_id).push(link.child_id);
    }
    if (!parentsOf.get(link.child_id).includes(link.parent_id)) {
      parentsOf.get(link.child_id).push(link.parent_id);
    }
  }
  for (const rel of partnerships || []) {
    if (!byId.has(rel.person_a_id) || !byId.has(rel.person_b_id)) continue;
    if (rel.person_a_id === rel.person_b_id) continue;
    if (!spousesOf.get(rel.person_a_id).includes(rel.person_b_id)) {
      spousesOf.get(rel.person_a_id).push(rel.person_b_id);
    }
    if (!spousesOf.get(rel.person_b_id).includes(rel.person_a_id)) {
      spousesOf.get(rel.person_b_id).push(rel.person_a_id);
    }
  }
  for (const ids of childrenOf.values()) {
    ids.sort((a, b) => byBirthThenName(byId.get(a), byId.get(b)));
  }
  return { byId, childrenOf, parentsOf, spousesOf };
}

function descendantCount(id, graph, cap = 10000) {
  const seen = new Set();
  const stack = [id];
  while (stack.length && seen.size < cap) {
    const cur = stack.pop();
    for (const child of graph.childrenOf.get(cur) || []) {
      if (!seen.has(child)) { seen.add(child); stack.push(child); }
    }
  }
  return seen.size;
}

// Root: the tree's stored root if valid, else the parentless person with
// the most descendants (the top of the biggest branch).
export function pickRoot(persons, graph, rootId) {
  if (rootId && graph.byId.has(rootId)) return rootId;
  if (!persons.length) return null;
  const parentless = persons.filter((p) => !(graph.parentsOf.get(p.id) || []).length);
  const pool = parentless.length ? parentless : persons;
  return pool
    .map((p) => ({ id: p.id, n: descendantCount(p.id, graph) }))
    .sort((a, b) => b.n - a.n)[0].id;
}

// Ancestor chain from a root down to `id` (for search: expand the path).
export function ancestorsOf(id, graph) {
  const chain = [];
  const seen = new Set([id]);
  let cur = id;
  while (true) {
    const parent = (graph.parentsOf.get(cur) || []).find((p) => !seen.has(p));
    if (!parent) break;
    chain.unshift(parent);
    seen.add(parent);
    cur = parent;
  }
  return chain;
}

// Node sizes and the clear padding kept between neighbouring node
// circles. Every layout spacing below is derived from these, so
// circles never touch: siblings sit a diameter + padding apart,
// spouses are spaced for the worst case (the big "me" node beside a
// normal spouse), and generations leave room for the name label
// hanging under the parent node.
export const NODE_DIAMETER = 2.05;        // normal node sprite diameter
export const FOCUS_NODE_DIAMETER = 2.5;   // focus node
export const ME_NODE_DIAMETER = 2.95;     // "this is me" node
export const NODE_PADDING = 0.75;         // clear space between circles
export const CONNECTOR_GAP = 0.12;        // line ends stop this far
                                          // outside a node's circle
export const LABEL_OFFSET = 0.55;         // label centre below circle edge
export const LABEL_HALF_HEIGHT = 0.5;     // half the tallest label sprite
export const UNIT = NODE_DIAMETER + NODE_PADDING;
export const SPOUSE_DX =
  (ME_NODE_DIAMETER + NODE_DIAMETER) / 2 + NODE_PADDING;
export const LEVEL_DY = ME_NODE_DIAMETER / 2 + LABEL_OFFSET +
  LABEL_HALF_HEIGHT + NODE_PADDING + NODE_DIAMETER / 2;

// Radius of a person's node circle ("me" and focus nodes are bigger).
export function nodeRadiusFor(id, { meId = null, focusId = null } = {}) {
  if (id && id === meId) return ME_NODE_DIAMETER / 2;
  if (id && id === focusId) return FOCUS_NODE_DIAMETER / 2;
  return NODE_DIAMETER / 2;
}

// Trim a straight segment so each end stops `fromClear` / `toClear`
// away from its endpoint (pass radius + CONNECTOR_GAP for an end that
// touches a node, 0 for a free end). Returns null when the nodes are
// so close the trimmed segment would vanish or invert.
export function trimSegmentEnds(from, to, fromClear = 0, toClear = 0) {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  const length = Math.hypot(dx, dy, dz);
  if (length <= fromClear + toClear + 0.01) return null;
  const ux = dx / length, uy = dy / length, uz = dz / length;
  return {
    from: { x: from.x + ux * fromClear, y: from.y + uy * fromClear,
            z: from.z + uz * fromClear },
    to: { x: to.x - ux * toClear, y: to.y - uy * toClear,
          z: to.z - uz * toClear },
  };
}

// The person in this tree linked to a login account ("this is me"), if any.
export function linkedPerson(persons, userId) {
  if (!userId) return null;
  return (persons || []).find((p) => p.linked_user_id === userId) || null;
}

// Starting neighbourhood around a focus person. With parents included
// (the "me" view): focus + spouse(s) + parents + siblings + children.
// Without (root view): focus + spouse(s) + children only.
export function initialExpansion(focusId, { includeParents = false } = {}) {
  return {
    expandedChildren: new Set(focusId ? [focusId] : []),
    expandedParents: new Set(focusId && includeParents ? [focusId] : []),
  };
}

// Expansion sets that reveal `targetId` from `focusId` by walking the
// family graph (parent/child/spouse). Returns null when disconnected.
export function revealExpansion(focusId, targetId, graph,
                                expandedChildren = new Set(),
                                expandedParents = new Set()) {
  const children = new Set(expandedChildren);
  const parents = new Set(expandedParents);
  if (!focusId || !targetId || !graph.byId.has(focusId) ||
      !graph.byId.has(targetId)) return null;
  if (focusId === targetId) {
    return { expandedChildren: children, expandedParents: parents, path: [focusId] };
  }
  // BFS over typed edges so we know which toggle each step needs.
  const prev = new Map([[focusId, null]]);
  const queue = [focusId];
  while (queue.length) {
    const id = queue.shift();
    const edges = [
      ...(graph.spousesOf.get(id) || []).map((to) => ({ to, kind: "spouse" })),
      ...(graph.childrenOf.get(id) || []).map((to) => ({ to, kind: "child" })),
      ...(graph.parentsOf.get(id) || []).map((to) => ({ to, kind: "parent" })),
    ];
    for (const edge of edges) {
      if (prev.has(edge.to)) continue;
      prev.set(edge.to, { from: id, kind: edge.kind });
      if (edge.to === targetId) queue.length = 0;
      else queue.push(edge.to);
    }
  }
  if (!prev.has(targetId)) return null;
  const path = [];
  let cur = targetId;
  while (cur) {
    path.unshift(cur);
    const step = prev.get(cur);
    if (!step) break;
    if (step.kind === "child") children.add(step.from);
    if (step.kind === "parent") parents.add(step.from);
    cur = step.from;
  }
  return { expandedChildren: children, expandedParents: parents, path };
}

// Visible set grows outward from ONE focus person (me, else the root):
// spouses of visible people always show; children show when their parent
// is in `expandedChildren`; parents (and therefore siblings) show when a
// person is in `expandedParents`. Disconnected branches are NOT laid out
// at all until expandAll — that is what used to stretch the scene into a
// long diagonal queue of extra roots. Layout: tidy subtree widths over
// the visible set only, generation = Y (parents above focus, children
// below), siblings spread on X, modest non-cumulative Z per branch.
export function computeLayout({ persons, parentChild, partnerships,
                                rootId = null, focusId = null, meId = null,
                                expanded = new Set(),
                                expandedChildren = null,
                                expandedParents = new Set(),
                                expandAll = false }) {
  const graph = buildGraph(persons, parentChild, partnerships);
  const childrenSet = new Set(expandedChildren ?? expanded ?? []);
  const parentsSet = new Set(expandedParents ?? []);
  const root = pickRoot(persons, graph, rootId);
  const focus = (focusId && graph.byId.has(focusId)) ? focusId : root;
  const positions = new Map();
  const visible = new Set();
  if (!focus) return { graph, root, focus, positions, visible,
                       depthOf: new Map(), generationOf: new Map(),
                       hiddenChildCounts: new Map(),
                       hiddenParentCounts: new Map(), roots: [] };

  // --- visibility ---------------------------------------------------------
  if (expandAll) {
    for (const p of persons) visible.add(p.id);
  } else {
    const queue = [focus];
    visible.add(focus);
    while (queue.length) {
      const id = queue.shift();
      const show = (other) => {
        if (!visible.has(other)) { visible.add(other); queue.push(other); }
      };
      for (const spouse of graph.spousesOf.get(id) || []) show(spouse);
      if (childrenSet.has(id)) {
        for (const child of graph.childrenOf.get(id) || []) show(child);
      }
      if (parentsSet.has(id)) {
        for (const parent of graph.parentsOf.get(id) || []) {
          show(parent);
          // Showing parents also shows siblings.
          for (const sibling of graph.childrenOf.get(parent) || []) {
            show(sibling);
          }
        }
      }
    }
  }

  // --- generations relative to focus (parents -1, children +1) ------------
  const generationOf = new Map([[focus, 0]]);
  {
    const queue = [focus];
    while (queue.length) {
      const id = queue.shift();
      const gen = generationOf.get(id);
      const visit = (other, g) => {
        if (!generationOf.has(other)) {
          generationOf.set(other, g);
          queue.push(other);
        }
      };
      for (const s of graph.spousesOf.get(id) || []) visit(s, gen);
      for (const c of graph.childrenOf.get(id) || []) visit(c, gen + 1);
      for (const p of graph.parentsOf.get(id) || []) visit(p, gen - 1);
    }
    // Disconnected people (expandAll) get generation from their own
    // ancestor depth so their cluster still layers sensibly.
    for (const p of persons) {
      if (!generationOf.has(p.id)) {
        generationOf.set(p.id, ancestorsOf(p.id, graph).length);
      }
    }
  }
  const depthOf = generationOf; // signed depth relative to focus

  const hiddenChildCounts = new Map();
  const hiddenParentCounts = new Map();
  for (const id of visible) {
    const hiddenKids = (graph.childrenOf.get(id) || [])
      .filter((c) => !visible.has(c)).length;
    if (hiddenKids) hiddenChildCounts.set(id, hiddenKids);
    const hiddenParents = (graph.parentsOf.get(id) || [])
      .filter((p) => !visible.has(p)).length;
    if (hiddenParents) hiddenParentCounts.set(id, hiddenParents);
  }

  // --- tidy layout over the visible set only -------------------------------
  // Each visible child hangs under ONE primary parent. A spouse with no
  // visible parents rides beside their anchored partner; when neither
  // partner is anchored, the focus (else the first by id) anchors.
  const visibleParents = (id) =>
    (graph.parentsOf.get(id) || []).filter((p) => visible.has(p));
  const primaryParent = new Map();
  for (const id of visible) {
    const parents = visibleParents(id);
    if (parents.length) {
      parents.sort((a, b) =>
        ((generationOf.get(a) ?? 0) - (generationOf.get(b) ?? 0)) ||
        String(a).localeCompare(String(b)));
      primaryParent.set(id, parents[0]);
    }
  }
  const ridingSpouses = new Map();
  const isRider = new Set();
  const paired = new Set();
  for (const id of visible) {
    for (const spouse of graph.spousesOf.get(id) || []) {
      if (!visible.has(spouse)) continue;
      const key = [id, spouse].sort().join("|");
      if (paired.has(key)) continue;
      paired.add(key);
      const aAnchored = primaryParent.has(id);
      const bAnchored = primaryParent.has(spouse);
      let anchor = null, rider = null;
      if (aAnchored && !bAnchored) { anchor = id; rider = spouse; }
      else if (bAnchored && !aAnchored) { anchor = spouse; rider = id; }
      else if (!aAnchored && !bAnchored) {
        anchor = id === focus ? id : spouse === focus ? spouse
          : [id, spouse].sort()[0];
        rider = anchor === id ? spouse : id;
      }
      if (anchor && rider && !isRider.has(rider)) {
        if (!ridingSpouses.has(anchor)) ridingSpouses.set(anchor, []);
        ridingSpouses.get(anchor).push(rider);
        isRider.add(rider);
      }
    }
  }
  const treeChildren = new Map([...visible].map((id) => [id, []]));
  for (const [child, parent] of primaryParent) {
    if (child !== parent) treeChildren.get(parent).push(child);
  }
  for (const ids of treeChildren.values()) {
    ids.sort((a, b) => byBirthThenName(graph.byId.get(a), graph.byId.get(b)));
  }
  // Children of a unit = main person's + riding spouses', de-duplicated.
  const unitKids = (id) => {
    const kids = [];
    for (const member of [id, ...(ridingSpouses.get(id) || [])]) {
      for (const child of treeChildren.get(member) || []) {
        if (!isRider.has(child) && !kids.includes(child)) kids.push(child);
      }
    }
    return kids.sort((a, b) =>
      byBirthThenName(graph.byId.get(a), graph.byId.get(b)));
  };

  const widthMemo = new Map();
  const subtreeWidth = (id, seen = new Set()) => {
    if (widthMemo.has(id)) return widthMemo.get(id);
    if (seen.has(id)) return UNIT; // cycle guard
    seen.add(id);
    // A unit holding the bigger me/focus node reserves the extra
    // radius on both sides, so its circle keeps the same padding
    // from the neighbouring unit as a normal node's does.
    const bigExtra = Math.max(0, ...[id, ...(ridingSpouses.get(id) || [])]
      .map((member) =>
        nodeRadiusFor(member, { meId, focusId: focus }) -
        NODE_DIAMETER / 2)) * 2;
    const unitWidth = UNIT + bigExtra +
      (ridingSpouses.get(id)?.length || 0) * SPOUSE_DX;
    const kidsWidth = unitKids(id)
      .reduce((sum, c) => sum + subtreeWidth(c, seen), 0);
    const width = Math.max(unitWidth, kidsWidth);
    widthMemo.set(id, width);
    return width;
  };

  const place = (id, centerX, seen) => {
    if (positions.has(id) || seen.has(id)) return;
    seen.add(id);
    const gen = generationOf.get(id) || 0;
    const riders = ridingSpouses.get(id) || [];
    const mainX = centerX - (riders.length * SPOUSE_DX) / 2;
    positions.set(id, { x: mainX, y: -gen * LEVEL_DY, z: 0, depth: gen });
    riders.forEach((spouse, i) => {
      positions.set(spouse, {
        x: mainX + SPOUSE_DX * (i + 1), y: -gen * LEVEL_DY, z: 0, depth: gen,
      });
    });
    const kids = unitKids(id);
    if (!kids.length) return;
    const total = kids.reduce((sum, c) => sum + subtreeWidth(c), 0);
    let cursor = centerX - total / 2;
    kids.forEach((child, i) => {
      const w = subtreeWidth(child);
      place(child, cursor + w / 2, seen);
      // Modest, non-cumulative depth so branches don't march diagonally.
      const pos = positions.get(child);
      if (pos) pos.z = ((i + Math.abs(gen)) % 3 - 1) * 0.65;
      cursor += w;
    });
  };

  // Layout roots: visible, no primary parent, not riding as a spouse.
  // The cluster containing the focus goes first; clusters are centred
  // around x=0 instead of queueing off to the right.
  let roots = [...visible]
    .filter((id) => !primaryParent.has(id) && !isRider.has(id))
    .sort((a, b) => byBirthThenName(graph.byId.get(a), graph.byId.get(b)));
  if (!roots.length && visible.size) roots = [focus];
  const focusRoot = roots.find((r) => r === focus ||
    (ridingSpouses.get(r) || []).includes(focus) ||
    ancestorsOf(focus, graph).includes(r));
  if (focusRoot) roots = [focusRoot, ...roots.filter((r) => r !== focusRoot)];

  const GAP = UNIT * 1.6;
  const totalWidth = roots.reduce((sum, r) => sum + subtreeWidth(r), 0) +
    GAP * Math.max(0, roots.length - 1);
  let cursor = -totalWidth / 2;
  for (const r of roots) {
    if (positions.has(r)) continue;
    const w = subtreeWidth(r);
    place(r, cursor + w / 2, new Set());
    cursor += w + GAP;
  }
  // Safety net: visible people the tidy pass missed (odd cycles /
  // spouse-only links) slot near the centre on their generation row.
  let stray = 0;
  for (const id of visible) {
    if (!positions.has(id)) {
      const gen = generationOf.get(id) || 0;
      stray++;
      positions.set(id, {
        x: (stray % 2 ? 1 : -1) * Math.ceil(stray / 2) * UNIT,
        y: -gen * LEVEL_DY, z: -4, depth: gen,
      });
    }
  }

  return { graph, root, focus, roots, positions, visible, depthOf,
           generationOf, hiddenChildCounts, hiddenParentCounts,
           expandedChildren: childrenSet, expandedParents: parentsSet,
           expandAll };
}

// Pedigree-style connectors. Children hang from their parents'
// joining line, not from each parent separately: the parents are
// connected first, a drop line falls from the couple's midpoint to a
// horizontal sibling bus, and a stub runs from the bus to each child.
// A child with one visible parent drops from that parent the same
// way. Returns straight segments { from, to, kind } where kind is
// "couple" (the parents' joining line) or "child" (drop/bus/stub).
// Every end that touches a node is trimmed to stop at that node's
// circle edge plus CONNECTOR_GAP, so no line crosses a circle.
// `radiusOf` (function id -> radius, or a Map) gives per-node radii
// for the bigger me/focus nodes; default is the normal radius.
export function connectorSegments({ positions, graph, visible,
                                    radiusOf = null }) {
  const radius = (id) => {
    const r = typeof radiusOf === "function" ? radiusOf(id)
      : radiusOf?.get?.(id);
    return Number.isFinite(r) && r > 0 ? r : NODE_DIAMETER / 2;
  };
  const segments = [];
  const groups = new Map(); // visible-parent key -> { parents, children }
  for (const id of visible) {
    if (!positions.has(id)) continue;
    const parents = (graph.parentsOf.get(id) || [])
      .filter((p) => visible.has(p) && positions.has(p));
    if (!parents.length) continue;
    const key = [...parents].sort().join("|");
    if (!groups.has(key)) groups.set(key, { parents, children: [] });
    groups.get(key).children.push(id);
  }
  const seg = (from, to, kind) => segments.push({ from, to, kind });
  // Segment with node-touching ends trimmed outside their circles;
  // skipped entirely if trimming would make it vanish.
  const segTrimmed = (from, to, kind, fromClear = 0, toClear = 0) => {
    const trimmed = trimSegmentEnds(from, to, fromClear, toClear);
    if (trimmed) seg(trimmed.from, trimmed.to, kind);
  };
  for (const { parents, children } of groups.values()) {
    const parentPts = parents.map((p) => positions.get(p));
    const childPts = children.map((c) => positions.get(c));
    const anchor = {
      x: parentPts.reduce((s, p) => s + p.x, 0) / parentPts.length,
      y: parentPts.reduce((s, p) => s + p.y, 0) / parentPts.length,
      z: parentPts.reduce((s, p) => s + p.z, 0) / parentPts.length,
    };
    // Parents first: join them with a line that stays out of both
    // circles.
    for (let i = 1; i < parentPts.length; i++) {
      segTrimmed(parentPts[0], parentPts[i], "couple",
                 radius(parents[0]) + CONNECTOR_GAP,
                 radius(parents[i]) + CONNECTOR_GAP);
    }
    const childY = Math.max(...childPts.map((p) => p.y));
    const busY = anchor.y + (childY - anchor.y) * 0.52;
    const busZ = (anchor.z +
      childPts.reduce((s, p) => s + p.z, 0) / childPts.length) / 2;
    // Drop from the parents' midpoint to the sibling bus. With one
    // parent the anchor is that parent's centre, so trim the start
    // outside their circle; with two, start at the midpoint, lowered
    // just enough to clear both circles if it would touch one.
    const busPoint = { x: anchor.x, y: busY, z: busZ };
    if (parents.length === 1) {
      segTrimmed(anchor, busPoint, "child",
                 radius(parents[0]) + CONNECTOR_GAP, 0);
    } else {
      let drop = 0;
      parents.forEach((parent, i) => {
        const clear = radius(parent) + CONNECTOR_GAP;
        const dx = Math.abs(anchor.x - parentPts[i].x);
        const dz = Math.abs(anchor.z - parentPts[i].z);
        const flat = Math.hypot(dx, dz);
        if (flat < clear) {
          drop = Math.max(drop, Math.sqrt(clear * clear - flat * flat));
        }
      });
      const start = { x: anchor.x, y: anchor.y - drop, z: anchor.z };
      if (start.y > busY + 0.01) seg(start, busPoint, "child");
    }
    // The bus spans the children (and the drop point).
    const xs = [anchor.x, ...childPts.map((p) => p.x)];
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    if (maxX - minX > 0.01) {
      seg({ x: minX, y: busY, z: busZ },
          { x: maxX, y: busY, z: busZ }, "child");
    }
    // Stubs from the bus down to each child, stopping outside the
    // child's circle.
    children.forEach((childId, i) => {
      const child = childPts[i];
      segTrimmed({ x: child.x, y: busY, z: busZ }, child, "child",
                 0, radius(childId) + CONNECTOR_GAP);
    });
  }
  return segments;
}

// Toggling children/parents must work from EITHER side, and must
// switch off EVERY cause keeping that branch visible:
//   children are visible if either parent expanded children, OR if
//   any of those children expanded parents (which shows siblings);
//   parents are visible if any sibling expanded parents, OR if
//   either parent expanded children.
// Closing therefore clears both causes; opening adds just this
// person. Both return { expandedChildren, expandedParents } new
// sets (expandAll is materialised by the caller before this runs).
export function toggleChildrenSet(personId, graph,
                                  expandedChildren, expandedParents) {
  const children = new Set(expandedChildren);
  const parents = new Set(expandedParents);
  const family = [personId, ...(graph.spousesOf.get(personId) || [])];
  const kids = [...new Set(family.flatMap(
    (id) => graph.childrenOf.get(id) || []))];
  const shown = family.some((id) => children.has(id)) ||
    kids.some((id) => parents.has(id));
  if (shown) {
    for (const id of family) children.delete(id);
    for (const id of kids) parents.delete(id);
  } else {
    children.add(personId);
  }
  return { expandedChildren: children, expandedParents: parents };
}

export function toggleParentsSet(personId, graph,
                                 expandedChildren, expandedParents) {
  const children = new Set(expandedChildren);
  const parents = new Set(expandedParents);
  const myParents = graph.parentsOf.get(personId) || [];
  const siblings = new Set([personId]);
  for (const parent of myParents) {
    for (const sibling of graph.childrenOf.get(parent) || []) {
      siblings.add(sibling);
    }
  }
  const shown = [...siblings].some((id) => parents.has(id)) ||
    myParents.some((id) => children.has(id));
  if (shown) {
    for (const id of siblings) parents.delete(id);
    for (const id of myParents) children.delete(id);
  } else {
    parents.add(personId);
  }
  return { expandedChildren: children, expandedParents: parents };
}

// ---------------------------------------------------------------------------
// Three.js renderer (browser only; lazy CDN load)
// ---------------------------------------------------------------------------

function initialsOf(person) {
  const a = (person.first_name || "?").trim()[0] || "?";
  const b = (person.last_name || "").trim()[0] || "";
  return (a + b).toUpperCase();
}

const AVATAR_COLORS = ["#2f5d3a", "#7a4a21", "#33526e", "#6e3350",
                       "#4a5d23", "#5d3a6e", "#215e5a", "#8a5a1d"];
function colorFor(person) {
  const s = `${person.first_name} ${person.last_name}`;
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

// onNodeGesture({ type, personId, x, y })
//   click        = short left/tap press on a node (select/focus)
//   double-click = second tap on same node within 350ms (open details)
//   context      = right-click (no drag) or touch long-press (menu)
//   empty        = short press on empty space
export async function createTree3D(container, { onNodeGesture } = {}) {
  const THREE = await import("three");
  const { OrbitControls } = await import(
    "three/addons/controls/OrbitControls.js");

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  container.appendChild(renderer.domElement);
  renderer.domElement.style.display = "block";
  renderer.domElement.style.touchAction = "none";

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x070b16);
  scene.fog = new THREE.FogExp2(0x070b16, 0.0035);

  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 600);
  camera.position.set(0, 2, 30);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 4;
  controls.maxDistance = 220;

  // Stars
  {
    const count = 1600;
    const pos = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const r = 140 + Math.random() * 160;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      pos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      pos[i * 3 + 1] = r * Math.cos(phi) * 0.6;
      pos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const stars = new THREE.Points(geo, new THREE.PointsMaterial({
      color: 0xcfe0ff, size: 0.55, sizeAttenuation: true,
      transparent: true, opacity: 0.85, depthWrite: false,
    }));
    scene.add(stars);
  }
  scene.add(new THREE.AmbientLight(0xffffff, 1));

  let group = null;          // current tree objects
  let pickables = [];        // sprites with userData.personId
  let layout = null;
  let destroyed = false;
  let camAnim = null;        // {fromPos,toPos,fromTarget,toTarget,t}
  let selectedSprite = null; // pulsing selection highlight
  let selectedBaseScale = 1;
  const textureCache = new Map(); // personId+url -> Promise<THREE.Texture>

  function discTexture(person, photoUrl, isMe = false, isSelected = false) {
    const key = `${person.id}|${photoUrl || ""}|${isMe ? "me" : ""}|${isSelected ? "sel" : ""}`;
    if (textureCache.has(key)) return textureCache.get(key);
    const promise = new Promise((resolve) => {
      const size = 256;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext("2d");
      const finish = () => {
        // Spherical shading: light from the upper left, shadow
        // gathering at the lower right rim, plus a specular glint —
        // so each flat sprite reads as a ball floating in space.
        ctx.save();
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2 - 4, 0, Math.PI * 2);
        ctx.clip();
        const shade = ctx.createRadialGradient(
          size * 0.34, size * 0.30, size * 0.06,
          size * 0.52, size * 0.55, size * 0.62);
        shade.addColorStop(0, "rgba(255,255,255,0.42)");
        shade.addColorStop(0.35, "rgba(255,255,255,0.10)");
        shade.addColorStop(0.72, "rgba(0,0,0,0.08)");
        shade.addColorStop(1, "rgba(0,0,0,0.52)");
        ctx.fillStyle = shade;
        ctx.fillRect(0, 0, size, size);
        const glint = ctx.createRadialGradient(
          size * 0.33, size * 0.27, 0,
          size * 0.33, size * 0.27, size * 0.20);
        glint.addColorStop(0, "rgba(255,255,255,0.75)");
        glint.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = glint;
        ctx.fillRect(0, 0, size, size);
        ctx.restore();
        if (isSelected) {
          // Electric-cyan outer ring: selection, distinct from the
          // white/gold "me" rings inside it.
          ctx.beginPath();
          ctx.arc(size / 2, size / 2, size / 2 - 3, 0, Math.PI * 2);
          ctx.lineWidth = 9;
          ctx.strokeStyle = "#38e1ff";
          ctx.stroke();
        }
        if (isMe) {
          // Bright double ring so "you" is unmistakable in space.
          ctx.beginPath();
          ctx.arc(size / 2, size / 2, size / 2 - (isSelected ? 14 : 3), 0, Math.PI * 2);
          ctx.lineWidth = 7;
          ctx.strokeStyle = "#ffffff";
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2 - (isSelected ? 24 : isMe ? 13 : 7),
                0, Math.PI * 2);
        ctx.lineWidth = isMe ? 13 : 10;
        ctx.strokeStyle = isMe ? "#ffd76a" : "#d9a441";
        ctx.stroke();
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 4;
        resolve(tex);
      };
      const drawInitials = () => {
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2 - 4, 0, Math.PI * 2);
        const base = ctx.createRadialGradient(
          size * 0.36, size * 0.32, size * 0.08,
          size / 2, size / 2, size * 0.58);
        base.addColorStop(0, "#ffffff");
        base.addColorStop(0.25, colorFor(person));
        base.addColorStop(1, "#10131f");
        ctx.fillStyle = base;
        ctx.fill();
        ctx.fillStyle = "#fff8ea";
        ctx.font = `700 ${size * 0.36}px Georgia, serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(initialsOf(person), size / 2, size / 2 + 4);
        finish();
      };
      if (!photoUrl) { drawInitials(); return; }
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        ctx.save();
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2 - 4, 0, Math.PI * 2);
        ctx.clip();
        const scale = Math.max(size / img.width, size / img.height);
        const w = img.width * scale, h = img.height * scale;
        ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
        ctx.restore();
        finish();
      };
      img.onerror = drawInitials;
      img.src = photoUrl;
    });
    textureCache.set(key, promise);
    return promise;
  }

  function labelTexture(text, sub) {
    const w = 512, h = sub ? 150 : 104;
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.textAlign = "center";
    ctx.shadowColor = "rgba(0,0,0,.9)";
    ctx.shadowBlur = 10;
    ctx.fillStyle = "#f4ecd9";
    let fontSize = 52;
    ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
    while (ctx.measureText(text).width > w - 24 && fontSize > 26) {
      fontSize -= 4;
      ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
    }
    ctx.fillText(text, w / 2, 62);
    if (sub) {
      ctx.font = "400 38px system-ui, sans-serif";
      ctx.fillStyle = "#b9c4a8";
      ctx.fillText(sub, w / 2, 118);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  function badgeTexture(text) {
    const size = 128;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2 - 6, 0, Math.PI * 2);
    const ball = ctx.createRadialGradient(
      size * 0.36, size * 0.32, size * 0.06,
      size / 2, size / 2, size * 0.56);
    ball.addColorStop(0, "#ffe9b0");
    ball.addColorStop(0.45, "#d9a441");
    ball.addColorStop(1, "#7a5514");
    ctx.fillStyle = ball;
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = "#070b16";
    ctx.stroke();
    ctx.fillStyle = "#1c1503";
    ctx.font = `700 ${text.length > 3 ? 40 : 52}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, size / 2, size / 2 + 2);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  const lineMatChild = new THREE.LineBasicMaterial({
    color: 0x8fbf7f, transparent: true, opacity: 0.55,
  });
  const tubeMatChild = new THREE.MeshBasicMaterial({
    color: 0xa9dc8f, transparent: true, opacity: 0.92,
  });
  const tubeMatCouple = new THREE.MeshBasicMaterial({
    color: 0xf2b45c, transparent: true, opacity: 0.98,
  });
  const lineMatSpouse = new THREE.LineDashedMaterial({
    color: 0xf2b45c, transparent: true, opacity: 1,
    dashSize: 0.28, gapSize: 0.18,
  });

  // Soft drop shadow behind each sphere, offset down-right.
  const shadowMaterial = (() => {
    const size = 128;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d");
    const g = ctx.createRadialGradient(
      size / 2, size / 2, size * 0.1, size / 2, size / 2, size / 2);
    g.addColorStop(0, "rgba(0,0,0,0.55)");
    g.addColorStop(0.7, "rgba(0,0,0,0.28)");
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(canvas);
    return new THREE.SpriteMaterial({
      map: tex, transparent: true, depthWrite: false });
  })();

  function curveLine(a, b, material) {
    const mid = new THREE.Vector3(
      (a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2 - 0.6);
    const curve = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(a.x, a.y, a.z), mid,
      new THREE.Vector3(b.x, b.y, b.z));
    const geo = new THREE.BufferGeometry()
      .setFromPoints(curve.getPoints(20));
    const line = new THREE.Line(geo, material);
    if (material.isLineDashedMaterial) line.computeLineDistances();
    return line;
  }

  function disposeGroup() {
    if (!group) return;
    group.traverse((obj) => {
      obj.geometry?.dispose?.();
      if (obj.material) {
        // Keep cached disc textures; dispose label/badge textures.
        if (obj.userData.ownTexture) obj.material.map?.dispose?.();
        if (obj.material !== lineMatChild && obj.material !== lineMatSpouse &&
            obj.material !== tubeMatChild &&
            obj.material !== tubeMatCouple &&
            obj.material !== shadowMaterial) {
          obj.material.dispose?.();
        }
      }
    });
    scene.remove(group);
    group = null;
    pickables = [];
    selectedSprite = null;
  }

  async function setData({ persons, parentChild, partnerships, rootId,
                           focusId = null, meId = null, selectedId = null,
                           expanded,
                           expandedChildren, expandedParents,
                           expandAll = false, photoUrlFor,
                           labels = {} }) {
    layout = computeLayout({ persons, parentChild, partnerships,
                             rootId, focusId, meId, expanded,
                             expandedChildren, expandedParents, expandAll });
    layout.meId = meId;
    layout.selectedId = selectedId;
    disposeGroup();
    group = new THREE.Group();
    scene.add(group);
    const { positions, visible, hiddenChildCounts, hiddenParentCounts, graph } = layout;
    const years = (p) => {
      const b = p.birth_date?.slice(0, 4), d = p.death_date?.slice(0, 4);
      return b || d ? `${b || "?"} – ${d || ""}` : "";
    };

    // Links first (under nodes): pedigree connectors — parents joined
    // first, drop from their midpoint to a sibling bus, stubs to the
    // children. Partnerships with no visible child keep the dashed
    // curve; with children, the couple segment is their joining line.
    const radiusOf = (id) =>
      nodeRadiusFor(id, { meId, focusId: layout.focus });
    const segments = connectorSegments({ positions, graph, visible,
                                         radiusOf });
    const couplePairs = new Set();
    for (const id of visible) {
      const parents = (graph.parentsOf.get(id) || [])
        .filter((p) => visible.has(p));
      if (parents.length >= 2) {
        couplePairs.add([...parents].sort().join("|"));
      }
    }
    // Segments as thin tubes: WebGL hairlines are nearly invisible
    // against the space background, tubes read at any zoom.
    for (const s of segments) {
      const from = new THREE.Vector3(s.from.x, s.from.y, s.from.z);
      const to = new THREE.Vector3(s.to.x, s.to.y, s.to.z);
      const length = from.distanceTo(to);
      if (length < 0.01) continue;
      const radius = s.kind === "couple" ? 0.05 : 0.038;
      const tube = new THREE.Mesh(
        new THREE.CylinderGeometry(radius, radius, length, 6, 1, true),
        s.kind === "couple" ? tubeMatCouple : tubeMatChild);
      tube.position.copy(from).add(to).multiplyScalar(0.5);
      tube.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        to.clone().sub(from).normalize());
      group.add(tube);
    }
    const seenPairs = new Set();
    for (const rel of partnerships || []) {
      const key = [rel.person_a_id, rel.person_b_id].sort().join("|");
      if (seenPairs.has(key) || couplePairs.has(key)) continue;
      seenPairs.add(key);
      const a = positions.get(rel.person_a_id);
      const b = positions.get(rel.person_b_id);
      if (a && b) {
        // Dashed partnership curve also stops outside both circles.
        const trimmed = trimSegmentEnds(
          a, b,
          radiusOf(rel.person_a_id) + CONNECTOR_GAP,
          radiusOf(rel.person_b_id) + CONNECTOR_GAP);
        if (trimmed) {
          group.add(curveLine(trimmed.from, trimmed.to, lineMatSpouse));
        }
      }
    }

    // Nodes
    const jobs = [];
    for (const id of visible) {
      const person = graph.byId.get(id);
      const pos = positions.get(id);
      if (!person || !pos) continue;
      jobs.push((async () => {
        const isMe = id === meId;
        const isSelected = id === selectedId;
        const tex = await discTexture(person, photoUrlFor?.(person) || null,
                                      isMe, isSelected);
        if (destroyed || !group) return;
        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
          map: tex, transparent: true, depthWrite: false,
        }));
        const scale = radiusOf(id) * 2;
        const shadow = new THREE.Sprite(shadowMaterial);
        shadow.scale.set(scale * 1.18, scale * 1.18, 1);
        shadow.position.set(pos.x + scale * 0.10,
                            pos.y - scale * 0.14, pos.z - 0.25);
        group.add(shadow);
        sprite.scale.set(scale, scale, 1);
        sprite.position.set(pos.x, pos.y, pos.z);
        sprite.userData.personId = id;
        group.add(sprite);
        pickables.push(sprite);
        if (isSelected) {
          selectedSprite = sprite;
          selectedBaseScale = scale;
        }

        const label = new THREE.Sprite(new THREE.SpriteMaterial({
          map: labelTexture(
            `${person.first_name || ""} ${person.last_name || ""}`.trim(),
            isMe ? `★ ${labels.you || "You"}${years(person) ? ` · ${years(person)}` : ""}`
                 : years(person)),
          transparent: true, depthWrite: false,
        }));
        label.userData.ownTexture = true;
        label.scale.set(3.4, (years(person) || isMe) ? 1.0 : 0.7, 1);
        label.position.set(pos.x, pos.y - scale / 2 - LABEL_OFFSET, pos.z);
        group.add(label);

        // Open/close badges on the node itself: bottom-right toggles
        // children (+N when closed, − when open), top-right toggles
        // parents (↑N / −). Clickable — closing is always one tap.
        const addBadge = (text, action, dy) => {
          const badge = new THREE.Sprite(new THREE.SpriteMaterial({
            map: badgeTexture(text), transparent: true, depthWrite: false,
          }));
          badge.userData.ownTexture = true;
          badge.userData.personId = id;
          badge.userData.badgeAction = action;
          badge.scale.set(0.85, 0.85, 1);
          badge.position.set(pos.x + scale / 2 - 0.15,
                             pos.y + dy, pos.z + 0.1);
          group.add(badge);
          pickables.push(badge);
        };
        const hasChildren = (graph.childrenOf.get(id) || []).length > 0;
        const hasParents = (graph.parentsOf.get(id) || []).length > 0;
        const hidden = hiddenChildCounts.get(id);
        if (hasChildren) {
          addBadge(hidden ? `+${hidden}` : "−", "badge-children",
                   -scale / 2 + 0.15);
        }
        const hiddenParents = hiddenParentCounts.get(id);
        if (hasParents) {
          addBadge(hiddenParents ? `↑${hiddenParents}` : "−",
                   "badge-parents", scale / 2 - 0.15);
        }
      })());
    }
    await Promise.all(jobs);
    return layout;
  }

  function flyTo(target, distance = 16) {
    const dir = camera.position.clone().sub(controls.target).normalize();
    if (dir.lengthSq() < 0.01) dir.set(0, 0.25, 1).normalize();
    camAnim = {
      fromPos: camera.position.clone(),
      toPos: target.clone().add(dir.multiplyScalar(distance)),
      fromTarget: controls.target.clone(),
      toTarget: target.clone(),
      t: 0,
    };
  }

  function focusPerson(id, options = {}) {
    const pos = layout?.positions.get(id);
    if (!pos) return false;
    const { gentle = false, distance = 17 } =
      typeof options === "number" ? { distance: options } : options;
    const target = new THREE.Vector3(pos.x, pos.y, pos.z);
    if (gentle) {
      // Already looking near this person: just retarget, keep the
      // camera where it is instead of yanking the view around.
      const targetGap = controls.target.distanceTo(target);
      const camGap = camera.position.distanceTo(target);
      if (targetGap < 8 && camGap < 27) {
        camAnim = {
          fromPos: camera.position.clone(),
          toPos: camera.position.clone(),
          fromTarget: controls.target.clone(),
          toTarget: target,
          t: 0,
        };
        return true;
      }
    }
    flyTo(target, distance);
    return true;
  }

  function resetView() {
    if (!layout?.positions.size) return;
    const centreId = layout.meId || layout.focus || layout.root;
    const centre = layout.positions.get(centreId) ||
      [...layout.positions.values()][0];
    const target = new THREE.Vector3(centre.x, centre.y, centre.z);
    const pts = [...layout.positions.values()];
    const spreadX = Math.max(...pts.map((p) => Math.abs(p.x - centre.x)), 6);
    const spreadY = Math.max(...pts.map((p) => Math.abs(p.y - centre.y)), 4);
    // Frame the neighbourhood, but never zoom out to fit a whole
    // expanded tree into a distant queue — cap the distance.
    const distance = Math.min(46, Math.max(26,
      spreadX * 1.35 + 12, spreadY * 2.2 + 14));
    camAnim = {
      fromPos: camera.position.clone(),
      toPos: target.clone().add(new THREE.Vector3(0, 3.5, distance)),
      fromTarget: controls.target.clone(),
      toTarget: target,
      t: 0,
    };
  }

  // Gestures vs orbit drag:
  //   short left/tap press, near-stationary -> "click" (select/focus)
  //   second tap on same node < 350ms       -> "double-click" (details)
  //   right-click without drag              -> "context" menu (node only);
  //     right-DRAG still pans via OrbitControls
  //   touch long-press (~500ms, no drag)    -> "context" menu (node only)
  //   any real drag / pinch                 -> orbit only, no gesture
  const raycaster = new THREE.Raycaster();
  const activePointers = new Set();
  let press = null; // {id,x,y,t,button,pointerType,longTimer,longFired}
  let lastTap = null; // {personId, t} for double-tap detection

  function pick(clientX, clientY) {
    const rect = renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(pickables, false)[0];
    if (!hit) return null;
    return { personId: hit.object.userData.personId,
             badgeAction: hit.object.userData.badgeAction || null };
  }
  function cancelPress() {
    if (press?.longTimer) clearTimeout(press.longTimer);
    press = null;
  }

  renderer.domElement.addEventListener("contextmenu", (e) => {
    e.preventDefault(); // right-click is our parents gesture on canvas
  });
  renderer.domElement.addEventListener("pointerdown", (e) => {
    activePointers.add(e.pointerId);
    if (activePointers.size > 1) { cancelPress(); return; } // pinch
    press = { id: e.pointerId, x: e.clientX, y: e.clientY,
              t: performance.now(), button: e.button,
              pointerType: e.pointerType, longTimer: null,
              longFired: false };
    if (e.pointerType === "touch" && e.button === 0) {
      press.longTimer = setTimeout(() => {
        if (!press || press.id !== e.pointerId) return;
        const hit = pick(press.x, press.y);
        if (hit) {
          press.longFired = true;
          navigator.vibrate?.(15);
          onNodeGesture?.({ type: "context", personId: hit.personId,
                            x: press.x, y: press.y });
        }
      }, 500);
    }
  });
  renderer.domElement.addEventListener("pointermove", (e) => {
    if (!press || press.id !== e.pointerId) return;
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10 &&
        press.longTimer) {
      clearTimeout(press.longTimer); // it became a drag, not a hold
      press.longTimer = null;
    }
  });
  renderer.domElement.addEventListener("pointerup", (e) => {
    activePointers.delete(e.pointerId);
    if (!press || press.id !== e.pointerId) return;
    const { x, y, t, button, longFired } = press;
    cancelPress();
    if (longFired) return; // long-press already handled it
    const moved = Math.hypot(e.clientX - x, e.clientY - y);
    const dt = performance.now() - t;
    if (moved > 6 || dt > 450) return; // drag / orbit, not a click
    const hit = pick(e.clientX, e.clientY);
    const personId = hit?.personId || null;
    if (button === 2) {
      // Right-click: context menu on a node; empty space does nothing
      // (right-drag pan must never deselect by accident).
      if (personId) onNodeGesture?.({ type: "context", personId,
                                      x: e.clientX, y: e.clientY });
      return;
    }
    if (button !== 0) return;
    if (!personId) {
      lastTap = null;
      onNodeGesture?.({ type: "empty", personId: null });
      return;
    }
    if (hit.badgeAction) {
      // +N / − badge: open or close that branch directly.
      lastTap = null;
      onNodeGesture?.({ type: hit.badgeAction, personId });
      return;
    }
    const now = performance.now();
    if (lastTap?.personId === personId && now - lastTap.t < 350) {
      lastTap = null;
      onNodeGesture?.({ type: "double-click", personId });
    } else {
      lastTap = { personId, t: now };
      onNodeGesture?.({ type: "click", personId });
    }
  });
  const endPointer = (e) => {
    activePointers.delete(e.pointerId);
    if (press?.id === e.pointerId) cancelPress();
  };
  renderer.domElement.addEventListener("pointercancel", endPointer);
  renderer.domElement.addEventListener("pointerleave", endPointer);

  function resize() {
    const w = container.clientWidth || 800;
    const h = container.clientHeight || 560;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();

  let raf = 0;
  const clock = new THREE.Clock();
  function tick() {
    if (destroyed) return;
    raf = requestAnimationFrame(tick);
    const dt = Math.min(clock.getDelta(), 0.05);
    if (camAnim) {
      camAnim.t = Math.min(1, camAnim.t + dt / 0.9);
      const k = 1 - Math.pow(1 - camAnim.t, 3); // easeOutCubic
      camera.position.lerpVectors(camAnim.fromPos, camAnim.toPos, k);
      controls.target.lerpVectors(camAnim.fromTarget, camAnim.toTarget, k);
      if (camAnim.t >= 1) camAnim = null;
    }
    if (selectedSprite) {
      const pulse = 1 + Math.sin(performance.now() / 280) * 0.055;
      const scale = selectedBaseScale * pulse;
      selectedSprite.scale.set(scale, scale, 1);
    }
    controls.update();
    renderer.render(scene, camera);
  }
  tick();

  return {
    setData,
    focusPerson,
    resetView,
    getLayout: () => layout,
    destroy() {
      destroyed = true;
      cancelPress();
      cancelAnimationFrame(raf);
      observer.disconnect();
      disposeGroup();
      for (const p of textureCache.values()) {
        p.then((t) => t.dispose?.()).catch(() => {});
      }
      textureCache.clear();
      controls.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

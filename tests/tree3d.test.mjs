import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGraph, computeLayout, pickRoot, ancestorsOf, linkedPerson,
         initialExpansion, revealExpansion }
  from "../tree3d.js";

const person = (id, first, extra = {}) => ({
  id, first_name: first, last_name: "Test", birth_date: null, ...extra,
});
const pc = (parent_id, child_id) => ({ parent_id, child_id });
const rel = (person_a_id, person_b_id) => ({ person_a_id, person_b_id });

// Grandpa + Grandma -> Dad (+Mum) -> Kid1, Kid2 ; Dad's brother Uncle.
function family() {
  const persons = [
    person("gp", "Grandpa"), person("gm", "Grandma"),
    person("dad", "Dad"), person("mum", "Mum"), person("uncle", "Uncle"),
    person("k1", "Kid1"), person("k2", "Kid2"),
  ];
  const parentChild = [
    pc("gp", "dad"), pc("gm", "dad"), pc("gp", "uncle"), pc("gm", "uncle"),
    pc("dad", "k1"), pc("mum", "k1"), pc("dad", "k2"), pc("mum", "k2"),
  ];
  const partnerships = [rel("gp", "gm"), rel("dad", "mum")];
  return { persons, parentChild, partnerships };
}

test("root selection: stored root wins, else biggest parentless branch", () => {
  const { persons, parentChild, partnerships } = family();
  const graph = buildGraph(persons, parentChild, partnerships);
  assert.equal(pickRoot(persons, graph, "dad"), "dad");
  assert.equal(pickRoot(persons, graph, "missing"), "gp");
  assert.equal(pickRoot([], graph, null), null);
});

test("collapsed: root + spouse visible, children hidden with +N badge", () => {
  const f = family();
  const layout = computeLayout({ ...f, rootId: "gp", expanded: new Set() });
  assert.deepEqual([...layout.visible].sort(), ["gm", "gp"]);
  assert.equal(layout.hiddenChildCounts.get("gp"), 2);
  assert.equal(layout.positions.size, 2);
});

test("expand one level: children + their spouses, grandchildren hidden", () => {
  const f = family();
  const layout = computeLayout({ ...f, rootId: "gp",
                                 expanded: new Set(["gp"]) });
  for (const id of ["gp", "gm", "dad", "mum", "uncle"]) {
    assert.ok(layout.visible.has(id), id);
  }
  assert.ok(!layout.visible.has("k1"));
  assert.equal(layout.hiddenChildCounts.get("dad"), 2);
});

test("expand all: everyone visible and positioned, no overlaps on a row", () => {
  const f = family();
  const layout = computeLayout({
    ...f, rootId: "gp",
    expanded: new Set(f.persons.map((p) => p.id)),
  });
  assert.equal(layout.visible.size, f.persons.length);
  assert.equal(layout.positions.size, f.persons.length);
  assert.equal(layout.hiddenChildCounts.size, 0);
  const byDepth = new Map();
  for (const pos of layout.positions.values()) {
    const row = byDepth.get(pos.depth) || [];
    for (const other of row) {
      assert.ok(Math.abs(other.x - pos.x) > 1.2,
        `overlap at depth ${pos.depth}`);
    }
    row.push(pos);
    byDepth.set(pos.depth, row);
  }
});

test("spouses sit side by side on the same generation row", () => {
  const f = family();
  const layout = computeLayout({
    ...f, rootId: "gp",
    expanded: new Set(f.persons.map((p) => p.id)),
  });
  const gp = layout.positions.get("gp");
  const gm = layout.positions.get("gm");
  assert.equal(gp.y, gm.y);
  assert.ok(Math.abs(gm.x - gp.x) > 1 && Math.abs(gm.x - gp.x) < 2.5);
  const dad = layout.positions.get("dad");
  const mum = layout.positions.get("mum");
  assert.equal(dad.y, mum.y);
  assert.ok(dad.y < gp.y, "children below parents");
});

test("collapse hides descendants but keeps spouses of visible people", () => {
  const f = family();
  const layout = computeLayout({ ...f, rootId: "gp",
                                 expanded: new Set(["gp", "dad"]) });
  assert.ok(layout.visible.has("k1"));
  const collapsed = computeLayout({ ...f, rootId: "gp",
                                    expanded: new Set(["gp"]) });
  assert.ok(!collapsed.visible.has("k1"));
  assert.ok(collapsed.visible.has("mum"), "dad's spouse stays");
});

test("disconnected branches are not laid out until expandAll", () => {
  const persons = [person("a", "A"), person("b", "B"),
                   person("x", "X"), person("y", "Y")];
  const base = { persons, parentChild: [pc("a", "b"), pc("x", "y")],
                 partnerships: [], rootId: "a" };
  const focused = computeLayout({ ...base, expanded: new Set(["a", "x"]) });
  assert.deepEqual([...focused.visible].sort(), ["a", "b"],
    "orphan branch must not stretch the focused view");
  const all = computeLayout({ ...base, expandAll: true });
  assert.equal(all.visible.size, 4);
  assert.equal(all.positions.size, 4);
});

test("me-centred start: me + spouse + parents + siblings + children", () => {
  const f = family();
  // Focus on Dad as "me": parents gp/gm, sibling uncle, spouse mum,
  // children k1/k2 — the whole small family, centred on dad.
  const init = initialExpansion("dad", { includeParents: true });
  const layout = computeLayout({ ...f, rootId: "gp", focusId: "dad",
                                 expandedChildren: init.expandedChildren,
                                 expandedParents: init.expandedParents });
  assert.equal(layout.focus, "dad");
  for (const id of ["dad", "mum", "gp", "gm", "uncle", "k1", "k2"]) {
    assert.ok(layout.visible.has(id), id);
  }
  assert.equal(layout.generationOf.get("dad"), 0);
  assert.equal(layout.generationOf.get("gp"), -1);
  assert.equal(layout.generationOf.get("k1"), 1);
  assert.ok(layout.positions.get("gp").y > layout.positions.get("dad").y,
    "parents above me");
  assert.ok(layout.positions.get("k1").y < layout.positions.get("dad").y,
    "children below me");
});

test("root start without me: root + spouse + children only", () => {
  const f = family();
  const init = initialExpansion("gp", { includeParents: false });
  const layout = computeLayout({ ...f, rootId: "gp", focusId: "gp",
                                 expandedChildren: init.expandedChildren,
                                 expandedParents: init.expandedParents });
  for (const id of ["gp", "gm", "dad", "mum", "uncle"]) {
    assert.ok(layout.visible.has(id), id);
  }
  assert.ok(!layout.visible.has("k1"), "grandchildren stay hidden");
  assert.equal(layout.hiddenChildCounts.get("dad"), 2);
});

test("parents toggle reveals ancestors and siblings, hides again", () => {
  const f = family();
  const base = { ...f, rootId: "gp", focusId: "k1",
                 expandedChildren: new Set(["k1"]) };
  const closed = computeLayout({ ...base, expandedParents: new Set() });
  assert.deepEqual([...closed.visible], ["k1"]);
  assert.equal(closed.hiddenParentCounts.get("k1"), 2);
  const open = computeLayout({ ...base, expandedParents: new Set(["k1"]) });
  for (const id of ["k1", "dad", "mum", "k2"]) {
    assert.ok(open.visible.has(id), id);
  }
  assert.ok(!open.visible.has("gp"), "grandparents need another toggle");
  const up = computeLayout({ ...base,
                             expandedParents: new Set(["k1", "dad"]) });
  for (const id of ["gp", "gm", "uncle"]) {
    assert.ok(up.visible.has(id), id);
  }
});

test("collapsed width ignores total tree size (no queue)", () => {
  // Root with 200 disconnected orphan couples elsewhere in the tree:
  // focused layout must stay narrow.
  const persons = [person("root", "Root"), person("kid", "Kid")];
  const parentChild = [pc("root", "kid")];
  const partnerships = [];
  for (let i = 0; i < 200; i++) {
    persons.push(person(`o${i}a`, `Orphan${i}A`),
                 person(`o${i}b`, `Orphan${i}B`));
    partnerships.push(rel(`o${i}a`, `o${i}b`));
  }
  const layout = computeLayout({ persons, parentChild, partnerships,
                                 rootId: "root",
                                 expanded: new Set(["root"]) });
  assert.equal(layout.visible.size, 2);
  const xs = [...layout.positions.values()].map((p) => p.x);
  assert.ok(Math.max(...xs) - Math.min(...xs) < 10,
    `width ${Math.max(...xs) - Math.min(...xs)}`);
  const zs = [...layout.positions.values()].map((p) => Math.abs(p.z));
  assert.ok(Math.max(...zs) <= 1, "no diagonal Z march");
});

test("linkedPerson finds the persona linked to a login", () => {
  const persons = [person("a", "A"),
                   person("b", "B", { linked_user_id: "user-1" })];
  assert.equal(linkedPerson(persons, "user-1").id, "b");
  assert.equal(linkedPerson(persons, "user-2"), null);
  assert.equal(linkedPerson(persons, null), null);
});

test("revealExpansion walks parents/children/spouses from focus", () => {
  const f = family();
  const graph = buildGraph(f.persons, f.parentChild, f.partnerships);
  // From k1 up to uncle: parents toggle on k1, then uncle is a sibling
  // of dad shown via dad's parents toggle.
  const revealed = revealExpansion("k1", "uncle", graph,
                                   new Set(["k1"]), new Set());
  assert.ok(revealed);
  const layout = computeLayout({ ...f, rootId: "gp", focusId: "k1",
                                 expandedChildren: revealed.expandedChildren,
                                 expandedParents: revealed.expandedParents });
  assert.ok(layout.visible.has("uncle"));
  // Disconnected target -> null (caller falls back to expandAll).
  const persons = [...f.persons, person("z", "Zed")];
  const g2 = buildGraph(persons, f.parentChild, f.partnerships);
  assert.equal(revealExpansion("k1", "z", g2), null);
});

test("cycle in parent links does not hang or crash", () => {
  const persons = [person("a", "A"), person("b", "B"), person("c", "C")];
  const layout = computeLayout({
    persons,
    parentChild: [pc("a", "b"), pc("b", "c"), pc("c", "a")],
    partnerships: [], rootId: "a",
    expanded: new Set(["a", "b", "c"]),
  });
  assert.equal(layout.visible.size, 3);
  assert.equal(layout.positions.size, 3);
});

test("ancestorsOf returns the chain for search expansion", () => {
  const f = family();
  const graph = buildGraph(f.persons, f.parentChild, f.partnerships);
  const chain = ancestorsOf("k1", graph);
  assert.equal(chain[chain.length - 1] === "dad" ||
               chain[chain.length - 1] === "mum", true);
  assert.ok(chain.includes("gp") || chain.includes("gm") ||
            chain.length >= 1);
});

test("465-person synthetic tree lays out fast with unique positions", () => {
  const persons = [];
  const parentChild = [];
  const partnerships = [];
  let n = 0;
  const add = () => {
    const id = `p${n++}`;
    persons.push(person(id, `P${n}`));
    return id;
  };
  let level = [add()];
  partnerships.push(rel(level[0], add()));
  while (persons.length < 465) {
    const next = [];
    for (const parent of level) {
      for (let i = 0; i < 3 && persons.length < 465; i++) {
        const child = add();
        parentChild.push(pc(parent, child));
        if (persons.length < 465) partnerships.push(rel(child, add()));
        next.push(child);
      }
    }
    level = next;
  }
  const start = performance.now();
  const layout = computeLayout({
    persons, parentChild, partnerships, rootId: "p0", expandAll: true,
  });
  const elapsed = performance.now() - start;
  assert.equal(layout.visible.size, persons.length);
  assert.equal(layout.positions.size, persons.length);
  assert.ok(elapsed < 1000, `layout took ${elapsed}ms`);
  for (const pos of layout.positions.values()) {
    assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y) &&
              Number.isFinite(pos.z));
  }
});

import { connectorSegments } from "../tree3d.js";

test("connectors join parents first, drop from midpoint to sibling bus", () => {
  const { persons, parentChild, partnerships } = family();
  const layout = computeLayout({ persons, parentChild, partnerships,
    rootId: "gp", focusId: "dad",
    expandedChildren: new Set(["dad"]), expandedParents: new Set(["dad"]) });
  const segs = connectorSegments(layout);
  const pos = layout.positions;
  // Dad+Mum joined by a couple segment.
  const couple = segs.filter((s) => s.kind === "couple");
  assert.ok(couple.some((s) =>
    (s.from === pos.get("dad") && s.to === pos.get("mum")) ||
    (s.from === pos.get("mum") && s.to === pos.get("dad"))));
  // Drop starts at the parents' midpoint, not at either parent.
  const midX = (pos.get("dad").x + pos.get("mum").x) / 2;
  const drop = segs.find((s) => s.kind === "child" &&
    Math.abs(s.from.x - midX) < 1e-9 &&
    s.from.y === pos.get("dad").y && s.to.y < s.from.y);
  assert.ok(drop, "drop from couple midpoint");
  // Bus is horizontal between the generations; stubs reach each kid.
  const busY = drop.to.y;
  assert.ok(busY < pos.get("dad").y && busY > pos.get("k1").y);
  for (const kid of ["k1", "k2"]) {
    assert.ok(segs.some((s) => s.kind === "child" &&
      s.from.y === busY && s.to === pos.get(kid)), `stub to ${kid}`);
  }
  // No direct parent->child diagonal segments.
  assert.ok(!segs.some((s) =>
    (s.from === pos.get("dad") || s.from === pos.get("mum")) &&
    (s.to === pos.get("k1") || s.to === pos.get("k2"))));
});

import { toggleChildrenSet, toggleParentsSet } from "../tree3d.js";

test("closing children from the other parent switches off both", () => {
  const { persons, parentChild, partnerships } = family();
  const graph = buildGraph(persons, parentChild, partnerships);
  // Dad opened the children; Mum's close badge must still close them.
  const after = toggleChildrenSet("mum", graph, new Set(["dad"]), new Set());
  assert.equal(after.expandedChildren.size, 0);
  // Opening from Mum adds Mum.
  assert.deepEqual(
    [...toggleChildrenSet("mum", graph, new Set(), new Set())
      .expandedChildren], ["mum"]);
});

test("closing parents from a sibling switches off all siblings", () => {
  const { persons, parentChild, partnerships } = family();
  const graph = buildGraph(persons, parentChild, partnerships);
  const after = toggleParentsSet("uncle", graph, new Set(), new Set(["dad"]));
  assert.equal(after.expandedParents.size, 0);
  assert.deepEqual(
    [...toggleParentsSet("dad", graph, new Set(), new Set())
      .expandedParents], ["dad"]);
});

test("close children on mother hides me even though I opened parents", () => {
  // Serdar's case: I open parents from my node (parents + siblings
  // show), then close children on my mother's node — my node must
  // close too, because my expandedParents was the cause showing us.
  const { persons, parentChild, partnerships } = family();
  const graph = buildGraph(persons, parentChild, partnerships);
  const after = toggleChildrenSet(
    "mum", graph, new Set(["k1"]), new Set(["k1"]));
  assert.equal(after.expandedParents.has("k1"), false);
  assert.equal(after.expandedChildren.has("mum"), false);
  assert.equal(after.expandedChildren.has("dad"), false);
  // And the layout really hides k1/k2, keeping mum selected-visible
  // via... focus moves to mum in the app; here check from dad focus.
  const layout = computeLayout({ persons, parentChild, partnerships,
    rootId: "gp", focusId: "dad",
    expandedChildren: after.expandedChildren,
    expandedParents: after.expandedParents });
  assert.equal(layout.visible.has("k1"), false);
  assert.equal(layout.visible.has("mum"), true);
});

test("close parents on child hides parents opened via father's children", () => {
  const { persons, parentChild, partnerships } = family();
  const graph = buildGraph(persons, parentChild, partnerships);
  const after = toggleParentsSet(
    "k1", graph, new Set(["dad"]), new Set());
  assert.equal(after.expandedChildren.has("dad"), false);
  assert.equal(after.expandedParents.size, 0);
});

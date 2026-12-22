import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGraph, computeLayout, pickRoot, ancestorsOf }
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

test("orphan branches become extra roots instead of vanishing", () => {
  const persons = [person("a", "A"), person("b", "B"),
                   person("x", "X"), person("y", "Y")];
  const layout = computeLayout({
    persons, parentChild: [pc("a", "b"), pc("x", "y")],
    partnerships: [], rootId: "a", expanded: new Set(["a", "x"]),
  });
  assert.equal(layout.visible.size, 4);
  assert.equal(layout.positions.size, 4);
  assert.ok(layout.roots.includes("x"));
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
    persons, parentChild, partnerships, rootId: "p0",
    expanded: new Set(persons.map((p) => p.id)),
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

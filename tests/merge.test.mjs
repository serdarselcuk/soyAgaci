import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeTreeData, connectionsForPerson } from "../merge.js";
import { linkedPerson, initialExpansion, computeLayout }
  from "../tree3d.js";

const persons = [
  { id: "me", tree_id: "mine", first_name: "Serdar", last_name: "S" },
  { id: "dad-mine", tree_id: "mine", first_name: "Davut", last_name: "S" },
  { id: "dad-his", tree_id: "his", first_name: "Davut", last_name: "S",
    photo_path: "dad.jpg" },
  { id: "grandpa", tree_id: "his", first_name: "Dede", last_name: "S" },
  { id: "aunt", tree_id: "his", first_name: "Hala", last_name: "S" },
];
const parentChild = [
  { tree_id: "mine", parent_id: "dad-mine", child_id: "me" },
  { tree_id: "his", parent_id: "grandpa", child_id: "dad-his" },
  { tree_id: "his", parent_id: "grandpa", child_id: "aunt" },
];
const samePerson = [{
  status: "active", relationship_type: "same_person",
  tree_a_id: "mine", person_a_id: "dad-mine",
  tree_b_id: "his", person_b_id: "dad-his",
}];

test("same_person connection merges the other family into my tree", () => {
  const merged = mergeTreeData({ currentTreeId: "mine", persons,
    parentChild, partnerships: [], connections: samePerson });
  // Davut appears once (my persona), his father and sister join my tree.
  assert.deepEqual(merged.persons.map((p) => p.id).sort(),
    ["aunt", "dad-mine", "grandpa", "me"]);
  const dad = merged.persons.find((p) => p.id === "dad-mine");
  assert.deepEqual(dad._mergedPersonIds.sort(), ["dad-his", "dad-mine"]);
  assert.equal(dad.photo_path, "dad.jpg"); // filled from the duplicate
  assert.deepEqual(
    merged.parentChild.map((l) => `${l.parent_id}->${l.child_id}`).sort(),
    ["dad-mine->me", "grandpa->aunt", "grandpa->dad-mine"]);
});

test("without a connection nothing merges", () => {
  const merged = mergeTreeData({ currentTreeId: "mine", persons,
    parentChild, partnerships: [], connections: [] });
  assert.equal(merged.persons.length, 5);
});

test("revoked connections do not merge", () => {
  const merged = mergeTreeData({ currentTreeId: "mine", persons,
    parentChild, partnerships: [],
    connections: [{ ...samePerson[0], status: "revoked" }] });
  assert.equal(merged.persons.length, 5);
});

test("parent_of / spouse_of connections add the defining link", () => {
  const merged = mergeTreeData({ currentTreeId: "mine", persons,
    parentChild: [], partnerships: [],
    connections: [
      { status: "active", relationship_type: "parent_of",
        tree_a_id: "his", person_a_id: "grandpa",
        tree_b_id: "mine", person_b_id: "me" },
      { status: "active", relationship_type: "spouse_of",
        tree_a_id: "mine", person_a_id: "me",
        tree_b_id: "his", person_b_id: "aunt" },
    ] });
  assert.deepEqual(merged.parentChild.map((l) =>
    `${l.parent_id}->${l.child_id}`), ["grandpa->me"]);
  assert.equal(merged.partnerships.length, 1);
});

test("connectionsForPerson finds anchors across merged personas", () => {
  assert.equal(
    connectionsForPerson(samePerson, ["dad-mine", "dad-his"]).length, 1);
  assert.equal(connectionsForPerson(samePerson, ["me"]).length, 0);
});

test("adopt/connect merge: family is visible around me initially", () => {
  // Funda's own tree has just her; Serdar's tree has her persona
  // plus parents, a sibling, her spouse and her child. After the
  // same_person connection (adopt or connect_my_tree), opening her
  // tree me-centred must show that family without any toggling.
  const persons = [
    { id: "funda-me", tree_id: "funda-tree", first_name: "Funda",
      last_name: "S", linked_user_id: "funda" },
    { id: "funda-shared", tree_id: "serdar-tree", first_name: "Funda",
      last_name: "S", linked_user_id: "funda" },
    { id: "dad", tree_id: "serdar-tree", first_name: "Dad", last_name: "S" },
    { id: "mom", tree_id: "serdar-tree", first_name: "Mom", last_name: "S" },
    { id: "sibling", tree_id: "serdar-tree", first_name: "Sib",
      last_name: "S" },
    { id: "spouse", tree_id: "serdar-tree", first_name: "Spouse",
      last_name: "S" },
    { id: "child", tree_id: "serdar-tree", first_name: "Kid",
      last_name: "S" },
  ];
  const parentChild = [
    { tree_id: "serdar-tree", parent_id: "dad", child_id: "funda-shared" },
    { tree_id: "serdar-tree", parent_id: "mom", child_id: "funda-shared" },
    { tree_id: "serdar-tree", parent_id: "dad", child_id: "sibling" },
    { tree_id: "serdar-tree", parent_id: "mom", child_id: "sibling" },
    { tree_id: "serdar-tree", parent_id: "funda-shared", child_id: "child" },
    { tree_id: "serdar-tree", parent_id: "spouse", child_id: "child" },
  ];
  const partnerships = [
    { tree_id: "serdar-tree", person_a_id: "dad", person_b_id: "mom" },
    { tree_id: "serdar-tree", person_a_id: "funda-shared",
      person_b_id: "spouse" },
  ];
  const connections = [{
    status: "active", relationship_type: "same_person",
    tree_a_id: "serdar-tree", person_a_id: "funda-shared",
    tree_b_id: "funda-tree", person_b_id: "funda-me",
  }];
  const merged = mergeTreeData({ currentTreeId: "funda-tree",
    persons, parentChild, partnerships, connections });
  // One Funda node, and it is her own tree's persona.
  assert.equal(merged.persons.filter(
    (p) => p.first_name === "Funda").length, 1);
  const me = linkedPerson(merged.persons, "funda");
  assert.equal(me.id, "funda-me");
  const init = initialExpansion(me.id, { includeParents: true });
  const layout = computeLayout({
    persons: merged.persons, parentChild: merged.parentChild,
    partnerships: merged.partnerships, rootId: "funda-me",
    focusId: me.id, expandedChildren: init.expandedChildren,
    expandedParents: init.expandedParents,
  });
  for (const id of ["funda-me", "dad", "mom", "sibling", "spouse",
                    "child"]) {
    assert.ok(layout.visible.has(id), `${id} should be visible`);
    assert.ok(layout.positions.has(id), `${id} should be positioned`);
  }
});

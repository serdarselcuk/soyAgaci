import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeInteraction, initialInteractionState }
  from "../interaction.js";

const S = (selectedId = null, detailsOpen = false) =>
  ({ selectedId, detailsOpen });

test("click unselected node selects it and opens details", () => {
  const r = nodeInteraction(S(), { type: "click", personId: "a",
                                   hasChildren: true });
  assert.deepEqual(r.state, S("a", true));
  assert.deepEqual(r.actions, ["select", "open-details", "focus-gentle"]);
});

test("click a different node reselects instead of toggling", () => {
  const r = nodeInteraction(S("a", true),
                            { type: "click", personId: "b",
                              hasChildren: true });
  assert.deepEqual(r.state, S("b", true));
  assert.ok(r.actions.includes("select"));
  assert.ok(!r.actions.includes("toggle-children"));
});

test("click selected node toggles children, keeps details open", () => {
  const r = nodeInteraction(S("a", true),
                            { type: "click", personId: "a",
                              hasChildren: true });
  assert.deepEqual(r.state, S("a", true));
  assert.deepEqual(r.actions, ["toggle-children", "open-details"]);
});

test("click selected childless node hints and does not deselect", () => {
  const r = nodeInteraction(S("a", true),
                            { type: "click", personId: "a",
                              hasChildren: false });
  assert.deepEqual(r.state, S("a", true));
  assert.deepEqual(r.actions, ["open-details", "hint-no-children"]);
});

test("right-click/long-press selects and toggles parents", () => {
  const r = nodeInteraction(S(), { type: "parents", personId: "a",
                                   hasParents: true });
  assert.deepEqual(r.state, S("a", true));
  assert.deepEqual(r.actions,
                   ["select", "focus-gentle", "toggle-parents",
                    "open-details"]);
  const again = nodeInteraction(r.state, { type: "parents",
                                           personId: "a",
                                           hasParents: true });
  assert.deepEqual(again.actions, ["toggle-parents", "open-details"]);
});

test("parents gesture with no parents hints, still selects", () => {
  const r = nodeInteraction(S("b", true), { type: "parents",
                                            personId: "a",
                                            hasParents: false });
  assert.deepEqual(r.state, S("a", true));
  assert.ok(r.actions.includes("hint-no-parents"));
  assert.ok(!r.actions.includes("toggle-parents"));
});

test("empty click and Esc deselect and close details", () => {
  for (const type of ["empty", "escape"]) {
    const r = nodeInteraction(S("a", true), { type });
    assert.deepEqual(r.state, S(null, false));
    assert.deepEqual(r.actions, ["deselect", "close-details"]);
  }
  // Already clear: no-op.
  assert.deepEqual(nodeInteraction(S(), { type: "empty" }).actions, []);
  // Click event without a person is treated as empty space.
  assert.deepEqual(
    nodeInteraction(S("a", true), { type: "click" }).state, S(null, false));
});

test("arrow keys toggle selected node's children/parents", () => {
  assert.deepEqual(
    nodeInteraction(S("a", true),
                    { type: "key-children", hasChildren: true }).actions,
    ["toggle-children", "open-details"]);
  assert.deepEqual(
    nodeInteraction(S("a", true),
                    { type: "key-parents", hasParents: false }).actions,
    ["open-details", "hint-no-parents"]);
  // No selection: keys do nothing.
  assert.deepEqual(
    nodeInteraction(S(), { type: "key-children", hasChildren: true }).actions,
    []);
  assert.deepEqual(
    nodeInteraction(S(), { type: "key-parents", hasParents: true }).actions,
    []);
});

test("select (search/relative) selects, opens details, focuses", () => {
  const r = nodeInteraction(S("a", true), { type: "select", personId: "z" });
  assert.deepEqual(r.state, S("z", true));
  assert.deepEqual(r.actions, ["select", "open-details", "focus"]);
});

test("center selects me without forcing details open", () => {
  const closed = nodeInteraction(S("a", false),
                                 { type: "center", personId: "me" });
  assert.deepEqual(closed.state, S("me", false));
  assert.deepEqual(closed.actions, ["select", "focus"]);
  const open = nodeInteraction(S("a", true),
                               { type: "center", personId: "me" });
  assert.deepEqual(open.state, S("me", true));
  assert.deepEqual(open.actions, ["select", "open-details", "focus"]);
});

test("initial state is nothing selected, details closed", () => {
  assert.deepEqual(initialInteractionState, S(null, false));
});

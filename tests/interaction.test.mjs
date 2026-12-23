import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeInteraction, initialInteractionState }
  from "../interaction.js";

const S = (selectedId = null, detailsOpen = false) =>
  ({ selectedId, detailsOpen });

test("single click selects/focuses without opening details", () => {
  const r = nodeInteraction(S(), { type: "click", personId: "a",
                                   hasChildren: true });
  assert.deepEqual(r.state, S("a", false));
  assert.ok(r.actions.includes("select"));
  assert.ok(!r.actions.includes("open-details"));
});

test("click a different node reselects and closes details", () => {
  const r = nodeInteraction(S("a", true),
                            { type: "click", personId: "b",
                              hasChildren: true });
  assert.deepEqual(r.state, S("b", false));
  assert.ok(r.actions.includes("close-details"));
  assert.ok(!r.actions.includes("toggle-children"));
});

test("click selected node keeps details as-is, no toggle", () => {
  const open = nodeInteraction(S("a", true),
                               { type: "click", personId: "a" });
  assert.deepEqual(open.state, S("a", true));
  assert.ok(!open.actions.includes("toggle-children"));
  const closed = nodeInteraction(S("a", false),
                                 { type: "click", personId: "a" });
  assert.deepEqual(closed.state, S("a", false));
});

test("double-click opens details", () => {
  const r = nodeInteraction(S("a", false),
                            { type: "double-click", personId: "a" });
  assert.deepEqual(r.state, S("a", true));
  assert.ok(r.actions.includes("open-details"));
});

test("right-click/long-press opens context menu, not details", () => {
  const r = nodeInteraction(S(), { type: "context", personId: "a" });
  assert.deepEqual(r.state, S("a", false));
  assert.ok(r.actions.includes("open-menu"));
  assert.ok(!r.actions.includes("open-details"));
});

test("menu options toggle children/parents or open details", () => {
  assert.deepEqual(
    nodeInteraction(S("a", false),
                    { type: "menu-children", hasChildren: true }).actions,
    ["toggle-children", "close-menu"]);
  assert.deepEqual(
    nodeInteraction(S("a", false),
                    { type: "menu-parents", hasParents: false }).actions,
    ["hint-no-parents", "close-menu"]);
  const details = nodeInteraction(S("a", false), { type: "menu-details" });
  assert.deepEqual(details.state, S("a", true));
  assert.ok(details.actions.includes("open-details"));
});

test("empty click and Esc deselect and close details", () => {
  for (const type of ["empty", "escape"]) {
    const r = nodeInteraction(S("a", true), { type });
    assert.deepEqual(r.state, S(null, false));
    assert.deepEqual(r.actions, ["deselect", "close-details", "close-menu"]);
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
    ["toggle-children"]);
  assert.deepEqual(
    nodeInteraction(S("a", true),
                    { type: "key-parents", hasParents: false }).actions,
    ["hint-no-parents"]);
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

test("node badges toggle children/parents and select the person", () => {
  const open = nodeInteraction(
    { selectedId: null, detailsOpen: false },
    { type: "badge-children", personId: "dad", hasChildren: true });
  assert.equal(open.state.selectedId, "dad");
  assert.deepEqual(open.actions, ["toggle-children", "close-menu"]);
  const close = nodeInteraction(
    { selectedId: "dad", detailsOpen: true },
    { type: "badge-parents", personId: "dad", hasParents: true });
  assert.equal(close.state.detailsOpen, true);
  assert.deepEqual(close.actions, ["toggle-parents", "close-menu"]);
});

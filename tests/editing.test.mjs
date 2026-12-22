import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validatePersonEdit, diffPerson, detectApprover, wouldCreateCycle,
  planRelationshipChange, buildChangeSummary,
} from "../editing.js";

const ME = "user-me";
const OTHER = "user-other";
const THIRD = "user-third";

test("validatePersonEdit normalises and catches DB-check violations", () => {
  const ok = validatePersonEdit({
    first_name: " Ada ", last_name: "Yilmaz", gender: "Female",
    birth_date: "1990-05-01", death_date: "", is_living: true,
    generation: "7", email: "ada@example.com",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.values.first_name, "Ada");
  assert.equal(ok.values.gender, "female");
  assert.equal(ok.values.death_date, null);
  assert.equal(ok.values.generation, 7);

  const bad = validatePersonEdit({
    first_name: " ", birth_date: "2000-01-01", death_date: "1999-01-01",
    is_living: true, generation: "x", email: "nope",
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("First name")));
  assert.ok(bad.errors.some((e) => e.includes("before birth")));
  assert.ok(bad.errors.some((e) => e.includes("living")));
});

test("diffPerson only returns changed fields, '' equals null", () => {
  const person = { first_name: "Ada", last_name: "", birth_date: null,
                   is_living: true, notes: "hi" };
  assert.deepEqual(
    diffPerson(person, { first_name: "Ada", last_name: null,
                         birth_date: "1990-01-01", is_living: true }),
    { birth_date: "1990-01-01" });
  assert.deepEqual(diffPerson(person, { first_name: "Ada" }), {});
});

test("detectApprover: purely local persona needs no approval", () => {
  const person = { id: "p1", tree_id: "t1", linked_user_id: null };
  assert.equal(detectApprover({ person, currentUserId: ME }), null);
  // Linked to me: still mine to edit.
  assert.equal(detectApprover({
    person: { ...person, linked_user_id: ME }, currentUserId: ME }), null);
});

test("detectApprover: linked to another user wins", () => {
  const person = { id: "p1", tree_id: "t1", linked_user_id: OTHER };
  assert.equal(detectApprover({ person, currentUserId: ME }), OTHER);
});

test("detectApprover: active connection to another tree owner", () => {
  const person = { id: "p1", tree_id: "t1", linked_user_id: ME };
  const connections = [{
    id: "c1", connection_request_id: "r1", status: "active",
    tree_a_id: "t1", person_a_id: "p1", tree_b_id: "t2", person_b_id: "p9",
  }];
  const connectionRequests = [{
    id: "r1", requester_id: ME, recipient_id: OTHER, status: "accepted",
  }];
  assert.equal(detectApprover({
    person, currentUserId: ME, connections, connectionRequests }), OTHER);
  // Revoked connection: no conflict.
  assert.equal(detectApprover({
    person, currentUserId: ME,
    connections: [{ ...connections[0], status: "revoked" }],
    connectionRequests }), null);
  // Connection involving a different persona: no conflict.
  assert.equal(detectApprover({
    person: { id: "p2", tree_id: "t1", linked_user_id: null },
    currentUserId: ME, connections, connectionRequests }), null);
  // treeOwners map works without request rows (demo mode).
  assert.equal(detectApprover({
    person, currentUserId: ME, connections,
    treeOwners: { t2: THIRD } }), THIRD);
});

test("wouldCreateCycle detects self and ancestor loops", () => {
  const links = [
    { parent_id: "gp", child_id: "p" },
    { parent_id: "p", child_id: "c" },
  ];
  assert.equal(wouldCreateCycle(links, "c", "gp"), true);
  assert.equal(wouldCreateCycle(links, "p", "p"), true);
  assert.equal(wouldCreateCycle(links, "gp", "c"), false);
  assert.equal(wouldCreateCycle(links, "x", "c"), false);
});

test("planRelationshipChange anchors on the shared persona", () => {
  const local = { id: "a" };
  const shared = { id: "b" };
  const approverOf = (p) => (p.id === "b" ? OTHER : null);

  // Neither shared: direct.
  assert.deepEqual(planRelationshipChange({
    changeType: "add_parent", subject: local, related: { id: "c" },
    approverOf }), {
    conflict: false, approverId: null, anchorPersonId: "a",
    changeType: "add_parent", relatedPersonId: "c" });

  // Related side shared: flip orientation, anchor on shared.
  assert.deepEqual(planRelationshipChange({
    changeType: "add_parent", subject: local, related: shared,
    approverOf }), {
    conflict: true, approverId: OTHER, anchorPersonId: "b",
    changeType: "add_child", relatedPersonId: "a" });

  // Subject shared: keep orientation.
  assert.deepEqual(planRelationshipChange({
    changeType: "remove_spouse", subject: shared, related: local,
    approverOf }), {
    conflict: true, approverId: OTHER, anchorPersonId: "b",
    changeType: "remove_spouse", relatedPersonId: "a" });
});

test("buildChangeSummary bakes in name snapshots", () => {
  assert.equal(buildChangeSummary({
    changeType: "update_person", personName: "Ada Yilmaz",
    payload: { fields: { birth_place: "Trabzon", is_living: false } },
    requesterUsername: "sersel61",
  }), "Edit Ada Yilmaz in @sersel61's tree: birth place → Trabzon, " +
      "living status → deceased");
  assert.equal(buildChangeSummary({
    changeType: "add_child", personName: "Ada Yilmaz",
    relatedName: "Bora Yilmaz", requesterUsername: "sersel61",
  }), "Add Bora Yilmaz as a child of Ada Yilmaz in @sersel61's tree");
  assert.match(buildChangeSummary({
    changeType: "delete_person", personName: "Ada Yilmaz",
  }), /Delete Ada Yilmaz in the requester's tree/);
});

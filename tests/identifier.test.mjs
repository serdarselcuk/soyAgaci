import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyIdentifier } from "../identifier.js";

test("email identifiers", () => {
  assert.deepEqual(classifyIdentifier("  Person@Example.COM "),
    { kind: "email", value: "person@example.com", valid: true });
  assert.equal(classifyIdentifier("not-an-email@").valid, false);
});

test("username identifiers", () => {
  assert.deepEqual(classifyIdentifier(" some_user1 "),
    { kind: "username", value: "some_user1", valid: true });
  assert.equal(classifyIdentifier("ab").valid, false);
  assert.equal(classifyIdentifier("bad name!").valid, false);
});

test("empty identifier", () => {
  assert.deepEqual(classifyIdentifier("  "), { kind: "empty", value: "" });
});

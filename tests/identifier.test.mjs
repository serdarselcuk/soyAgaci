import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyIdentifier, isAutoUsername, validateUsername }
  from "../identifier.js";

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

test("auto-generated invited-user usernames are detected", () => {
  assert.equal(isAutoUsername("user_53aabca29d"), true);
  assert.equal(isAutoUsername("user_53aabca29d_2"), true);
  assert.equal(isAutoUsername("sersel61"), false);
  assert.equal(isAutoUsername("user_funda"), false);
  assert.equal(isAutoUsername(""), false);
  assert.equal(isAutoUsername(null), false);
});

test("validateUsername enforces the profile pattern", () => {
  assert.equal(validateUsername("  funda_kayn "), "funda_kayn");
  assert.equal(validateUsername("ab"), null);
  assert.equal(validateUsername("bad name!"), null);
  assert.equal(validateUsername("user_53aabca29d"), null);
  assert.equal(validateUsername(""), null);
});

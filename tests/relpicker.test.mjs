import { test } from "node:test";
import assert from "node:assert/strict";
import { foldName, splitFullName, searchPersons, exactNameMatches }
  from "../relpicker.js";

const people = [
  { id: "1", first_name: "Ahmet Hamdi", last_name: "Tanpınar" },
  { id: "2", first_name: "Ahmet", last_name: "Yılmaz" },
  { id: "3", first_name: "Fatma", last_name: "Tanpınar" },
  { id: "4", first_name: "İbrahim", last_name: "Şahin" },
];

test("splitFullName: last word is the surname, the rest the first name", () => {
  assert.deepEqual(splitFullName("Ahmet Hamdi Tanpinar"),
    { firstName: "Ahmet Hamdi", lastName: "Tanpinar" });
  assert.deepEqual(splitFullName("  Fatma   Yılmaz "),
    { firstName: "Fatma", lastName: "Yılmaz" });
});

test("splitFullName: a single word never invents a surname", () => {
  assert.deepEqual(splitFullName("Ahmet"),
    { firstName: "Ahmet", lastName: "" });
  assert.deepEqual(splitFullName("  "),
    { firstName: "", lastName: "" });
});

test("foldName matches Turkish names typed without diacritics", () => {
  assert.equal(foldName("Tanpınar"), foldName("TANPINAR"));
  assert.equal(foldName("İbrahim Şahin"), "ibrahim sahin");
  assert.equal(foldName("Işık"), "isik");
});

test("searchPersons finds people by partial, reordered, folded names", () => {
  assert.deepEqual(
    searchPersons(people, "tanpinar").map((p) => p.id).sort(), ["1", "3"]);
  assert.deepEqual(
    searchPersons(people, "hamdi tanpinar").map((p) => p.id), ["1"]);
  assert.deepEqual(
    searchPersons(people, "tanpinar hamdi").map((p) => p.id), ["1"]);
  assert.deepEqual(
    searchPersons(people, "ibrahim sahin").map((p) => p.id), ["4"]);
  assert.deepEqual(searchPersons(people, "yokboyle"), []);
});

test("searchPersons ranks exact and prefix matches first, excludes self", () => {
  assert.equal(searchPersons(people, "ahmet")[0].id, "2");
  assert.deepEqual(
    searchPersons(people, "ahmet", { excludeId: "2" }).map((p) => p.id),
    ["1"]);
  assert.equal(searchPersons(people, "", { limit: 2 }).length, 2);
});

test("exactNameMatches warns about a likely duplicate", () => {
  assert.deepEqual(
    exactNameMatches(people, "Ahmet Hamdi", "Tanpinar").map((p) => p.id),
    ["1"]);
  assert.deepEqual(exactNameMatches(people, "Yeni", "Kişi"), []);
  assert.deepEqual(
    exactNameMatches(people, "Ahmet", "Yılmaz", { excludeId: "2" }), []);
});

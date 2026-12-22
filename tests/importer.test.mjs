// Synthetic tests for importer.js — run: node --test tests/
// All names/dates here are invented; no real family data.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeName, parseDateValue, buildImportPlan, wouldCreateCycle,
  matchPhotoFiles, looksLikeLegacySheet,
} from "../importer.js";

const H = {
  gen: "Nesil", first: "Adi", last: "Soyadi", father: "Baba Adi",
  mother: "Anne Adi", birth: "Dogum Tarihi", birthPlace: "Dogum Yeri",
  death: "Olum Tarihi", spouseFirst: "Esinin Adi",
  spouseLast: "Esinin Soyadi", spouseFather: "Esinin Babasi",
  phone: "Telefon", email: "Email", photo: "Fotograf",
};
const row = (o) => Object.fromEntries(
  Object.entries(o).map(([k, v]) => [H[k], v]));

test("normalizeName folds Turkish İ/I/ı and diacritics", () => {
  assert.equal(normalizeName("İBRAHİM"), "ibrahim");
  assert.equal(normalizeName("Ibrahim"), "ibrahim");
  assert.equal(normalizeName("ıbrahim"), "ibrahim");
  assert.equal(normalizeName("Selçuk"), normalizeName("SELCUK"));
  assert.equal(normalizeName("Şükrü  Ğ"), "sukru g");
  assert.equal(normalizeName("  Ayşe   Nur "), "ayse nur");
});

test("parseDateValue handles every shape in the legacy sheet", () => {
  assert.deepEqual(parseDateValue(new Date(1950, 2, 12)),
    { date: "1950-03-12", year: 1950, kind: "full", raw: "1950-03-12" });
  assert.equal(parseDateValue("12/03/1950").date, "1950-03-12");
  assert.equal(parseDateValue("12.3.1950").date, "1950-03-12");
  assert.equal(parseDateValue("12 / 3 / 1950").date, "1950-03-12");
  assert.equal(parseDateValue("1950-03-12").date, "1950-03-12");
  assert.deepEqual(parseDateValue(1932),
    { date: null, year: 1932, kind: "year", raw: "1932" });
  assert.equal(parseDateValue("1932").kind, "year");
  assert.equal(parseDateValue("?").kind, "unknown");
  assert.equal(parseDateValue(".").kind, "malformed");
  assert.equal(parseDateValue("12345/01/2000").kind, "malformed"); // 5-digit day
  assert.equal(parseDateValue("31/02/2000").kind, "malformed");    // not a real date
  assert.equal(parseDateValue("").kind, "empty");
  assert.equal(parseDateValue(null).kind, "empty");
});

test("looksLikeLegacySheet recognises the legacy headers", () => {
  assert.equal(looksLikeLegacySheet(Object.values(H)), true);
  assert.equal(looksLikeLegacySheet(["Name", "Age"]), false);
});

test("row mapping: dates, death ?, notes preserve raw text", () => {
  const plan = buildImportPlan([
    row({ gen: 3, first: "Test", last: "Person", father: "Dad Name",
          mother: "Mum", birth: 1932, birthPlace: "Somewhere",
          death: "?", phone: 5551234567, email: "a@example.com",
          photo: "test.jpg" }),
    row({ gen: 3, first: "Year", last: "Death", birth: "01/01/1900",
          death: 1975 }),
  ], { nowYear: 2026 });
  const [a, b] = plan.persons.filter((p) => p.source === "row");
  assert.equal(a.birth_date, null);
  assert.match(a.notes, /Birth: 1932 \(year only\)/);
  assert.match(a.notes, /Father \(Baba Adi\): Dad Name/);
  assert.match(a.notes, /Mother \(Anne Adi\): Mum/);
  assert.equal(a.is_living, false);          // death "?"
  assert.equal(a.death_date, null);
  assert.equal(a.phone, "5551234567");
  assert.equal(a.legacy_id, "excel-row-2");
  assert.equal(a.photoFilename, "test.jpg");
  assert.equal(b.is_living, false);          // death year only
  assert.match(b.notes, /Death: 1975 \(year only\)/);
  assert.equal(plan.stats.photosReferenced, 1);
});

test("father matched to a row one generation up; gender inferred", () => {
  const plan = buildImportPlan([
    row({ gen: 1, first: "İbrahim", last: "Yılmaz", birth: 1900 }),
    row({ gen: 2, first: "Child", last: "Yılmaz", father: "Ibrahim",
          birth: 1930 }),
  ]);
  assert.equal(plan.stats.fatherMatched, 1);
  assert.equal(plan.stats.createdFathers, 0);
  const father = plan.persons.find((p) => p.source === "row" && p.generation === 1);
  assert.equal(father.gender, "male");
  assert.equal(plan.parentLinks.length, 1);
});

test("implausible father age is not matched; placeholder created", () => {
  const plan = buildImportPlan([
    row({ gen: 1, first: "Young", last: "Namesake", birth: 1925 }),
    row({ gen: 2, first: "Child", last: "Namesake", father: "Young",
          birth: 1930 }),
  ]);
  assert.equal(plan.stats.fatherMatched, 0);
  assert.equal(plan.stats.createdFathers, 1);
});

test("siblings share created parents; same mother name, other father differs", () => {
  const plan = buildImportPlan([
    row({ gen: 2, first: "Kid1", last: "A", father: "Dad", mother: "Fatma" }),
    row({ gen: 2, first: "Kid2", last: "A", father: "Dad", mother: "Fatma" }),
    row({ gen: 2, first: "Kid3", last: "B", father: "Other", mother: "Fatma" }),
  ]);
  assert.equal(plan.stats.createdFathers, 2);
  assert.equal(plan.stats.createdMothers, 2); // Fatma-of-Dad != Fatma-of-Other
  assert.equal(plan.parentLinks.length, 6);
  // parent pairs become partnerships, deduplicated across siblings
  assert.equal(plan.stats.parentPairPartnerships, 2);
});

test("spouse not a row is created once, gender unknown, father noted", () => {
  const plan = buildImportPlan([
    row({ gen: 2, first: "Husband", last: "A", spouseFirst: "Wife",
          spouseLast: "B", spouseFather: "Her Dad" }),
    row({ gen: 3, first: "Kid", last: "A", father: "Husband", mother: "Wife" }),
  ]);
  assert.equal(plan.stats.createdSpouses, 1);
  const wife = plan.persons.find((p) => p.source === "spouse");
  assert.equal(wife.gender, "female"); // inferred later as the mother
  assert.match(wife.notes, /Father \(Esinin Babasi\): Her Dad/);
  // The child links to the created spouse as mother, no duplicate mother.
  assert.equal(plan.stats.createdMothers, 0);
  assert.equal(plan.stats.motherMatched, 1);
  assert.equal(plan.partnerships.length, 1);
});

test("spouse matching a row links both; reciprocal rows dedupe", () => {
  const plan = buildImportPlan([
    row({ gen: 2, first: "Alpha", last: "One", spouseFirst: "Beta",
          spouseLast: "Two", birth: 1960 }),
    row({ gen: 2, first: "Beta", last: "Two", spouseFirst: "Alpha",
          spouseLast: "One", birth: 1962 }),
  ]);
  assert.equal(plan.stats.createdSpouses, 0);
  assert.equal(plan.stats.spouseMatched, 2);
  assert.equal(plan.partnerships.length, 1);
});

test("ambiguous father (identical namesakes) creates placeholder, counted", () => {
  const plan = buildImportPlan([
    row({ gen: 1, first: "Mehmet", last: "A", birth: 1900 }),
    row({ gen: 1, first: "Mehmet", last: "A", birth: 1900 }),
    row({ gen: 2, first: "Kid", last: "A", father: "Mehmet", birth: 1930 }),
  ]);
  assert.equal(plan.stats.fatherAmbiguous, 1);
  assert.equal(plan.stats.fatherMatched, 0);
  assert.equal(plan.stats.createdFathers, 1);
  assert.equal(plan.parentLinks.length, 1); // still connected
});

test("self-link and cycle guards", () => {
  const parentOf = new Map([["b", new Set(["a"])], ["c", new Set(["b"])]]);
  assert.equal(wouldCreateCycle(parentOf, "c", "a"), true);
  assert.equal(wouldCreateCycle(parentOf, "a", "a"), true);
  assert.equal(wouldCreateCycle(parentOf, "a", "c"), false);

  // A row naming itself as father (same name, same generation) must not
  // link to itself; a placeholder father is created instead.
  const plan = buildImportPlan([
    row({ gen: 2, first: "Same", last: "Name", father: "Same" }),
  ]);
  const self = plan.persons.find((p) => p.source === "row");
  assert.ok(plan.parentLinks.every((l) => l.parentKey !== self.key));
  assert.equal(plan.stats.createdFathers, 1);
});

test("legacy ids are unique across the whole plan", () => {
  const plan = buildImportPlan([
    row({ gen: 1, first: "A", last: "One", spouseFirst: "S", spouseLast: "X" }),
    row({ gen: 2, first: "B", last: "One", father: "A", mother: "S" }),
    row({ gen: 2, first: "C", last: "Two", father: "Ghost", mother: "S" }),
  ]);
  const ids = plan.persons.map((p) => p.legacy_id);
  assert.equal(new Set(ids).size, ids.length);
});

test("matchPhotoFiles is case-insensitive and reports gaps", () => {
  const plan = buildImportPlan([
    row({ gen: 1, first: "A", photo: "Photo1.JPG" }),
    row({ gen: 1, first: "B", photo: "photo2.jpg" }),
  ]);
  const { matched, unmatchedFiles, missingFilenames } =
    matchPhotoFiles(plan, [{ name: "photo1.jpg" }, { name: "extra.jpg" }]);
  assert.equal(matched.length, 1);
  assert.equal(unmatchedFiles.length, 1);
  assert.deepEqual(missingFilenames, ["photo2.jpg"]);
});

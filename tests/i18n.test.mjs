import { test } from "node:test";
import assert from "node:assert/strict";
import { STRINGS, t, setLanguage, getLanguage, normalizeLanguage,
         resolveLanguage, formatDate, formatNumber, applyTranslations }
  from "../i18n.js";

test("dictionary parity: every en key exists in tr and vice versa", () => {
  const en = Object.keys(STRINGS.en).sort();
  const tr = Object.keys(STRINGS.tr).sort();
  assert.deepEqual(tr, en);
  assert.ok(en.length > 200, `expected a full UI dictionary, got ${en.length}`);
  for (const lang of ["en", "tr"]) {
    for (const [key, value] of Object.entries(STRINGS[lang])) {
      assert.equal(typeof value, "string", `${lang}.${key}`);
      assert.ok(value.trim().length > 0, `${lang}.${key} is empty`);
    }
  }
});

test("placeholders match between languages", () => {
  const placeholders = (s) =>
    [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of Object.keys(STRINGS.en)) {
    assert.deepEqual(placeholders(STRINGS.tr[key]),
                     placeholders(STRINGS.en[key]), key);
  }
});

test("t interpolates placeholders and formats numbers per locale", () => {
  setLanguage("en");
  assert.equal(t("me.youAre", { name: "Ada" }),
               "★ You are Ada in this tree");
  assert.equal(t("tree.photoMeta", { people: 1234, photos: 35 }),
               "1,234 people · 35 with photos.");
  setLanguage("tr");
  assert.equal(t("me.youAre", { name: "Ada" }),
               "★ Bu ağaçta Ada sizsiniz");
  assert.equal(t("tree.photoMeta", { people: 1234, photos: 35 }),
               "1.234 kişi · 35 fotoğraflı.");
  assert.equal(t("details.showChildren", { count: 3 }),
               "Çocukları göster (3)");
  assert.equal(t("details.showParents", { count: 2 }),
               "Ebeveynleri göster (2)");
  setLanguage("en");
});

test("t falls back to English, then to the key", () => {
  setLanguage("tr");
  assert.equal(t("no.such.key"), "no.such.key");
  assert.equal(t("auth.login"), "Giriş yap");
  setLanguage("en");
  assert.equal(t("auth.login"), "Log in");
  assert.equal(t("auth.signup"), "Create account");
});

test("missing params leave the placeholder visible", () => {
  setLanguage("en");
  assert.equal(t("me.youAre", {}), "★ You are {name} in this tree");
  assert.equal(t("me.youAre", { name: null }),
               "★ You are {name} in this tree");
});

test("language resolution: profile > stored > browser", () => {
  assert.equal(resolveLanguage({ profileLanguage: "tr",
    storedLanguage: "en", browserLanguage: "en-US" }), "tr");
  assert.equal(resolveLanguage({ profileLanguage: null,
    storedLanguage: "tr", browserLanguage: "en-US" }), "tr");
  assert.equal(resolveLanguage({ browserLanguage: "tr-TR" }), "tr");
  assert.equal(resolveLanguage({ browserLanguage: "de-DE" }), "en");
  assert.equal(resolveLanguage({}), "en");
  assert.equal(resolveLanguage({ profileLanguage: "fr",
    storedLanguage: "tr" }), "tr");
  assert.equal(normalizeLanguage("TR"), "tr");
  assert.equal(normalizeLanguage("en-GB"), "en");
  assert.equal(normalizeLanguage(""), null);
  setLanguage("fr");
  assert.equal(getLanguage(), "en");
});

test("dates and numbers use tr-TR / en-US", () => {
  assert.equal(formatDate("1961-05-17", "en"), "May 17, 1961");
  assert.equal(formatDate("1961-05-17", "tr"), "17 May 1961");
  assert.equal(formatDate("", "tr"), "");
  assert.equal(formatDate("not-a-date", "tr"), "not-a-date");
  assert.equal(formatNumber(1234567, "en"), "1,234,567");
  assert.equal(formatNumber(1234567, "tr"), "1.234.567");
});

test("applyTranslations fills text, placeholder, title, aria-label", () => {
  const make = (dataset) => ({
    dataset, textContent: "", innerHTML: "", placeholder: "",
    title: "", attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    matches: () => false,
  });
  const els = {
    "[data-i18n]": [make({ i18n: "auth.login" })],
    "[data-i18n-html]": [make({ i18nHtml: "tree.hint" })],
    "[data-i18n-placeholder]": [make({ i18nPlaceholder: "tree.findPlaceholder" })],
    "[data-i18n-title]": [make({ i18nTitle: "details.unlinkTitle" })],
    "[data-i18n-aria-label]": [make({ i18nAriaLabel: "details.close" })],
  };
  const root = { querySelectorAll: (sel) => els[sel] || [],
                 matches: () => false };
  setLanguage("tr");
  applyTranslations(root);
  assert.equal(els["[data-i18n]"][0].textContent, "Giriş yap");
  assert.match(els["[data-i18n-html]"][0].innerHTML, /<strong>tıklayın<\/strong>/);
  assert.equal(els["[data-i18n-placeholder]"][0].placeholder,
               "Bir kişi bulun…");
  assert.match(els["[data-i18n-title]"][0].title, /silmez/);
  assert.equal(els["[data-i18n-aria-label]"][0].attrs["aria-label"],
               "Ayrıntıları kapat");
  setLanguage("en");
  applyTranslations(root);
  assert.equal(els["[data-i18n]"][0].textContent, "Log in");
  assert.equal(els["[data-i18n-placeholder]"][0].placeholder,
               "Find a person…");
});

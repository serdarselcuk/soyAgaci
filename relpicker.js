// Pure helpers for the unified "search existing / add new" relation
// picker in the person-details panel. Kept DOM-free so the name
// splitting and matching rules are unit-testable.

// Fold a name for comparison: lowercase, strip Turkish/Latin diacritics
// so "Tanpınar", "Tanpinar" and "TANPINAR" all match each other.
export function foldName(text) {
  return String(text || "")
    .replace(/İ/g, "i").replace(/I/g, "ı")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i").replace(/ş/g, "s").replace(/ğ/g, "g")
    .replace(/ç/g, "c").replace(/ö/g, "o").replace(/ü/g, "u")
    .replace(/\s+/g, " ").trim();
}

const fullNameOf = (p) =>
  `${p.first_name || ""} ${p.last_name || ""}`.trim();

// "Ahmet Hamdi Tanpinar" -> first "Ahmet Hamdi", last "Tanpinar".
// A single word is a first name only; we never guess a surname.
export function splitFullName(text) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { firstName: "", lastName: "" };
  if (words.length === 1) return { firstName: words[0], lastName: "" };
  return {
    firstName: words.slice(0, -1).join(" "),
    lastName: words[words.length - 1],
  };
}

// Rank existing people for a typed query: exact full name first, then
// name-prefix, then word-prefix (surname typed first), then substring.
// Every query word must appear somewhere in the name, so "hamdi
// tanpinar" and "tanpinar hamdi" both find Ahmet Hamdi Tanpinar.
export function searchPersons(persons, query, { excludeId = null,
                                                 limit = 8 } = {}) {
  const q = foldName(query);
  const pool = (persons || []).filter((p) => p.id !== excludeId);
  if (!q) return pool.slice(0, limit);
  const words = q.split(" ");
  const scored = [];
  for (const person of pool) {
    const name = foldName(fullNameOf(person));
    if (!words.every((w) => name.includes(w))) continue;
    let rank = 3;
    if (name === q) rank = 0;
    else if (name.startsWith(q)) rank = 1;
    else if (words.every((w) =>
      name.split(" ").some((part) => part.startsWith(w)))) rank = 2;
    scored.push({ person, rank, name });
  }
  // Shorter names first within a rank: "Ahmet Yılmaz" beats
  // "Ahmet Hamdi Tanpınar" for the query "ahmet".
  scored.sort((a, b) => a.rank - b.rank ||
    a.name.length - b.name.length || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map((s) => s.person);
}

// People already in the tree with exactly this full name (folded), used
// to warn in the add-new popup before creating a likely duplicate.
export function exactNameMatches(persons, firstName, lastName,
                                 { excludeId = null } = {}) {
  const target = foldName(`${firstName || ""} ${lastName || ""}`);
  if (!target) return [];
  return (persons || []).filter((p) => p.id !== excludeId &&
    foldName(fullNameOf(p)) === target);
}

// Excel importer — pure parsing / resolution logic (no DOM, no Supabase).
//
// Turns rows from the legacy aileAgaci.xlsx sheet
//   Nesil, Adi, Soyadi, Baba Adi, Anne Adi, Dogum Tarihi, Dogum Yeri,
//   Olum Tarihi, Esinin Adi, Esinin Soyadi, Esinin Babasi, Telefon,
//   Email, Fotograf
// into an import "plan": person records to create (spreadsheet rows plus
// created parents/spouses who are not rows themselves), parent->child
// links, and partnerships. app.js executes the plan against Supabase.
//
// Kept dependency-free and side-effect-free so it can be unit-tested in
// Node (see tests/importer.test.mjs) and dry-run before any writing.

// ---------------------------------------------------------------------------
// Name normalization (Turkish-aware)
// ---------------------------------------------------------------------------

// Folds İ/I/ı/i together and strips diacritics (ş->s, ğ->g, ü->u, ö->o,
// ç->c, â->a, …) so "İbrahim", "IBRAHIM" and "ıbrahim" all match, as do
// "Selçuk" and "Selcuk". Also drops punctuation and collapses whitespace.
export function normalizeName(value) {
  return String(value ?? "")
    .replace(/[İIı]/g, "i")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // combining diacritical marks
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const cleanText = (v) => String(v ?? "").replace(/\s+/g, " ").trim();

// Small deterministic hash (FNV-1a) for stable legacy ids of created people.
function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// Date parsing
// ---------------------------------------------------------------------------

// Returns { date: "YYYY-MM-DD"|null, year: number|null,
//           kind: "full"|"year"|"unknown"|"malformed"|"empty", raw: string }
// Full dates become ISO. Year-only / "?" / malformed values keep date=null
// and the caller preserves `raw` in the person's notes.
export function parseDateValue(value) {
  if (value === null || value === undefined || value === "") {
    return { date: null, year: null, kind: "empty", raw: "" };
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return { date: null, year: null, kind: "malformed", raw: String(value) };
    }
    // SheetJS (cellDates) builds local-time Dates for the cell's calendar
    // date, so read the local components back.
    const y = value.getFullYear(), m = value.getMonth() + 1, d = value.getDate();
    return { date: isoDate(y, m, d), year: y, kind: "full", raw: isoDate(y, m, d) };
  }
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 1000 && value <= 2100) {
      return { date: null, year: value, kind: "year", raw: String(value) };
    }
    return { date: null, year: null, kind: "malformed", raw: String(value) };
  }
  const raw = cleanText(value);
  if (!raw) return { date: null, year: null, kind: "empty", raw: "" };
  if (raw === "?") return { date: null, year: null, kind: "unknown", raw };

  let m = raw.match(/^(\d{4})$/);
  if (m) return { date: null, year: Number(m[1]), kind: "year", raw };

  m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/); // ISO, e.g. from tests/tools
  if (m) return fullDate(Number(m[1]), Number(m[2]), Number(m[3]), raw);

  // dd/mm/yyyy with /, ., - or spaces as separators ("12 / 3 / 1950").
  m = raw.match(/^(\d{1,2})[\s./-]+(\d{1,2})[\s./-]+(\d{4})$/);
  if (m) return fullDate(Number(m[3]), Number(m[2]), Number(m[1]), raw);

  return { date: null, year: null, kind: "malformed", raw };
}

function isoDate(y, m, d) {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function fullDate(y, m, d, raw) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  const valid = dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d;
  if (!valid) return { date: null, year: null, kind: "malformed", raw };
  return { date: isoDate(y, m, d), year: y, kind: "full", raw };
}

function dateNote(label, parsed) {
  if (parsed.kind === "year") return `${label}: ${parsed.raw} (year only)`;
  if (parsed.kind === "unknown") return `${label}: ? (unknown)`;
  if (parsed.kind === "malformed") return `${label}: ${parsed.raw} (as written in Excel)`;
  return null;
}

// ---------------------------------------------------------------------------
// Header mapping
// ---------------------------------------------------------------------------

const HEADER_FIELDS = {
  "nesil": "generation",
  "adi": "firstName",
  "soyadi": "lastName",
  "baba adi": "fatherName",
  "anne adi": "motherName",
  "dogum tarihi": "birthRaw",
  "dogum yeri": "birthPlace",
  "olum tarihi": "deathRaw",
  "esinin adi": "spouseFirstName",
  "esinin soyadi": "spouseLastName",
  "esinin babasi": "spouseFatherName",
  "telefon": "phone",
  "email": "email",
  "e mail": "email",
  "fotograf": "photoFilename",
};

// True if a header row looks like the legacy sheet (has at least Adi).
export function looksLikeLegacySheet(headers) {
  const normalized = (headers || []).map(normalizeName);
  return normalized.includes("adi") && normalized.includes("nesil");
}

// rows: array of objects keyed by the original header text, optionally with
// _sheetRow (1-based spreadsheet row number) for stable legacy ids.
function mapRow(row, index) {
  const out = { _sheetRow: row._sheetRow ?? index + 2 };
  for (const [header, value] of Object.entries(row)) {
    const field = HEADER_FIELDS[normalizeName(header)];
    if (field) out[field] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cycle guard
// ---------------------------------------------------------------------------

// parentOf: Map childKey -> Set of parentKeys. Adding parent->child would
// create a cycle if child is already an ancestor of parent.
export function wouldCreateCycle(parentOf, parentKey, childKey) {
  if (parentKey === childKey) return true;
  const stack = [parentKey];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (cur === childKey) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const p of parentOf.get(cur) || []) stack.push(p);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Plan builder
// ---------------------------------------------------------------------------

export function buildImportPlan(rawRows, options = {}) {
  const nowYear = options.nowYear ?? new Date().getFullYear();
  const rows = (rawRows || []).map(mapRow);

  const stats = {
    rows: rows.length,
    skippedRows: 0,
    rowPersons: 0,
    createdFathers: 0, createdMothers: 0, createdSpouses: 0,
    totalPersons: 0,
    fatherMatched: 0, fatherCreatedLinks: 0, fatherAmbiguous: 0, fatherSkipped: 0,
    motherMatched: 0, motherCreatedLinks: 0, motherAmbiguous: 0, motherSkipped: 0,
    spouseMatched: 0, spouseCreatedLinks: 0, spouseAmbiguous: 0, spouseSkipped: 0,
    parentLinks: 0, partnerships: 0,
    spousePartnerships: 0, parentPairPartnerships: 0,
    skippedSelfLinks: 0, skippedCycleLinks: 0,
    genderConflicts: 0,
    photosReferenced: 0,
    birthYearOnly: 0, birthUnknown: 0, birthMalformed: 0,
    deathYearOnly: 0, deathUnknown: 0, deathMalformed: 0,
    assumedDeceased: 0,
  };
  const warnings = [];

  const persons = [];           // plan person records, in creation order
  const byKey = new Map();      // key -> person
  const createdByDedupe = new Map(); // dedupe key -> person

  function addPerson(person) {
    persons.push(person);
    byKey.set(person.key, person);
    return person;
  }

  // -- Phase 1: one person per spreadsheet row ------------------------------
  const rowPersons = [];
  for (const row of rows) {
    const firstName = cleanText(row.firstName);
    if (!firstName) {
      stats.skippedRows++;
      warnings.push(`Row ${row._sheetRow}: no first name (Adi), skipped.`);
      continue;
    }
    const birth = parseDateValue(row.birthRaw);
    const death = parseDateValue(row.deathRaw);
    if (birth.kind === "year") stats.birthYearOnly++;
    if (birth.kind === "unknown") stats.birthUnknown++;
    if (birth.kind === "malformed") stats.birthMalformed++;
    if (death.kind === "year") stats.deathYearOnly++;
    if (death.kind === "unknown") stats.deathUnknown++;
    if (death.kind === "malformed") stats.deathMalformed++;

    const notes = [`Imported from Excel row ${row._sheetRow}.`];
    const bn = dateNote("Birth", birth);
    if (bn) notes.push(bn);
    if (death.kind === "unknown") notes.push("Death: ? (deceased, date unknown)");
    else {
      const dn = dateNote("Death", death);
      if (dn) notes.push(dn);
    }
    if (cleanText(row.fatherName)) notes.push(`Father (Baba Adi): ${cleanText(row.fatherName)}`);
    if (cleanText(row.motherName)) notes.push(`Mother (Anne Adi): ${cleanText(row.motherName)}`);
    const spouseText = cleanText(
      `${cleanText(row.spouseFirstName)} ${cleanText(row.spouseLastName)}`);
    if (spouseText) notes.push(`Spouse (Esi): ${spouseText}`);
    if (cleanText(row.spouseFatherName)) {
      notes.push(`Spouse's father (Esinin Babasi): ${cleanText(row.spouseFatherName)}`);
    }
    if (cleanText(row.photoFilename)) notes.push(`Photo file: ${cleanText(row.photoFilename)}`);

    // Any death information at all means not living. Also assume deceased
    // when born more than 115 years ago even if the sheet is silent.
    let isLiving = death.kind === "empty";
    if (isLiving && birth.year && birth.year < nowYear - 115) {
      isLiving = false;
      stats.assumedDeceased++;
    }
    // Schema check: death_date >= birth_date. Guard against bad source data.
    let deathDate = death.date;
    if (deathDate && birth.date && deathDate < birth.date) {
      notes.push(`Death date ${deathDate} is before birth date in Excel; not imported as a date.`);
      deathDate = null;
      warnings.push(`Row ${row._sheetRow}: death date before birth date, kept in notes only.`);
    }

    const generation = Number.isInteger(Number(row.generation)) &&
      cleanText(row.generation) !== "" ? Number(row.generation) : null;
    const person = addPerson({
      key: `row-${row._sheetRow}`,
      source: "row",
      legacy_id: `excel-row-${row._sheetRow}`,
      first_name: firstName,
      last_name: cleanText(row.lastName),
      gender: null,
      birth_date: birth.date,
      birth_year: birth.year,
      birth_place: cleanText(row.birthPlace),
      death_date: deathDate,
      is_living: isLiving,
      phone: cleanText(row.phone),
      email: cleanText(row.email),
      generation,
      notes: notes.join("\n"),
      photoFilename: cleanText(row.photoFilename) || null,
      _row: row,
    });
    if (person.photoFilename) stats.photosReferenced++;
    rowPersons.push(person);
  }
  stats.rowPersons = rowPersons.length;

  // Indexes over row persons for matching.
  const byFullName = new Map();
  const byFirstName = new Map();
  for (const p of rowPersons) {
    const full = normalizeName(`${p.first_name} ${p.last_name}`);
    const first = normalizeName(p.first_name);
    if (!byFullName.has(full)) byFullName.set(full, []);
    byFullName.get(full).push(p);
    if (!byFirstName.has(first)) byFirstName.set(first, []);
    byFirstName.get(first).push(p);
  }

  const parentLinks = [];
  const parentOf = new Map(); // childKey -> Set(parentKey)
  const partnerships = [];
  const partnershipPairs = new Set();
  const partnersOf = new Map(); // key -> Set(key)

  function addPartnership(aKey, bKey, kind) {
    if (aKey === bKey) { stats.skippedSelfLinks++; return false; }
    const pair = [aKey, bKey].sort().join("|");
    if (partnershipPairs.has(pair)) return false;
    partnershipPairs.add(pair);
    partnerships.push({ aKey, bKey, kind });
    if (!partnersOf.has(aKey)) partnersOf.set(aKey, new Set());
    if (!partnersOf.has(bKey)) partnersOf.set(bKey, new Set());
    partnersOf.get(aKey).add(bKey);
    partnersOf.get(bKey).add(aKey);
    if (kind === "spouse") stats.spousePartnerships++;
    else stats.parentPairPartnerships++;
    return true;
  }

  function addParentLink(parentKey, childKey) {
    if (parentKey === childKey) { stats.skippedSelfLinks++; return false; }
    if (parentOf.get(childKey)?.has(parentKey)) return false;
    if (wouldCreateCycle(parentOf, parentKey, childKey)) {
      stats.skippedCycleLinks++;
      return false;
    }
    if (!parentOf.has(childKey)) parentOf.set(childKey, new Set());
    parentOf.get(childKey).add(parentKey);
    parentLinks.push({ parentKey, childKey });
    return true;
  }

  function setGender(person, gender) {
    if (!person.gender) person.gender = gender;
    else if (person.gender !== gender) {
      stats.genderConflicts++;
      person.gender = "unknown";
    }
  }

  function createPerson({ dedupeKey, source, firstName, lastName, gender,
                          generation, notes, isLiving = true }) {
    const existing = createdByDedupe.get(dedupeKey);
    if (existing) return { person: existing, created: false };
    const person = addPerson({
      key: `created-${source}-${hashString(dedupeKey)}`,
      source,
      legacy_id: `excel-created-${source}-${hashString(dedupeKey)}`,
      first_name: firstName,
      last_name: lastName || "",
      gender: gender || null,
      birth_date: null, birth_year: null, birth_place: "",
      death_date: null,
      is_living: isLiving,
      phone: "", email: "",
      generation: generation ?? null,
      notes,
      photoFilename: null,
      _row: null,
    });
    createdByDedupe.set(dedupeKey, person);
    if (source === "father") stats.createdFathers++;
    if (source === "mother") stats.createdMothers++;
    if (source === "spouse") stats.createdSpouses++;
    return { person, created: true };
  }

  // Score row candidates for a parent/spouse name. Returns
  // { best, ambiguous } — best is null when nothing plausibly matches.
  function pickCandidate(candidates, scoreFn) {
    let best = null, bestScore = -Infinity, tied = false;
    for (const c of candidates) {
      const s = scoreFn(c);
      if (s === null) continue; // implausible, excluded
      if (s > bestScore) { best = c; bestScore = s; tied = false; }
      else if (s === bestScore && c !== best) tied = true;
    }
    return { best, ambiguous: tied && best !== null };
  }

  function parentCandidates(nameText) {
    const norm = normalizeName(nameText);
    const words = norm.split(" ").filter(Boolean);
    if (words.length >= 2) return byFullName.get(norm) || [];
    return byFirstName.get(norm) || [];
  }

  function parentScore(child, nameText, { surnameBonus }) {
    const norm = normalizeName(nameText);
    const isFull = norm.includes(" ");
    return (cand) => {
      if (cand.key === child.key) return null;
      // Parent should be exactly one generation up when generations known.
      if (child.generation != null && cand.generation != null &&
          cand.generation !== child.generation - 1) return null;
      let score = isFull ? 40 : 10;
      if (surnameBonus && child.last_name &&
          normalizeName(cand.last_name) === normalizeName(child.last_name)) {
        score += 20;
      }
      if (child.birth_year && cand.birth_year) {
        const gap = child.birth_year - cand.birth_year;
        if (gap < 12 || gap > 85) return null; // implausible parent age
        score += gap >= 18 && gap <= 60 ? 15 : 5;
      }
      return score;
    };
  }

  // -- Phase 2: spouses (before parents, so a father's spouse can be
  //    recognised as the mother named in the children's rows) --------------
  for (const person of rowPersons) {
    const row = person._row;
    const spouseFirst = cleanText(row.spouseFirstName);
    if (!spouseFirst) continue;
    const spouseLast = cleanText(row.spouseLastName);
    const spouseFather = cleanText(row.spouseFatherName);
    const fullNorm = normalizeName(`${spouseFirst} ${spouseLast}`);

    let candidates = spouseLast
      ? (byFullName.get(fullNorm) || [])
      : (byFirstName.get(normalizeName(spouseFirst)) || []);
    const { best, ambiguous } = pickCandidate(candidates, (cand) => {
      if (cand.key === person.key) return null;
      let score = spouseLast ? 40 : 10;
      if (person.generation != null && cand.generation != null) {
        if (cand.generation === person.generation) score += 20;
        else if (Math.abs(cand.generation - person.generation) > 1) return null;
      }
      if (person.birth_year && cand.birth_year) {
        const diff = Math.abs(person.birth_year - cand.birth_year);
        if (diff > 50) return null;
        score += diff <= 25 ? 10 : 0;
      }
      if (partnersOf.get(cand.key)?.size &&
          !partnersOf.get(cand.key).has(person.key)) score -= 25;
      return score;
    });

    if (best && !ambiguous) {
      if (addPartnership(person.key, best.key, "spouse")) stats.spouseMatched++;
      else if (partnersOf.get(person.key)?.has(best.key)) stats.spouseMatched++;
      continue;
    }
    if (ambiguous) stats.spouseAmbiguous++;
    // A spouse name is not an identity — common names repeat across
    // unrelated families (dry-run on the real sheet merged 12-13 distinct
    // spouses into one person, even with the spouse's father named, since
    // that is usually just a common first name). So a created spouse is
    // always tied to this partner; children still find her via the
    // father's-spouse alias in the mother phase.
    const dedupeKey = `spouse|${fullNorm}|partner:${person.key}`;
    const notes = ["Created during Excel import (spouse named in the sheet, no matching row)."];
    if (spouseFather) notes.push(`Father (Esinin Babasi): ${spouseFather}`);
    if (ambiguous) notes.push("Name matched multiple rows; created as a separate person instead of guessing.");
    const { person: spouse } = createPerson({
      dedupeKey, source: "spouse",
      firstName: spouseFirst, lastName: spouseLast,
      gender: null, // not stated in the sheet; do not guess
      generation: person.generation,
      notes: notes.join("\n"),
      isLiving: !(person.birth_year && person.birth_year < nowYear - 115),
    });
    if (addPartnership(person.key, spouse.key, "spouse")) stats.spouseCreatedLinks++;
    else stats.spouseSkipped++;
  }

  // -- Phase 3: fathers ------------------------------------------------------
  const fatherOf = new Map(); // childKey -> parent person
  for (const child of rowPersons) {
    const fatherText = cleanText(child._row.fatherName);
    if (!fatherText) continue;
    const { best, ambiguous } = pickCandidate(
      parentCandidates(fatherText),
      parentScore(child, fatherText, { surnameBonus: true }));

    let father;
    if (best && !ambiguous) {
      father = best;
      stats.fatherMatched++;
    } else {
      if (ambiguous) stats.fatherAmbiguous++;
      const norm = normalizeName(fatherText);
      const words = fatherText.split(/\s+/);
      const isFull = words.length >= 2;
      // Siblings share a created father: full name, or first name +
      // child's surname, within the parent generation.
      const dedupeKey = isFull
        ? `father|${norm}|${child.generation ?? ""}`
        : `father|${norm}|${normalizeName(child.last_name)}|${child.generation ?? ""}`;
      const notes = ["Created during Excel import (father named in the sheet, no matching row)."];
      if (ambiguous) notes.push("Name matched multiple rows; created as a separate person instead of guessing.");
      father = createPerson({
        dedupeKey, source: "father",
        firstName: isFull ? words.slice(0, -1).join(" ") : fatherText,
        lastName: isFull ? words[words.length - 1] : child.last_name,
        gender: "male",
        generation: child.generation != null ? child.generation - 1 : null,
        notes: notes.join("\n"),
        isLiving: !(child.birth_year && child.birth_year - 15 < nowYear - 115),
      }).person;
      stats.fatherCreatedLinks++;
    }
    setGender(father, "male");
    if (addParentLink(father.key, child.key)) fatherOf.set(child.key, father);
    else stats.fatherSkipped++;
  }

  // -- Phase 4: mothers ------------------------------------------------------
  for (const child of rowPersons) {
    const motherText = cleanText(child._row.motherName);
    if (!motherText) continue;
    const father = fatherOf.get(child.key) || null;
    const motherFirstNorm = normalizeName(motherText).split(" ")[0];

    // Strongest signal: the father's spouse with this first name is the
    // mother (she was created/matched in the spouse phase).
    let mother = null;
    if (father) {
      for (const partnerKey of partnersOf.get(father.key) || []) {
        const partner = byKey.get(partnerKey);
        if (partner && normalizeName(partner.first_name).split(" ")[0] === motherFirstNorm) {
          mother = partner;
          break;
        }
      }
    }
    if (mother) {
      stats.motherMatched++;
    } else {
      const { best, ambiguous } = pickCandidate(
        parentCandidates(motherText),
        parentScore(child, motherText, { surnameBonus: false }));
      if (best && !ambiguous) {
        mother = best;
        stats.motherMatched++;
      } else {
        if (ambiguous) stats.motherAmbiguous++;
        // Siblings share a created mother: same mother name + same father.
        // (Deduping on the mother's first name alone would merge every
        // unrelated mother who happens to share a common first name.)
        const fatherId = father ? father.key
          : `name:${normalizeName(child._row.fatherName)}|${normalizeName(child.last_name)}`;
        const notes = ["Created during Excel import (mother named in the sheet, no matching row)."];
        if (ambiguous) notes.push("Name matched multiple rows; created as a separate person instead of guessing.");
        mother = createPerson({
          dedupeKey: `mother|${normalizeName(motherText)}|${fatherId}`,
          source: "mother",
          firstName: motherText, lastName: "",
          gender: "female",
          generation: child.generation != null ? child.generation - 1 : null,
          notes: notes.join("\n"),
          isLiving: !(child.birth_year && child.birth_year - 15 < nowYear - 115),
        }).person;
        stats.motherCreatedLinks++;
      }
    }
    setGender(mother, "female");
    if (!addParentLink(mother.key, child.key)) stats.motherSkipped++;

    // The two parents of a child are partners in the tree (deduplicated).
    if (father && mother.key !== father.key) {
      addPartnership(father.key, mother.key, "parent-pair");
    }
  }

  stats.parentLinks = parentLinks.length;
  stats.partnerships = partnerships.length;
  stats.totalPersons = persons.length;

  // Suggested root: earliest generation row person, else first row person.
  const root = [...rowPersons].sort((a, b) =>
    (a.generation ?? 99) - (b.generation ?? 99))[0] || null;

  // Strip internal fields before handing the plan to the executor.
  for (const p of persons) delete p._row;

  return { persons, parentLinks, partnerships, stats, warnings,
           rootKey: root?.key || null };
}

// Match user-selected photo files to the Fotograf filenames in the plan.
// files: [{ name }] (browser File objects work). Case-insensitive basename.
export function matchPhotoFiles(plan, files) {
  const wanted = new Map(); // lowercased filename -> person
  for (const p of plan.persons) {
    if (p.photoFilename) wanted.set(p.photoFilename.toLowerCase(), p);
  }
  const matched = [], unmatchedFiles = [];
  const seen = new Set();
  for (const file of files || []) {
    const base = String(file.name || "").split(/[\\/]/).pop().toLowerCase();
    const person = wanted.get(base);
    if (person && !seen.has(base)) {
      matched.push({ file, person });
      seen.add(base);
    } else {
      unmatchedFiles.push(file);
    }
  }
  const missingFilenames = [...wanted.keys()].filter((f) => !seen.has(f));
  return { matched, unmatchedFiles, missingFilenames };
}

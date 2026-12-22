# Soy Ağacı — Family Tree online

A multi-user family tree: anyone can create a login, build their own tree (one tree per user),
and connect it to another user's tree through a persona in each tree.

## How the connection flow works

1. **User A** searches for User B by username (B must have
   "findable by relatives" turned on — email is never searchable),
   picks a persona in **their own** tree, and sends a request.
2. **User B** gets the request, picks a persona in **their** tree, and
   defines how the two personas are related (same person, parent of,
   spouse of, cousin of, …), then accepts.
3. Accepting creates a `tree_connections` row linking the two personas.
   Data is **not** merged or copied, and neither user automatically gains
   access to the other's tree — view access is a separate checkbox at
   accept time.

## Security model

- Logins/passwords are handled only by **Supabase Auth** (`auth.users`).
  No password column exists in our tables. Users log in with
  **email or username + password**: email goes straight to Supabase Auth;
  username goes through the `login` Edge Function
  (`supabase/functions/login/`), which resolves username → email
  server-side with the service role and returns only session tokens —
  the email is never exposed to the browser, and unknown username /
  wrong password return the same generic error. Sessions persist and
  refresh automatically; email is confirmed on signup, and a forgotten
  password is reset via an emailed one-time link (enter your email,
  not username, for "Forgot password?").
- Every table has **Row Level Security**: users see/edit only trees they
  own or are members of. Only a tree owner can offer it in a connection
  request; only the recipient can accept and choose their side
  (enforced by RLS + a trigger + the `accept_connection_request` RPC).
- The browser uses the **publishable/anon key** — safe to commit.
  The `service_role` key must never appear in browser code or this repo.
- Person photos go in a **private** storage bucket; access follows tree
  access, and the UI should use signed URLs.
- Trees are `private` by default. Phone/email on a person are visible to
  anyone who can view that tree, so keep trees private/shared, not public,
  unless you mean it.

## Setup (one time)

1. Create a project at [supabase.com](https://supabase.com).
2. **SQL Editor** → paste and run [`supabase/schema.sql`](supabase/schema.sql).
3. **Authentication → Providers**: enable Email; keep "Confirm email" on
   for production.
4. **Authentication → URL Configuration**: set your site URL and redirect
   URLs (e.g. `https://serdarselcuk.github.io/soyAgaci/` and
   `http://localhost:8000/` for local testing).
5. **Project Settings → API**: copy the Project URL and publishable/anon
   key into [`config.js`](config.js).
6. Serve this folder with any static host (GitHub Pages works):
   push these files to the repo and enable Pages, or test locally with
   `python3 -m http.server 8000`.

Until step 5 is done, the app runs in **demo mode**: data stays in the
browser's localStorage, with a seeded demo cousin and an incoming demo
connection request so the accept flow can be tried end to end.

## Data model

| Table | Purpose |
|---|---|
| `profiles` | Public user data (username, display name, discoverable flag), 1:1 with `auth.users` |
| `family_trees` | **One owned tree per user** (unique index on `owner_id`); `private`/`shared`/`public`. Trees shared with you don't count |
| `tree_members` | Who can view/edit a tree (`owner`/`editor`/`viewer`) |
| `persons` | Personas in a tree (name, birth/death, place, phone, email, photo, legacy `Nesil`/Excel id) |
| `parent_child` | Parent → child links within a tree (cycle-checked) |
| `partnerships` | Spouse/partner links within a tree |
| `connection_requests` | A → B requests; recipient fills in their tree/persona + relationship |
| `tree_connections` | Confirmed persona-to-persona links between two trees |
| `change_requests` | Proposed edits to shared personas, awaiting the other user's approval |
| `invitations` | Email invitations from a node (token hash only, 30-day expiry) |

The old Excel columns map onto `persons` (`Adi/Soyadi`, `Dogum Tarihi/Yeri`,
`Olum Tarihi`, `Telefon`, `Email`, `Fotograf`, `Nesil`); `Esi` (spouse) and
`Baba/Anne Adi` (parents) become `partnerships` / `parent_child` rows
instead of text fields.

## Importing the legacy Excel file

1. Download `aileAgaci.xlsx` and the `resimler/` photos from the private
   archive repo (`soyAgaci-private-archive`) to your computer. Keep them
   off the public repo — the sheet contains birth dates, emails and photos.
2. Log in on the site and open the **Import** tab.
3. Choose a name for your tree (default “Imported family tree”), select
   `aileAgaci.xlsx`, and optionally select the photo files from `resimler/`.
4. Check the preview: rows, people to create, parents/spouses matched to a
   row vs created, ambiguous namesakes, and date warnings. Nothing is
   written until you click **Import as my tree**.
5. Each user has **one tree**. If you already have one, the preview warns
   and you must tick “Replace my existing tree…” — the old tree is then
   deleted and the import becomes your tree. It never merges. Parents/spouses named in the sheet who have no row of
   their own are created as people (siblings share them), year-only /
   unknown / unreadable dates are preserved in each person's notes, and
   photos upload to the private `person-photos` bucket matched by the
   `Fotograf` filename.
6. If anything fails midway, the report says exactly how far it got
   (including if your old tree was already deleted for a replace); the
   partial tree can be deleted from that same report and the import
   retried.

Demo mode can preview an import but cannot write it — importing needs a
real, logged-in account.

## The 3D tree view

The **Tree** tab shows your family in 3D space: each person is a glowing
photo disc (or initials when they have no photo) with their name, parents
link down to children, and spouses sit side by side with a gold dashed
link.

**Link yourself first.** If no person in your tree is linked to your
login, the Tree tab asks *"Which person are you?"* — search your name
and click **This is me** (you can change it later from the banner or
anyone's Details panel; importing prompts you to pick yourself). The
space view then **starts from you** (★, larger, white/gold ring):
you, your spouse, parents, siblings and children — not the whole tree
in a queue. Until you link yourself it starts from the tree root the
same way. Disconnected branches only appear with **Expand all**.

- **Drag** to orbit, **scroll / pinch** to zoom, right-drag to pan.
- **Click a person** → they are selected (pulsing cyan ring) and
  **Details** opens (big photo, dates, places, parents/spouse/children
  — click a relative there to fly to them). **Click them again** →
  show/hide their **children**. **Right-click** (or **long-press** on
  touch) → show/hide their **parents** (also shows siblings, which is
  how you walk up to ancestors). Click empty space or press **Esc**
  to deselect; with someone selected, **↓** toggles children and
  **↑** toggles parents. The Details panel also has explicit
  **Show/Hide children** and **Show/Hide parents** buttons, so no
  gesture is the only way. Gold **+N** = hidden children, **↑N** =
  hidden parents.
- **★ Center on me** returns to your neighbourhood and selects you
  (Details stays open if it was open, closed if it was closed);
  **My family**
  collapses back to it; **Expand all** shows everyone (camera stays
  centred on you rather than zooming out to fit the whole tree);
  **Find a person** search reveals the path to them and flies there.
- The hint line reports `X people · Y with photos`. Photos come from
  the private `person-photos` bucket via short-lived signed URLs,
  refreshed each time the tree loads. `Y = 0` means no photos were
  imported — re-import (replace) selecting the `resimler/` files.
  If photos are recorded but cannot load, the tab says so instead of
  silently showing initials.
- If WebGL or the Three.js CDN is unavailable, the tab falls back to
  the plain list view with a notice.

Existing databases: run
[`supabase/link-me.sql`](supabase/link-me.sql) once in the SQL Editor
(unique one-linked-person-per-tree index + atomic `set_my_persona`
RPC). The UI works before that via plain updates allowed by RLS, but
the migration makes the rule enforceable.

## Files

- `index.html`, `styles.css`, `app.js` — the UI (auth, trees, people,
  connection requests, Excel import; demo mode when unconfigured)
- `importer.js` — pure Excel parsing/name-resolution logic for the import
  (no DOM/Supabase), unit-tested in `tests/importer.test.mjs`
  (`node --test tests/importer.test.mjs`)
- `config.js` — Supabase URL + publishable key
- `identifier.js` — email-vs-username login classification (unit-tested)
- `interaction.js` — pure node-gesture state logic (select / children /
  parents / deselect), unit-tested
- `tree3d.js` — 3D space tree: pure layout/expand-collapse logic
  (unit-tested in `tests/tree3d.test.mjs`) + lazy Three.js renderer
- `supabase/one-tree-per-user.sql` — migration for existing databases
- `supabase/link-me.sql` — "this is me" persona-linking migration
- `editing.js` — pure edit validation / conflict detection / summaries
  (unit-tested in `tests/editing.test.mjs`)
- `i18n.js` — Turkish/English dictionaries + `t()` translation,
  locale date/number formatting (unit-tested in `tests/i18n.test.mjs`,
  including en/tr key parity)
- `supabase/language-preference.sql` — per-user language preference
  migration
- `supabase/change-requests.sql` — change-approval migration
- `supabase/functions/login/index.ts` — username-login Edge Function
- `invitations.js` — pure invitation helpers (email validation, accept
  links, preview state), unit-tested in `tests/invitations.test.mjs`
- `supabase/invitations.sql` — email-invitation migration
- `supabase/functions/invite/index.ts` — invitation email Edge Function
- `supabase/schema.sql` — the full database: tables, RLS policies,
  triggers, RPCs (`create_family_tree`, `accept_connection_request`,
  `revoke_tree_connection`), private photo bucket

## One tree per user + username login: deploy steps

For an existing database (fresh installs get both from `schema.sql` /
the function folder):

1. **One tree per user** — Supabase **SQL Editor** → run
   [`supabase/one-tree-per-user.sql`](supabase/one-tree-per-user.sql).
   If it errors because a user owns several trees, delete the extras
   first, then run it again.
2. **Username login** — deploy the Edge Function:
   - Dashboard: **Edge Functions → Deploy a new function**, name it
     exactly `login`, paste
     [`supabase/functions/login/index.ts`](supabase/functions/login/index.ts),
     deploy, then open the function's settings and turn **OFF**
     "Verify JWT" / "Enforce JWT verification" (callers are logged out).
   - Or CLI: `supabase functions deploy login --no-verify-jwt`
   - No secrets to set: `SUPABASE_URL`, `SUPABASE_ANON_KEY` and
     `SUPABASE_SERVICE_ROLE_KEY` are provided by the runtime. Never copy
     the service-role key into this repo or the browser.
   - Until the function is deployed, email login keeps working and
     username login shows "not enabled yet — use your email".

## Editing people + change approvals

Open anyone's **Details** panel (click them in the 3D tree or the People
list) to edit their info, add/replace/remove their photo, add or unlink
parents, children and spouses (existing person or create-and-link), or
delete the person (you cannot delete the persona linked to your own
login until you link yourself to someone else).

- **Purely local persona** → the change applies immediately.
- **Shared persona** — linked to another user's account, or connected to
  another user's tree — → the change does **not** apply. It becomes a
  **change request** to that user (linked account wins if both apply),
  who approves or rejects it in the **Connections** tab. The same rule
  covers relationship changes where either side is shared, and deleting
  a person whose relatives are shared. Database guard triggers enforce
  this even for direct API writes; only the approver, or the approval
  RPC itself, can write a shared persona.
- Approving applies the change **in the requester's tree only** (v1).
  The approver's own copy of the person is not auto-synced — that is
  future work. A proposed photo can be previewed by the approver while
  the request is pending (a storage policy grants read access to exactly
  that one object).
- Demo mode: edits apply locally in the browser; approvals need the
  live app.

**Deploy step for existing databases:** run
[`supabase/change-requests.sql`](supabase/change-requests.sql) once in the
Supabase SQL Editor (fresh installs get it from `schema.sql`). Until it
runs, local edits still work, but editing a shared persona asks you to
run the migration instead of applying silently.

## Turkish / English language preference

The whole UI is available in **Turkish and English**. The **TR | EN**
toggle in the header is always visible (logged in or out) and switching
re-renders everything immediately — including the 3D tree's "You" label
and an open Details panel — with no page reload. Dates and numbers are
formatted for the locale (`tr-TR` / `en-US`).

Which language you get, in order:

1. **Your profile preference** (`profiles.preferred_language`), applied
   automatically when you log in — so it follows you across devices.
2. **localStorage** on this browser (the toggle always saves here).
3. **Browser language** (`navigator.language`): Turkish if it starts
   with `tr`, English otherwise.

**Deploy step for existing databases:** run
[`supabase/language-preference.sql`](supabase/language-preference.sql)
once in the Supabase SQL Editor (fresh installs get the column from
`schema.sql`). Until it runs, the toggle still works and is remembered
on that browser; it just isn't saved to the profile yet. The existing
owner-only `profiles_update` RLS policy already covers saving it.

Limitations (v1):

- **Change-request summaries** are generated on the server and stay in
  English; everything around them (buttons, status, headings)
  translates.
- **Supabase Auth emails** (confirm signup, password reset) use the
  dashboard templates under Authentication → Email Templates, so their
  language is whatever is configured there, not the in-app toggle.
- **Your data is not translated**: person names, notes (including the
  provenance notes the Excel importer writes), tree names and request
  messages stay exactly as entered. Demo-mode seed data is created in
  whichever language is active when the demo account is created.

## Email invitations from a node

Click a person in your tree → **Details** → **Invite by email** (tree
owner only, and only while that persona isn't linked to a user yet;
the email field is prefilled from the person's record). They receive
an accept link valid for **30 days**. The landing page shows who
invited them and as whom, before login; they log in or sign up **with
the invited email** and accept. Accepting, atomically:

1. links their account to that persona (`persons.linked_user_id`),
2. shares your tree with them as a **viewer** (`tree_members`), and
3. if they already own a tree with a "this is me" persona, records a
   `same_person` **tree connection** between the two personas/trees.
   Without their own tree/me yet, 1+2 still complete the connection;
   the tree-to-tree link can be made later.

They land in your shared tree, centred on their persona. The landing
banner is session-aware (the preview RPC reports `is_inviter` /
`email_matches` booleans, never the invited email): the inviter
opening their own link is told to share it instead (with a copy-link
button, since the token is still in that browser), a different
signed-in account gets "log out and continue" (the pending token
survives logout; only Dismiss clears it), signed-out visitors land on
the signup tab, and mid set-password (Supabase invite email) the
banner explains before offering Accept. Sent
invitations (person, email, status, expiry) are listed in the
**Connections** tab, where pending ones can be revoked. The accept
link is shown **only when the invitation is created** — the database
stores just its SHA-256 hash — so revoke and re-invite to get a new
link. Re-inviting the same person+email supersedes the old link, and
each user may have at most 20 pending invitations. Demo mode explains
that invitations need the live app.

### How the email is sent

The `invite` Edge Function
([`supabase/functions/invite/index.ts`](supabase/functions/invite/index.ts))
verifies the caller, creates the invitation as them, then:

- if the **`RESEND_API_KEY`** secret is set, sends a Turkish/English
  email via [Resend](https://resend.com) (set **`INVITE_FROM`** to a
  verified-domain sender; works for people who already have accounts);
- otherwise uses Supabase Auth `inviteUserByEmail`, which creates the
  account and emails a set-password link landing on the accept URL.
  If that email **already has an account**, no email is sent and the
  UI shows a copyable accept link + "open in my email app" instead.
- If the function isn't deployed at all, the UI falls back to the
  `create_invitation` RPC directly and shows the same copy-link.

Optional **`SITE_URL`** secret overrides the accept-link base
(default `https://serdarselcuk.github.io/soyAgaci/`; localhost origins
are honoured for testing, other origins are ignored so invitations
can't become phishing links).

### Deploy steps for existing databases

1. Run [`supabase/change-requests.sql`](supabase/change-requests.sql)
   first if you haven't (invitations extend its guard/profile
   functions), then
   [`supabase/invitations.sql`](supabase/invitations.sql) once in the
   SQL Editor (fresh installs get both from `schema.sql`).
2. Deploy the Edge Function: Dashboard → **Edge Functions → Deploy a
   new function**, name it exactly `invite`, paste
   `supabase/functions/invite/index.ts`, deploy, and leave **Verify
   JWT ON** (unlike `login`, callers are signed in). Or CLI:
   `supabase functions deploy invite`.
3. Optional: set `RESEND_API_KEY` (+ `INVITE_FROM`) under
   **Edge Functions → Secrets** for branded TR/EN invitation email
   that also reaches existing users.
4. **Authentication → URL Configuration** must include the site:
   Site URL `https://serdarselcuk.github.io/soyAgaci/` and redirect
   URL `https://serdarselcuk.github.io/soyAgaci/**` — Supabase invite
   and confirmation emails land there.

Limitations (v1): the invited email must match the account email
exactly (no forwarding to a different address); if signup requires
email confirmation and the confirmation link opens in a different
browser/tab, the accept link must be opened again after login (it
stays valid); the Supabase-sent invite email uses the dashboard
template language, while the Resend email follows the inviter's
in-app language.

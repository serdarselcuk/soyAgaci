# Soy Ağacı — Family Tree online

A multi-user family tree: anyone can create a login, build their own tree,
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
  No password column exists in our tables. Users log back in with
  email + password (sessions persist and refresh automatically), confirm
  their email on signup, and can reset a forgotten password via an
  emailed one-time link ("Forgot password?" on the login screen).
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
| `family_trees` | One tree per owner (a user can have several); `private`/`shared`/`public` |
| `tree_members` | Who can view/edit a tree (`owner`/`editor`/`viewer`) |
| `persons` | Personas in a tree (name, birth/death, place, phone, email, photo, legacy `Nesil`/Excel id) |
| `parent_child` | Parent → child links within a tree (cycle-checked) |
| `partnerships` | Spouse/partner links within a tree |
| `connection_requests` | A → B requests; recipient fills in their tree/persona + relationship |
| `tree_connections` | Confirmed persona-to-persona links between two trees |

The old Excel columns map onto `persons` (`Adi/Soyadi`, `Dogum Tarihi/Yeri`,
`Olum Tarihi`, `Telefon`, `Email`, `Fotograf`, `Nesil`); `Esi` (spouse) and
`Baba/Anne Adi` (parents) become `partnerships` / `parent_child` rows
instead of text fields. An importer for `aileAgaci.xlsx` is the natural
next step once the live database exists.

## Files

- `index.html`, `styles.css`, `app.js` — the UI (auth, trees, people,
  connection requests; demo mode when unconfigured)
- `config.js` — Supabase URL + publishable key
- `supabase/schema.sql` — the full database: tables, RLS policies,
  triggers, RPCs (`create_family_tree`, `accept_connection_request`,
  `revoke_tree_connection`), private photo bucket

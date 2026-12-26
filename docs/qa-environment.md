# Soy Ağacı QA environment — proposal (2026-12-26)

Problem: invite/accept/merge testing on production pollutes the real tree
(test accounts, connections, adopted trees) and needs SQL cleanups.

## Recommended: separate QA Supabase project + seeded test family
1. Create a second free Supabase project `soyAgaci-qa`.
2. Run all `supabase/*.sql` in order (schema, invitations, change-requests,
   closest-approver, cross-tree-sync, invite-prefill) + deploy Edge
   Functions (login, invite) there.
3. App config switch: `?env=qa` (persisted in localStorage) selects QA
   URL/anon key and shows a red "QA" banner. Default stays production.
   Same GitHub Pages site, no second deploy.
4. Seed script `supabase/qa-seed.sql`: test users (qa_serdar, qa_mother,
   qa_uncle...) with plus-alias emails, a small 3-generation tree, so
   invite/accept/closest-approver/sync can be tested end to end and
   reset by re-running the seed (truncate + reseed).
5. Auth emails in QA: use plus-aliases of one inbox
   (dev.s.seljuk+qa1@gmail.com ...) — real delivery, no real relatives.

## Alternatives considered
- Demo mode (exists): localStorage only, no real auth/email/invite —
  cannot test the flows that broke.
- Test users in production: what we did; pollutes real data, needs cleanup SQL.
- Local Supabase (Docker): full isolation but no real email delivery and
  only runs on Serdar's machine; Muse cannot reach it.

## Reset procedure (QA only)
Re-run qa-seed.sql; optionally delete auth users via dashboard.
Production data is never touched.

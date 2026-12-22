-- Per-user UI language preference (Turkish / English).
-- Run this once in: Supabase Dashboard -> SQL Editor -> New query -> Run
--
-- The app works before this runs (choice is kept in localStorage);
-- after it runs, the choice also follows the user across devices.
-- Existing profiles_update RLS (id = auth.uid()) already lets each
-- user update only their own row, so no policy change is needed.

alter table public.profiles
  add column if not exists preferred_language text
    check (preferred_language in ('tr', 'en'));

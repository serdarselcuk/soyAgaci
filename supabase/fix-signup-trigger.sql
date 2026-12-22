-- Fix: signup failed with "Database error saving new user".
-- Cause: private.handle_new_user() runs with search_path = '' but cast to
-- the unqualified type `citext`, which Postgres then cannot resolve, so the
-- profile-creation trigger raised and rolled back the auth user insert.
-- Fix: drop the casts (text converts to the citext column implicitly).
-- Run this once in: Supabase Dashboard -> SQL Editor -> New query -> Run

create or replace function private.handle_new_user()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_username text;
  v_suffix   integer := 0;
begin
  v_username := nullif(trim(new.raw_user_meta_data ->> 'username'), '');
  if v_username is null or v_username !~ '^[a-zA-Z0-9_]{3,30}$' then
    v_username := 'user_' || substr(replace(new.id::text, '-', ''), 1, 10);
  end if;

  while exists (select 1 from public.profiles p where p.username = v_username) loop
    v_suffix := v_suffix + 1;
    v_username := left(v_username, 26) || '_' || v_suffix::text;
  end loop;

  insert into public.profiles (id, username, display_name)
  values (
    new.id,
    v_username,
    coalesce(nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''), v_username)
  )
  on conflict (id) do nothing;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();

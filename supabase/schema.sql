-- ============================================================================
-- Family Tree (soyAgaci) — Supabase schema
-- Run this once in: Supabase Dashboard -> SQL Editor -> New query -> Run
--
-- Security model
--   * Logins/passwords live ONLY in Supabase Auth (auth.users). Never store
--     passwords in your own tables, and never put the service_role key in
--     browser code. The browser uses the publishable/anon key + RLS below.
--   * Every table has Row Level Security enabled. A user can only see/edit
--     trees they own or are a member of (unless a tree is made public).
--   * Connecting two trees does NOT merge or copy data, and does NOT by
--     itself grant access to the other tree. It records: "persona A in
--     tree A is related to persona B in tree B, in this way", confirmed by
--     the recipient. Optional view access is a separate, explicit choice.
-- ============================================================================

create extension if not exists pgcrypto;
create extension if not exists citext;

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

-- ----------------------------------------------------------------------------
-- Helpers
-- ----------------------------------------------------------------------------

create or replace function private.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create or replace function private.try_uuid(value text)
returns uuid
language plpgsql
immutable
as $$
begin
  return value::uuid;
exception when others then
  return null;
end;
$$;

-- ----------------------------------------------------------------------------
-- Profiles: public-facing user data, 1 row per Supabase Auth user.
-- Email stays in auth.users; it is deliberately not copied here, so searching
-- for people to connect with uses username / display name only.
-- ----------------------------------------------------------------------------

create table if not exists public.profiles (
  id              uuid primary key references auth.users (id) on delete cascade,
  username        citext not null unique
                    check (username ~ '^[a-zA-Z0-9_]{3,30}$'),
  display_name    text not null default '',
  avatar_url      text,
  -- Only discoverable users show up when someone searches to send a
  -- connection request. Default off: opt in.
  is_discoverable boolean not null default false,
  -- UI language preference ('tr' | 'en'); null = not chosen yet,
  -- the app falls back to localStorage, then the browser language.
  preferred_language text check (preferred_language in ('tr', 'en')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- Family trees and who may access them
-- ----------------------------------------------------------------------------

create table if not exists public.family_trees (
  id             uuid primary key default gen_random_uuid(),
  owner_id       uuid not null references public.profiles (id) on delete cascade,
  name           text not null check (char_length(trim(name)) between 1 and 120),
  description    text not null default '',
  visibility     text not null default 'private'
                   check (visibility in ('private', 'shared', 'public')),
  root_person_id uuid,  -- FK added after public.persons exists
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table if not exists public.tree_members (
  tree_id    uuid not null references public.family_trees (id) on delete cascade,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  role       text not null check (role in ('owner', 'editor', 'viewer')),
  invited_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (tree_id, user_id)
);

-- ----------------------------------------------------------------------------
-- Persons ("personas") inside a tree.
-- Field names map onto the old Excel columns:
--   Adi/Soyadi -> first_name/last_name, Dogum Tarihi/Yeri -> birth_date/place,
--   Olum Tarihi -> death_date, Telefon/Email/Fotograf -> phone/email/photo,
--   Nesil -> generation. Spouse (Esi) and parents (Baba/Anne Adi) become
--   real person rows + relationships below, not text fields.
-- ----------------------------------------------------------------------------

create table if not exists public.persons (
  id             uuid primary key default gen_random_uuid(),
  tree_id        uuid not null references public.family_trees (id) on delete cascade,
  created_by     uuid not null references public.profiles (id),
  -- If this persona IS a registered user, link their account (optional).
  linked_user_id uuid references public.profiles (id) on delete set null,
  first_name     text not null check (char_length(trim(first_name)) > 0),
  last_name      text not null default '',
  maiden_name    text not null default '',
  gender         text check (gender in ('female', 'male', 'other', 'unknown')),
  birth_date     date,
  birth_place    text not null default '',
  death_date     date,
  death_place    text not null default '',
  is_living      boolean not null default true,
  -- Sensitive: only people who can view this tree can read these (RLS).
  phone          text not null default '',
  email          text not null default '',
  photo_path     text,  -- path in the private 'person-photos' storage bucket
  notes          text not null default '',
  generation     integer,  -- legacy "Nesil", kept for Excel import
  legacy_id      text,     -- stable id from an Excel/import source, if any
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  check (death_date is null or birth_date is null or death_date >= birth_date),
  check (not is_living or death_date is null),
  unique (id, tree_id),
  unique (tree_id, legacy_id)
);

alter table public.family_trees
  drop constraint if exists family_trees_root_person_fk;
alter table public.family_trees
  add constraint family_trees_root_person_fk
  foreign key (root_person_id, id)
  references public.persons (id, tree_id)
  on delete set null;

-- Parent -> child links (both persons must be in the same tree).
create table if not exists public.parent_child (
  tree_id           uuid not null,
  parent_id         uuid not null,
  child_id          uuid not null,
  relationship_type text not null default 'biological'
                      check (relationship_type in
                        ('biological', 'adoptive', 'step', 'foster', 'guardian')),
  created_by        uuid not null references public.profiles (id),
  created_at        timestamptz not null default now(),
  primary key (tree_id, parent_id, child_id),
  check (parent_id <> child_id),
  foreign key (parent_id, tree_id) references public.persons (id, tree_id) on delete cascade,
  foreign key (child_id,  tree_id) references public.persons (id, tree_id) on delete cascade
);

-- Spouse / partner links. Store each pair once, smaller uuid first;
-- the UI/RPC must sort the two ids before inserting.
create table if not exists public.partnerships (
  id           uuid primary key default gen_random_uuid(),
  tree_id      uuid not null,
  person_a_id  uuid not null,
  person_b_id  uuid not null,
  status       text not null default 'married'
                 check (status in ('married', 'partner', 'divorced', 'widowed', 'separated')),
  start_date   date,
  end_date     date,
  created_by   uuid not null references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (person_a_id < person_b_id),
  unique (tree_id, person_a_id, person_b_id),
  foreign key (person_a_id, tree_id) references public.persons (id, tree_id) on delete cascade,
  foreign key (person_b_id, tree_id) references public.persons (id, tree_id) on delete cascade
);

-- ----------------------------------------------------------------------------
-- Connection requests between two USERS / two TREES.
--
-- Flow:
--   1. Requester picks: recipient user + MY tree + MY persona in it,
--      optionally proposes a relationship, writes a message.
--   2. Recipient (who alone can see their private tree) picks: THEIR tree +
--      THEIR persona, and defines/confirms the relationship, then accepts.
--      That is the "one of them defines the connection" step.
--   3. Accepting creates a row in tree_connections (via RPC, not directly).
-- ----------------------------------------------------------------------------

create table if not exists public.connection_requests (
  id                    uuid primary key default gen_random_uuid(),
  requester_id          uuid not null references public.profiles (id) on delete cascade,
  recipient_id          uuid not null references public.profiles (id) on delete cascade,
  requester_tree_id     uuid not null references public.family_trees (id) on delete cascade,
  requester_person_id   uuid not null,
  -- Filled in by the recipient when accepting:
  recipient_tree_id     uuid references public.family_trees (id) on delete cascade,
  recipient_person_id   uuid,
  -- How requester_person relates to recipient_person, e.g. 'same_person'
  -- (the two personas are the same human), 'parent_of', 'child_of',
  -- 'spouse_of', 'sibling_of', 'cousin_of', 'other' (+ detail text).
  relationship_type     text
                          check (relationship_type in
                            ('same_person', 'parent_of', 'child_of', 'spouse_of',
                             'sibling_of', 'cousin_of', 'other')),
  relationship_detail   text not null default '',
  message               text not null default '' check (char_length(message) <= 1000),
  -- Name snapshots, filled by triggers (client values are overwritten).
  -- The recipient can see WHO the request is about without being given
  -- access to the requester's private tree, and vice versa.
  requester_person_name text not null default '',
  requester_tree_name   text not null default '',
  recipient_person_name text not null default '',
  recipient_tree_name   text not null default '',
  status                text not null default 'pending'
                          check (status in ('pending', 'accepted', 'declined', 'cancelled')),
  responded_at          timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  check (requester_id <> recipient_id),
  check (status <> 'accepted' or
         (recipient_tree_id is not null and recipient_person_id is not null
          and relationship_type is not null)),
  foreign key (requester_person_id, requester_tree_id)
    references public.persons (id, tree_id) on delete cascade,
  foreign key (recipient_person_id, recipient_tree_id)
    references public.persons (id, tree_id) on delete cascade
);

-- One pending request per pair of users for the same persona.
create unique index if not exists connection_requests_one_pending
  on public.connection_requests (requester_id, recipient_id, requester_person_id)
  where status = 'pending';

-- A confirmed link between two trees, anchored on one persona in each.
create table if not exists public.tree_connections (
  id                  uuid primary key default gen_random_uuid(),
  connection_request_id uuid not null unique
                        references public.connection_requests (id) on delete cascade,
  tree_a_id           uuid not null references public.family_trees (id) on delete cascade,
  person_a_id         uuid not null,
  tree_b_id           uuid not null references public.family_trees (id) on delete cascade,
  person_b_id         uuid not null,
  relationship_type   text not null
                        check (relationship_type in
                          ('same_person', 'parent_of', 'child_of', 'spouse_of',
                           'sibling_of', 'cousin_of', 'other')),
  relationship_detail text not null default '',
  person_a_name       text not null default '',
  tree_a_name         text not null default '',
  person_b_name       text not null default '',
  tree_b_name         text not null default '',
  status              text not null default 'active'
                        check (status in ('active', 'revoked')),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  check (tree_a_id <> tree_b_id),
  foreign key (person_a_id, tree_a_id) references public.persons (id, tree_id) on delete cascade,
  foreign key (person_b_id, tree_b_id) references public.persons (id, tree_id) on delete cascade
);

create unique index if not exists tree_connections_one_active
  on public.tree_connections (tree_a_id, person_a_id, tree_b_id, person_b_id, relationship_type)
  where status = 'active';

-- Indexes for the queries the UI makes.
-- One OWNED tree per user (shared memberships are unaffected).
create unique index if not exists family_trees_one_per_owner_idx
  on public.family_trees (owner_id);
create index if not exists tree_members_user_idx     on public.tree_members (user_id);
create index if not exists persons_tree_idx          on public.persons (tree_id);
create index if not exists persons_linked_user_idx   on public.persons (linked_user_id);
-- "This is me": one linked person per (tree, user).
create unique index if not exists persons_one_linked_user_per_tree_idx
  on public.persons (tree_id, linked_user_id)
  where linked_user_id is not null;
create index if not exists parent_child_child_idx    on public.parent_child (tree_id, child_id);
create index if not exists conn_req_recipient_idx    on public.connection_requests (recipient_id, status);
create index if not exists conn_req_requester_idx    on public.connection_requests (requester_id, status);
create index if not exists tree_conn_a_idx           on public.tree_connections (tree_a_id, status);
create index if not exists tree_conn_b_idx           on public.tree_connections (tree_b_id, status);

-- updated_at triggers
do $$
declare t text;
begin
  foreach t in array array['profiles','family_trees','persons','partnerships',
                           'connection_requests','tree_connections']
  loop
    execute format('drop trigger if exists %I_set_updated_at on public.%I', t, t);
    execute format(
      'create trigger %I_set_updated_at before update on public.%I
         for each row execute function private.set_updated_at()', t, t);
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- Permission helpers (security definer so RLS policies don't recurse).
-- These only ever answer about auth.uid(), the signed-in user.
-- ----------------------------------------------------------------------------

create or replace function private.is_tree_owner(p_tree_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.family_trees t
    where t.id = p_tree_id and t.owner_id = auth.uid()
  );
$$;

create or replace function private.can_view_tree(p_tree_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.family_trees t
    where t.id = p_tree_id
      and (t.owner_id = auth.uid()
           or t.visibility = 'public'
           or exists (select 1 from public.tree_members m
                      where m.tree_id = t.id and m.user_id = auth.uid()))
  );
$$;

create or replace function private.can_edit_tree(p_tree_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.family_trees t
    where t.id = p_tree_id
      and (t.owner_id = auth.uid()
           or exists (select 1 from public.tree_members m
                      where m.tree_id = t.id and m.user_id = auth.uid()
                        and m.role in ('owner', 'editor')))
  );
$$;

-- So the two sides of a request/connection can see each other's name even
-- if neither is discoverable.
create or replace function private.shares_connection(p_other_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.connection_requests r
    where (r.requester_id = auth.uid() and r.recipient_id = p_other_id)
       or (r.recipient_id = auth.uid() and r.requester_id = p_other_id)
  );
$$;

grant execute on function
  private.is_tree_owner(uuid),
  private.can_view_tree(uuid),
  private.can_edit_tree(uuid),
  private.shares_connection(uuid),
  private.try_uuid(text)
to authenticated;

-- ----------------------------------------------------------------------------
-- Auto-create a profile when someone signs up.
-- The UI passes username/display_name in signUp options.data.
-- ----------------------------------------------------------------------------

-- NOTE: no ::citext casts in here — with search_path = '' the unqualified
-- citext type does not resolve and signup fails with a 500. Plain text
-- compares/inserts fine against the citext column.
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

-- Keep tree_members in sync: the owner is always a member with role owner.
create or replace function private.add_tree_owner_member()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.tree_members (tree_id, user_id, role)
  values (new.id, new.owner_id, 'owner')
  on conflict (tree_id, user_id) do update set role = 'owner';
  return new;
end;
$$;

drop trigger if exists family_trees_add_owner on public.family_trees;
create trigger family_trees_add_owner
  after insert on public.family_trees
  for each row execute function private.add_tree_owner_member();

-- Prevent parent/child cycles inside a tree.
create or replace function private.prevent_parent_cycle()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if exists (
    with recursive ancestors as (
      select parent_id from public.parent_child
       where tree_id = new.tree_id and child_id = new.parent_id
      union
      select pc.parent_id from public.parent_child pc
        join ancestors a on pc.child_id = a.parent_id
       where pc.tree_id = new.tree_id
    )
    select 1 from ancestors where parent_id = new.child_id
  ) then
    raise exception 'That would create a cycle in the family tree';
  end if;
  return new;
end;
$$;

drop trigger if exists parent_child_no_cycle on public.parent_child;
create trigger parent_child_no_cycle
  before insert or update on public.parent_child
  for each row execute function private.prevent_parent_cycle();

-- Fill name snapshots on insert (overwrites anything the client sent).
create or replace function private.snapshot_connection_request()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  select trim(p.first_name || ' ' || p.last_name), t.name
    into new.requester_person_name, new.requester_tree_name
    from public.persons p
    join public.family_trees t on t.id = p.tree_id
   where p.id = new.requester_person_id and p.tree_id = new.requester_tree_id;
  new.recipient_person_name := '';
  new.recipient_tree_name := '';
  return new;
end;
$$;

drop trigger if exists connection_requests_snapshot on public.connection_requests;
create trigger connection_requests_snapshot
  before insert on public.connection_requests
  for each row execute function private.snapshot_connection_request();

-- Enforce who may move a connection request, and to what. RLS alone cannot
-- restrict which columns change, so this trigger does.
create or replace function private.guard_connection_request()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if old.status <> 'pending' then
    raise exception 'This connection request has already been answered';
  end if;

  -- The original ask is immutable.
  if new.requester_id       is distinct from old.requester_id
     or new.recipient_id       is distinct from old.recipient_id
     or new.requester_tree_id  is distinct from old.requester_tree_id
     or new.requester_person_id is distinct from old.requester_person_id
     or new.message            is distinct from old.message
     or new.requester_person_name is distinct from old.requester_person_name
     or new.requester_tree_name   is distinct from old.requester_tree_name then
    raise exception 'The original connection request cannot be changed';
  end if;

  if auth.uid() = old.recipient_id then
    if new.status not in ('pending', 'accepted', 'declined') then
      raise exception 'Recipient can only accept or decline';
    end if;
    if new.status = 'accepted' then
      if new.recipient_tree_id is null or new.recipient_person_id is null
         or new.relationship_type is null then
        raise exception 'Choose your tree, your persona, and the relationship to accept';
      end if;
      if not private.is_tree_owner(new.recipient_tree_id) then
        raise exception 'You can only connect a tree you own';
      end if;
      select trim(p.first_name || ' ' || p.last_name), t.name
        into new.recipient_person_name, new.recipient_tree_name
        from public.persons p
        join public.family_trees t on t.id = p.tree_id
       where p.id = new.recipient_person_id and p.tree_id = new.recipient_tree_id;
      new.responded_at := now();
    elsif new.status = 'declined' then
      new.responded_at := now();
    end if;
  elsif auth.uid() = old.requester_id then
    if new.status not in ('pending', 'cancelled') then
      raise exception 'Requester can only cancel a pending request';
    end if;
    if new.recipient_tree_id   is distinct from old.recipient_tree_id
       or new.recipient_person_id is distinct from old.recipient_person_id
       or new.recipient_person_name is distinct from old.recipient_person_name
       or new.recipient_tree_name   is distinct from old.recipient_tree_name then
      raise exception 'Only the recipient can choose their tree and persona';
    end if;
    if new.status = 'cancelled' then
      new.responded_at := now();
    end if;
  else
    raise exception 'Not your connection request';
  end if;

  return new;
end;
$$;

drop trigger if exists connection_requests_guard on public.connection_requests;
create trigger connection_requests_guard
  before update on public.connection_requests
  for each row execute function private.guard_connection_request();

-- ----------------------------------------------------------------------------
-- RPCs the UI calls (supabase.rpc(...))
-- ----------------------------------------------------------------------------

-- Create a tree (and optionally its root persona) atomically.
create or replace function public.create_family_tree(
  p_name text,
  p_description text default '',
  p_root_first_name text default null,
  p_root_last_name text default ''
)
returns public.family_trees
language plpgsql security definer set search_path = ''
as $$
declare
  v_tree   public.family_trees;
  v_person_id uuid;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in';
  end if;

  if exists (select 1 from public.family_trees t
              where t.owner_id = auth.uid()) then
    raise exception 'You already have a family tree — each user has one tree. Importing again replaces it.';
  end if;

  begin
    insert into public.family_trees (owner_id, name, description)
    values (auth.uid(), trim(p_name), coalesce(p_description, ''))
    returning * into v_tree;
  exception when unique_violation then
    raise exception 'You already have a family tree — each user has one tree. Importing again replaces it.';
  end;

  if nullif(trim(coalesce(p_root_first_name, '')), '') is not null then
    insert into public.persons
      (tree_id, created_by, linked_user_id, first_name, last_name)
    values
      (v_tree.id, auth.uid(), auth.uid(), trim(p_root_first_name),
       coalesce(trim(p_root_last_name), ''))
    returning id into v_person_id;

    update public.family_trees
       set root_person_id = v_person_id
     where id = v_tree.id
    returning * into v_tree;
  end if;

  return v_tree;
end;
$$;

-- Accept a request: recipient defines their side, this creates the
-- tree_connection. Optionally also grant each other viewer access to the
-- two trees (off by default; connecting != sharing the whole tree).
create or replace function public.accept_connection_request(
  p_request_id uuid,
  p_recipient_tree_id uuid,
  p_recipient_person_id uuid,
  p_relationship_type text,
  p_relationship_detail text default '',
  p_grant_view_access boolean default false
)
returns public.tree_connections
language plpgsql security definer set search_path = ''
as $$
declare
  v_req  public.connection_requests;
  v_conn public.tree_connections;
begin
  select * into v_req
    from public.connection_requests
   where id = p_request_id
   for update;

  if not found then
    raise exception 'Connection request not found';
  end if;
  if v_req.recipient_id <> auth.uid() then
    raise exception 'Only the recipient can accept this request';
  end if;
  if v_req.status <> 'pending' then
    raise exception 'This connection request has already been answered';
  end if;
  if v_req.requester_tree_id = p_recipient_tree_id then
    raise exception 'The two personas must be in different trees';
  end if;

  update public.connection_requests
     set status = 'accepted',
         recipient_tree_id = p_recipient_tree_id,
         recipient_person_id = p_recipient_person_id,
         relationship_type = p_relationship_type,
         relationship_detail = coalesce(p_relationship_detail, '')
   where id = p_request_id
  returning * into v_req;

  insert into public.tree_connections (
    connection_request_id, tree_a_id, person_a_id,
    tree_b_id, person_b_id, relationship_type, relationship_detail,
    person_a_name, tree_a_name, person_b_name, tree_b_name
  ) values (
    v_req.id, v_req.requester_tree_id, v_req.requester_person_id,
    v_req.recipient_tree_id, v_req.recipient_person_id,
    v_req.relationship_type, v_req.relationship_detail,
    v_req.requester_person_name, v_req.requester_tree_name,
    v_req.recipient_person_name, v_req.recipient_tree_name
  )
  returning * into v_conn;

  -- A connection is defined on a person: accepting joins the two
  -- families at that anchor, so both owners must be able to view
  -- each other's tree for the merged view. Always grant mutual
  -- view access (p_grant_view_access kept for call compatibility).
  insert into public.tree_members (tree_id, user_id, role, invited_by)
  values (v_req.requester_tree_id, v_req.recipient_id, 'viewer', v_req.requester_id),
         (v_req.recipient_tree_id, v_req.requester_id, 'viewer', v_req.recipient_id)
  on conflict (tree_id, user_id) do nothing;

  return v_conn;
end;
$$;

-- Either tree owner can revoke a connection. This does not remove any
-- tree_members access that was granted separately.
create or replace function public.revoke_tree_connection(p_connection_id uuid)
returns public.tree_connections
language plpgsql security definer set search_path = ''
as $$
declare
  v_conn public.tree_connections;
begin
  update public.tree_connections
     set status = 'revoked'
   where id = p_connection_id
     and status = 'active'
     and (private.is_tree_owner(tree_a_id) or private.is_tree_owner(tree_b_id))
  returning * into v_conn;

  if not found then
    raise exception 'Connection not found, already revoked, or not yours to revoke';
  end if;
  return v_conn;
end;
$$;


-- Link my login to exactly one person in my tree ("this is me"):
-- clears any previous link in that tree, atomically. Owner only.
create or replace function public.set_my_persona(
  p_tree_id uuid,
  p_person_id uuid
)
returns public.persons
language plpgsql security definer set search_path = ''
as $$
declare
  v_person public.persons;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in';
  end if;
  if not private.is_tree_owner(p_tree_id) then
    raise exception 'Only the tree owner can link their account to a person in it';
  end if;

  update public.persons
     set linked_user_id = null
   where tree_id = p_tree_id
     and linked_user_id = auth.uid()
     and id <> p_person_id;

  update public.persons
     set linked_user_id = auth.uid()
   where id = p_person_id
     and tree_id = p_tree_id
  returning * into v_person;

  if not found then
    raise exception 'Person not found in your tree';
  end if;
  return v_person;
end;
$$;

revoke all on function
  public.create_family_tree(text, text, text, text),
  public.accept_connection_request(uuid, uuid, uuid, text, text, boolean),
  public.revoke_tree_connection(uuid),
  public.set_my_persona(uuid, uuid)
from public;
grant execute on function
  public.create_family_tree(text, text, text, text),
  public.accept_connection_request(uuid, uuid, uuid, text, text, boolean),
  public.revoke_tree_connection(uuid),
  public.set_my_persona(uuid, uuid)
to authenticated;

-- ----------------------------------------------------------------------------
-- Row Level Security
-- ----------------------------------------------------------------------------

alter table public.profiles            enable row level security;
alter table public.family_trees        enable row level security;
alter table public.tree_members        enable row level security;
alter table public.persons             enable row level security;
alter table public.parent_child        enable row level security;
alter table public.partnerships        enable row level security;
alter table public.connection_requests enable row level security;
alter table public.tree_connections    enable row level security;

revoke all on all tables in schema public from anon;
grant select, insert, update, delete on
  public.profiles, public.family_trees, public.tree_members, public.persons,
  public.parent_child, public.partnerships, public.connection_requests,
  public.tree_connections
to authenticated;

-- profiles
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (id = auth.uid() or is_discoverable or private.shares_connection(id));

drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert on public.profiles
  for insert to authenticated
  with check (id = auth.uid());

drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- family_trees
drop policy if exists family_trees_select on public.family_trees;
create policy family_trees_select on public.family_trees
  for select to authenticated
  using (private.can_view_tree(id));

drop policy if exists family_trees_insert on public.family_trees;
create policy family_trees_insert on public.family_trees
  for insert to authenticated
  with check (owner_id = auth.uid());

drop policy if exists family_trees_update on public.family_trees;
create policy family_trees_update on public.family_trees
  for update to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

drop policy if exists family_trees_delete on public.family_trees;
create policy family_trees_delete on public.family_trees
  for delete to authenticated
  using (owner_id = auth.uid());

-- tree_members: members can see the roster; only the owner manages it;
-- a member may remove themselves (leave), the owner may not leave.
drop policy if exists tree_members_select on public.tree_members;
create policy tree_members_select on public.tree_members
  for select to authenticated
  using (private.can_view_tree(tree_id));

drop policy if exists tree_members_insert on public.tree_members;
create policy tree_members_insert on public.tree_members
  for insert to authenticated
  with check (private.is_tree_owner(tree_id) and role <> 'owner');

drop policy if exists tree_members_update on public.tree_members;
create policy tree_members_update on public.tree_members
  for update to authenticated
  using (private.is_tree_owner(tree_id) and role <> 'owner')
  with check (private.is_tree_owner(tree_id) and role <> 'owner');

drop policy if exists tree_members_delete on public.tree_members;
create policy tree_members_delete on public.tree_members
  for delete to authenticated
  using (
    role <> 'owner'
    and (private.is_tree_owner(tree_id) or user_id = auth.uid())
  );

-- persons / relationships: view with the tree, edit as owner/editor.
drop policy if exists persons_select on public.persons;
create policy persons_select on public.persons
  for select to authenticated using (private.can_view_tree(tree_id));

drop policy if exists persons_insert on public.persons;
create policy persons_insert on public.persons
  for insert to authenticated
  with check (private.can_edit_tree(tree_id) and created_by = auth.uid());

drop policy if exists persons_update on public.persons;
create policy persons_update on public.persons
  for update to authenticated
  using (private.can_edit_tree(tree_id))
  with check (private.can_edit_tree(tree_id));

drop policy if exists persons_delete on public.persons;
create policy persons_delete on public.persons
  for delete to authenticated using (private.can_edit_tree(tree_id));

drop policy if exists parent_child_select on public.parent_child;
create policy parent_child_select on public.parent_child
  for select to authenticated using (private.can_view_tree(tree_id));

drop policy if exists parent_child_insert on public.parent_child;
create policy parent_child_insert on public.parent_child
  for insert to authenticated
  with check (private.can_edit_tree(tree_id) and created_by = auth.uid());

drop policy if exists parent_child_update on public.parent_child;
create policy parent_child_update on public.parent_child
  for update to authenticated
  using (private.can_edit_tree(tree_id))
  with check (private.can_edit_tree(tree_id));

drop policy if exists parent_child_delete on public.parent_child;
create policy parent_child_delete on public.parent_child
  for delete to authenticated using (private.can_edit_tree(tree_id));

drop policy if exists partnerships_select on public.partnerships;
create policy partnerships_select on public.partnerships
  for select to authenticated using (private.can_view_tree(tree_id));

drop policy if exists partnerships_insert on public.partnerships;
create policy partnerships_insert on public.partnerships
  for insert to authenticated
  with check (private.can_edit_tree(tree_id) and created_by = auth.uid());

drop policy if exists partnerships_update on public.partnerships;
create policy partnerships_update on public.partnerships
  for update to authenticated
  using (private.can_edit_tree(tree_id))
  with check (private.can_edit_tree(tree_id));

drop policy if exists partnerships_delete on public.partnerships;
create policy partnerships_delete on public.partnerships
  for delete to authenticated using (private.can_edit_tree(tree_id));

-- connection_requests: only the two users involved. Only a tree OWNER can
-- offer their tree/persona; the guard trigger polices updates.
drop policy if exists connection_requests_select on public.connection_requests;
create policy connection_requests_select on public.connection_requests
  for select to authenticated
  using (requester_id = auth.uid() or recipient_id = auth.uid());

drop policy if exists connection_requests_insert on public.connection_requests;
create policy connection_requests_insert on public.connection_requests
  for insert to authenticated
  with check (
    requester_id = auth.uid()
    and status = 'pending'
    and recipient_tree_id is null
    and recipient_person_id is null
    and private.is_tree_owner(requester_tree_id)
    -- recipient must have opted in to being found
    and exists (select 1 from public.profiles p
                 where p.id = recipient_id and p.is_discoverable)
  );

drop policy if exists connection_requests_update on public.connection_requests;
create policy connection_requests_update on public.connection_requests
  for update to authenticated
  using (requester_id = auth.uid() or recipient_id = auth.uid())
  with check (requester_id = auth.uid() or recipient_id = auth.uid());

-- No direct delete; cancel/decline instead (keeps an audit trail).

-- tree_connections: visible to members of either tree; created/revoked
-- only through the RPCs above, so no insert/update/delete policies.
drop policy if exists tree_connections_select on public.tree_connections;
create policy tree_connections_select on public.tree_connections
  for select to authenticated
  using (private.can_view_tree(tree_a_id) or private.can_view_tree(tree_b_id));

-- ----------------------------------------------------------------------------
-- Private photo storage. Path convention: <tree_id>/<person_id>/<filename>
-- Access follows tree access. (Signed URLs are generated by the UI.)
-- ----------------------------------------------------------------------------

insert into storage.buckets (id, name, public)
values ('person-photos', 'person-photos', false)
on conflict (id) do nothing;

drop policy if exists person_photos_select on storage.objects;
create policy person_photos_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'person-photos'
    and private.can_view_tree(private.try_uuid((storage.foldername(name))[1]))
  );

drop policy if exists person_photos_insert on storage.objects;
create policy person_photos_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'person-photos'
    and private.can_edit_tree(private.try_uuid((storage.foldername(name))[1]))
  );

drop policy if exists person_photos_update on storage.objects;
create policy person_photos_update on storage.objects
  for update to authenticated
  using (
    bucket_id = 'person-photos'
    and private.can_edit_tree(private.try_uuid((storage.foldername(name))[1]))
  )
  with check (
    bucket_id = 'person-photos'
    and private.can_edit_tree(private.try_uuid((storage.foldername(name))[1]))
  );

drop policy if exists person_photos_delete on storage.objects;
create policy person_photos_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'person-photos'
    and private.can_edit_tree(private.try_uuid((storage.foldername(name))[1]))
  );

-- ============================================================================
-- Change-approval requests: editing a persona that is shared with another
-- user (linked to their account, or connected to their tree) must not apply
-- directly — it becomes a request that user approves or rejects.
-- Run once in: Supabase Dashboard -> SQL Editor -> New query -> Run
-- (Also folded into schema.sql for fresh installs.)
--
-- Approval applies the change in the REQUESTER's tree only (v1). The
-- approver's own copy of the person is not auto-synced.
-- ============================================================================

create table if not exists public.change_requests (
  id            uuid primary key default gen_random_uuid(),
  requester_id  uuid not null references public.profiles (id) on delete cascade,
  approver_id   uuid not null references public.profiles (id) on delete cascade,
  tree_id       uuid not null references public.family_trees (id) on delete cascade,
  -- No FK on person_id: an approved delete_person removes the person, and
  -- the request row (with its name snapshot) must survive as the record.
  person_id     uuid not null,
  person_name   text not null default '',
  change_type   text not null
                  check (change_type in
                    ('update_person', 'set_photo', 'remove_photo',
                     'add_parent', 'remove_parent',
                     'add_child', 'remove_child',
                     'add_spouse', 'remove_spouse', 'delete_person')),
  payload       jsonb not null default '{}'::jsonb,
  summary       text not null default '',
  status        text not null default 'pending'
                  check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  decided_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (requester_id <> approver_id)
);

create index if not exists change_requests_approver_idx
  on public.change_requests (approver_id, status);
create index if not exists change_requests_requester_idx
  on public.change_requests (requester_id, status);

drop trigger if exists change_requests_set_updated_at on public.change_requests;
create trigger change_requests_set_updated_at
  before update on public.change_requests
  for each row execute function private.set_updated_at();

-- Who must approve edits to this persona (excluding p_exclude, usually the
-- editor)? Linked account wins; otherwise the owner of a tree connected
-- to this persona. Null = purely local, edit directly.
create or replace function private.person_approver(
  p_tree_id uuid, p_person_id uuid, p_exclude uuid
)
returns uuid
language sql stable security definer set search_path = ''
as $$
  select coalesce(
    (select p.linked_user_id
       from public.persons p
      where p.id = p_person_id and p.tree_id = p_tree_id
        and p.linked_user_id is not null
        and p.linked_user_id <> p_exclude),
    (select t.owner_id
       from public.tree_connections c
       join public.family_trees t
         on t.id = case when c.tree_a_id = p_tree_id
                        then c.tree_b_id else c.tree_a_id end
      where c.status = 'active'
        and ((c.tree_a_id = p_tree_id and c.person_a_id = p_person_id)
          or (c.tree_b_id = p_tree_id and c.person_b_id = p_person_id))
        and t.owner_id <> p_exclude
      order by t.owner_id
      limit 1)
  );
$$;

-- ----------------------------------------------------------------------------
-- Guard triggers: even via the API directly, a shared persona cannot be
-- edited/deleted, nor its relationships changed, except by the approver
-- themself or inside approve_change_request (which sets a local flag).
-- ----------------------------------------------------------------------------

create or replace function private.guard_shared_person()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_approver uuid;
begin
  if auth.uid() is null
     or coalesce(current_setting('app.applying_change_request', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  v_approver := private.person_approver(old.tree_id, old.id, auth.uid());
  if v_approver is null then
    return coalesce(new, old);
  end if;
  -- Linking/unlinking your own account ("this is me") is still allowed.
  if tg_op = 'UPDATE'
     and (to_jsonb(new) - 'linked_user_id' - 'updated_at')
       = (to_jsonb(old) - 'linked_user_id' - 'updated_at') then
    return new;
  end if;
  raise exception
    'This person is connected to another user — send a change request for their approval instead';
end;
$$;

drop trigger if exists persons_guard_shared on public.persons;
create trigger persons_guard_shared
  before update or delete on public.persons
  for each row execute function private.guard_shared_person();

create or replace function private.guard_shared_relationship()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_row   jsonb := to_jsonb(coalesce(new, old));
  v_tree  uuid  := (v_row ->> 'tree_id')::uuid;
  v_ids   uuid[];
  v_id    uuid;
begin
  if auth.uid() is null
     or coalesce(current_setting('app.applying_change_request', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  if tg_table_name = 'parent_child' then
    v_ids := array[(v_row ->> 'parent_id')::uuid,
                   (v_row ->> 'child_id')::uuid];
  else
    v_ids := array[(v_row ->> 'person_a_id')::uuid,
                   (v_row ->> 'person_b_id')::uuid];
  end if;
  foreach v_id in array v_ids loop
    if private.person_approver(v_tree, v_id, auth.uid()) is not null then
      raise exception
        'This relationship involves a person connected to another user — send a change request for their approval instead';
    end if;
  end loop;
  return coalesce(new, old);
end;
$$;

drop trigger if exists parent_child_guard_shared on public.parent_child;
create trigger parent_child_guard_shared
  before insert or update or delete on public.parent_child
  for each row execute function private.guard_shared_relationship();

drop trigger if exists partnerships_guard_shared on public.partnerships;
create trigger partnerships_guard_shared
  before insert or update or delete on public.partnerships
  for each row execute function private.guard_shared_relationship();

-- ----------------------------------------------------------------------------
-- RPCs
-- ----------------------------------------------------------------------------

-- Create a change request. The approver and the human-readable summary
-- are derived server-side (client values are never trusted for either).
create or replace function public.create_change_request(
  p_tree_id uuid,
  p_person_id uuid,
  p_change_type text,
  p_payload jsonb default '{}'::jsonb
)
returns public.change_requests
language plpgsql security definer set search_path = ''
as $$
declare
  v_person   public.persons;
  v_approver uuid;
  v_payload  jsonb := coalesce(p_payload, '{}'::jsonb);
  v_fields   jsonb;
  v_key      text;
  v_related  public.persons;
  v_summary  text;
  v_username text;
  v_req      public.change_requests;
  v_parent   uuid;
  v_child    uuid;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in';
  end if;
  if not private.is_tree_owner(p_tree_id) then
    raise exception 'You can only request changes in your own tree';
  end if;
  select * into v_person from public.persons
   where id = p_person_id and tree_id = p_tree_id;
  if not found then
    raise exception 'Person not found in your tree';
  end if;
  v_approver := private.person_approver(p_tree_id, p_person_id, auth.uid());
  if v_approver is null and p_change_type = 'delete_person' then
    -- Deleting also unlinks parents/children/spouses; if any of them is
    -- shared, that user approves the deletion.
    select private.person_approver(p_tree_id, rel_id, auth.uid())
      into v_approver
      from (
        select parent_id as rel_id from public.parent_child
         where tree_id = p_tree_id and child_id = p_person_id
        union
        select child_id from public.parent_child
         where tree_id = p_tree_id and parent_id = p_person_id
        union
        select case when person_a_id = p_person_id
                    then person_b_id else person_a_id end
          from public.partnerships
         where tree_id = p_tree_id
           and p_person_id in (person_a_id, person_b_id)
      ) rels
     where private.person_approver(p_tree_id, rel_id, auth.uid()) is not null
     limit 1;
  end if;
  if v_approver is null then
    raise exception 'This person is not shared with another user — edit directly';
  end if;
  select username::text into v_username
    from public.profiles where id = auth.uid();

  -- Validate + normalise the payload per change type.
  if p_change_type = 'update_person' then
    v_fields := v_payload -> 'fields';
    if v_fields is null or jsonb_typeof(v_fields) <> 'object'
       or v_fields = '{}'::jsonb then
      raise exception 'No changes supplied';
    end if;
    for v_key in select jsonb_object_keys(v_fields) loop
      if v_key not in ('first_name', 'last_name', 'maiden_name', 'gender',
                       'birth_date', 'birth_place', 'death_date',
                       'death_place', 'is_living', 'phone', 'email',
                       'notes', 'generation') then
        raise exception 'Field % cannot be edited this way', v_key;
      end if;
    end loop;
    if v_fields ? 'first_name'
       and coalesce(trim(v_fields ->> 'first_name'), '') = '' then
      raise exception 'First name cannot be empty';
    end if;
    if v_fields ? 'generation' and v_fields ->> 'generation' is not null
       and v_fields ->> 'generation' !~ '^[0-9]{1,2}$' then
      raise exception 'Generation must be a whole number between 1 and 99';
    end if;
    if v_fields ? 'is_living'
       and jsonb_typeof(v_fields -> 'is_living') <> 'boolean' then
      raise exception 'Living status must be true or false';
    end if;
    if v_fields ? 'gender' and v_fields ->> 'gender' is not null
       and v_fields ->> 'gender' not in ('female', 'male', 'other', 'unknown') then
      raise exception 'Gender is not a valid choice';
    end if;
    begin
      perform (v_fields ->> 'birth_date')::date;
      perform (v_fields ->> 'death_date')::date;
    exception when others then
      raise exception 'Dates must be valid calendar dates';
    end;
    if coalesce((v_fields ->> 'death_date')::date, v_person.death_date)
         < coalesce((v_fields ->> 'birth_date')::date, v_person.birth_date) then
      raise exception 'Death date cannot be before birth date';
    end if;
    if coalesce((v_fields ->> 'is_living')::boolean, v_person.is_living)
       and coalesce((v_fields ->> 'death_date')::date, v_person.death_date)
             is not null then
      raise exception 'A living person cannot have a death date';
    end if;
    v_payload := jsonb_build_object('fields', v_fields);
    select 'Edit ' || trim(v_person.first_name || ' ' || v_person.last_name)
           || ' in @' || v_username || '''s tree: '
           || string_agg(
                replace(k, '_', ' ') || ' → ' ||
                coalesce(v_fields ->> k, '(blank)'), ', ' order by k)
      into v_summary
      from jsonb_object_keys(v_fields) as k;

  elsif p_change_type = 'set_photo' then
    if coalesce(v_payload ->> 'photo_path', '') not like
         p_tree_id::text || '/' || p_person_id::text || '/%'
       or position('..' in (v_payload ->> 'photo_path')) > 0 then
      raise exception 'Photo path must be inside this person''s folder';
    end if;
    v_payload := jsonb_build_object(
      'photo_path', v_payload ->> 'photo_path');
    v_summary := 'Change the photo of '
      || trim(v_person.first_name || ' ' || v_person.last_name)
      || ' in @' || v_username || '''s tree';

  elsif p_change_type in ('remove_photo', 'delete_person') then
    if p_change_type = 'delete_person'
       and v_person.linked_user_id = auth.uid() then
      raise exception 'This is you — link your account to someone else before deleting';
    end if;
    v_payload := '{}'::jsonb;
    v_summary := case p_change_type
      when 'remove_photo' then 'Remove the photo of '
      else 'Delete ' end
      || trim(v_person.first_name || ' ' || v_person.last_name)
      || ' in @' || v_username || '''s tree'
      || case when p_change_type = 'delete_person'
              then ' (and their relationship links)' else '' end;

  elsif p_change_type in ('add_parent', 'remove_parent', 'add_child',
                          'remove_child', 'add_spouse', 'remove_spouse') then
    select * into v_related from public.persons
     where id = private.try_uuid(v_payload ->> 'related_person_id')
       and tree_id = p_tree_id;
    if not found then
      raise exception 'Related person not found in your tree';
    end if;
    if v_related.id = p_person_id then
      raise exception 'A person cannot be related to themself';
    end if;
    if p_change_type in ('add_parent', 'remove_parent') then
      v_parent := v_related.id; v_child := p_person_id;
    elsif p_change_type in ('add_child', 'remove_child') then
      v_parent := p_person_id; v_child := v_related.id;
    end if;
    if p_change_type like 'add_%' and p_change_type <> 'add_spouse' then
      if exists (select 1 from public.parent_child
                  where tree_id = p_tree_id and parent_id = v_parent
                    and child_id = v_child) then
        raise exception 'That parent/child link already exists';
      end if;
      if exists (
        with recursive ancestors as (
          select parent_id from public.parent_child
           where tree_id = p_tree_id and child_id = v_parent
          union
          select pc.parent_id from public.parent_child pc
            join ancestors a on pc.child_id = a.parent_id
           where pc.tree_id = p_tree_id
        ) select 1 from ancestors where parent_id = v_child
      ) then
        raise exception 'That would create a cycle in the family tree';
      end if;
    end if;
    if p_change_type like 'remove_%' and p_change_type <> 'remove_spouse'
       and not exists (select 1 from public.parent_child
                        where tree_id = p_tree_id and parent_id = v_parent
                          and child_id = v_child) then
      raise exception 'That parent/child link does not exist';
    end if;
    if p_change_type = 'add_spouse' and exists (
      select 1 from public.partnerships
       where tree_id = p_tree_id
         and person_a_id = least(p_person_id, v_related.id)
         and person_b_id = greatest(p_person_id, v_related.id)) then
      raise exception 'That partnership already exists';
    end if;
    if p_change_type = 'remove_spouse' and not exists (
      select 1 from public.partnerships
       where tree_id = p_tree_id
         and person_a_id = least(p_person_id, v_related.id)
         and person_b_id = greatest(p_person_id, v_related.id)) then
      raise exception 'That partnership does not exist';
    end if;
    v_payload := jsonb_build_object(
      'related_person_id', v_related.id,
      'related_person_name',
        trim(v_related.first_name || ' ' || v_related.last_name));
    v_summary := case p_change_type
        when 'add_parent'    then 'Add '
        when 'remove_parent' then 'Remove '
        when 'add_child'     then 'Add '
        when 'remove_child'  then 'Remove '
        when 'add_spouse'    then 'Add '
        else 'Remove ' end
      || trim(v_related.first_name || ' ' || v_related.last_name)
      || case p_change_type
           when 'add_parent'    then ' as a parent of '
           when 'remove_parent' then ' as a parent of '
           when 'add_child'     then ' as a child of '
           when 'remove_child'  then ' as a child of '
           when 'add_spouse'    then ' as spouse/partner of '
           else ' as spouse/partner of ' end
      || trim(v_person.first_name || ' ' || v_person.last_name)
      || ' in @' || v_username || '''s tree';
  else
    raise exception 'Unknown change type %', p_change_type;
  end if;

  insert into public.change_requests
    (requester_id, approver_id, tree_id, person_id, person_name,
     change_type, payload, summary)
  values
    (auth.uid(), v_approver, p_tree_id, p_person_id,
     trim(v_person.first_name || ' ' || v_person.last_name),
     p_change_type, v_payload, v_summary)
  returning * into v_req;
  return v_req;
end;
$$;

-- Approve: only the approver, applies the payload in the requester's
-- tree atomically, then marks the request approved.
create or replace function public.approve_change_request(p_request_id uuid)
returns public.change_requests
language plpgsql security definer set search_path = ''
as $$
declare
  v_req     public.change_requests;
  v_fields  jsonb;
  v_related uuid;
  v_parent  uuid;
  v_child   uuid;
begin
  select * into v_req from public.change_requests
   where id = p_request_id for update;
  if not found then
    raise exception 'Change request not found';
  end if;
  if v_req.approver_id <> auth.uid() then
    raise exception 'Only the approver can approve this request';
  end if;
  if v_req.status <> 'pending' then
    raise exception 'This change request has already been decided';
  end if;

  -- Let the guard triggers know this write is the approved change.
  perform set_config('app.applying_change_request', 'on', true);

  if v_req.change_type = 'update_person' then
    v_fields := v_req.payload -> 'fields';
    update public.persons set
      first_name  = case when v_fields ? 'first_name'
                      then trim(v_fields ->> 'first_name') else first_name end,
      last_name   = case when v_fields ? 'last_name'
                      then coalesce(v_fields ->> 'last_name', '') else last_name end,
      maiden_name = case when v_fields ? 'maiden_name'
                      then coalesce(v_fields ->> 'maiden_name', '') else maiden_name end,
      gender      = case when v_fields ? 'gender'
                      then v_fields ->> 'gender' else gender end,
      birth_date  = case when v_fields ? 'birth_date'
                      then (v_fields ->> 'birth_date')::date else birth_date end,
      birth_place = case when v_fields ? 'birth_place'
                      then coalesce(v_fields ->> 'birth_place', '') else birth_place end,
      death_date  = case when v_fields ? 'death_date'
                      then (v_fields ->> 'death_date')::date else death_date end,
      death_place = case when v_fields ? 'death_place'
                      then coalesce(v_fields ->> 'death_place', '') else death_place end,
      is_living   = case when v_fields ? 'is_living'
                      then (v_fields ->> 'is_living')::boolean else is_living end,
      phone       = case when v_fields ? 'phone'
                      then coalesce(v_fields ->> 'phone', '') else phone end,
      email       = case when v_fields ? 'email'
                      then coalesce(v_fields ->> 'email', '') else email end,
      notes       = case when v_fields ? 'notes'
                      then coalesce(v_fields ->> 'notes', '') else notes end,
      generation  = case when v_fields ? 'generation'
                      then (v_fields ->> 'generation')::integer else generation end
     where id = v_req.person_id and tree_id = v_req.tree_id;
    if not found then
      raise exception 'That person no longer exists in the tree';
    end if;

  elsif v_req.change_type = 'set_photo' then
    update public.persons
       set photo_path = v_req.payload ->> 'photo_path'
     where id = v_req.person_id and tree_id = v_req.tree_id;
    if not found then
      raise exception 'That person no longer exists in the tree';
    end if;

  elsif v_req.change_type = 'remove_photo' then
    update public.persons set photo_path = null
     where id = v_req.person_id and tree_id = v_req.tree_id;

  elsif v_req.change_type in ('add_parent', 'remove_parent',
                              'add_child', 'remove_child') then
    v_related := (v_req.payload ->> 'related_person_id')::uuid;
    if v_req.change_type in ('add_parent', 'remove_parent') then
      v_parent := v_related; v_child := v_req.person_id;
    else
      v_parent := v_req.person_id; v_child := v_related;
    end if;
    if v_req.change_type like 'add_%' then
      insert into public.parent_child
        (tree_id, parent_id, child_id, created_by)
      values (v_req.tree_id, v_parent, v_child, v_req.requester_id)
      on conflict (tree_id, parent_id, child_id) do nothing;
    else
      delete from public.parent_child
       where tree_id = v_req.tree_id
         and parent_id = v_parent and child_id = v_child;
    end if;

  elsif v_req.change_type in ('add_spouse', 'remove_spouse') then
    v_related := (v_req.payload ->> 'related_person_id')::uuid;
    if v_req.change_type = 'add_spouse' then
      insert into public.partnerships
        (tree_id, person_a_id, person_b_id, created_by)
      values (v_req.tree_id,
              least(v_req.person_id, v_related),
              greatest(v_req.person_id, v_related),
              v_req.requester_id)
      on conflict (tree_id, person_a_id, person_b_id) do nothing;
    else
      delete from public.partnerships
       where tree_id = v_req.tree_id
         and person_a_id = least(v_req.person_id, v_related)
         and person_b_id = greatest(v_req.person_id, v_related);
    end if;

  elsif v_req.change_type = 'delete_person' then
    if exists (select 1 from public.persons
                where id = v_req.person_id and tree_id = v_req.tree_id
                  and linked_user_id = v_req.requester_id) then
      raise exception 'That person is the requester themself — they must unlink first';
    end if;
    delete from public.persons
     where id = v_req.person_id and tree_id = v_req.tree_id;
  end if;

  update public.change_requests
     set status = 'approved', decided_at = now()
   where id = p_request_id
  returning * into v_req;
  return v_req;
end;
$$;

create or replace function public.reject_change_request(p_request_id uuid)
returns public.change_requests
language plpgsql security definer set search_path = ''
as $$
declare
  v_req public.change_requests;
begin
  update public.change_requests
     set status = 'rejected', decided_at = now()
   where id = p_request_id and approver_id = auth.uid()
     and status = 'pending'
  returning * into v_req;
  if not found then
    raise exception 'Change request not found, not yours to reject, or already decided';
  end if;
  return v_req;
end;
$$;

create or replace function public.cancel_change_request(p_request_id uuid)
returns public.change_requests
language plpgsql security definer set search_path = ''
as $$
declare
  v_req public.change_requests;
begin
  update public.change_requests
     set status = 'cancelled', decided_at = now()
   where id = p_request_id and requester_id = auth.uid()
     and status = 'pending'
  returning * into v_req;
  if not found then
    raise exception 'Change request not found, not yours to cancel, or already decided';
  end if;
  return v_req;
end;
$$;

revoke all on function
  public.create_change_request(uuid, uuid, text, jsonb),
  public.approve_change_request(uuid),
  public.reject_change_request(uuid),
  public.cancel_change_request(uuid)
from public;
grant execute on function
  public.create_change_request(uuid, uuid, text, jsonb),
  public.approve_change_request(uuid),
  public.reject_change_request(uuid),
  public.cancel_change_request(uuid)
to authenticated;

-- ----------------------------------------------------------------------------
-- RLS: parties can read; all writes go through the RPCs above (so the
-- approver and summary can never be forged by the client).
-- ----------------------------------------------------------------------------

alter table public.change_requests enable row level security;
revoke all on public.change_requests from anon;
grant select on public.change_requests to authenticated;

drop policy if exists change_requests_select on public.change_requests;
create policy change_requests_select on public.change_requests
  for select to authenticated
  using (requester_id = auth.uid() or approver_id = auth.uid());

-- The two sides of a change request can see each other's username/name.
create or replace function private.shares_connection(p_other_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.connection_requests r
    where (r.requester_id = auth.uid() and r.recipient_id = p_other_id)
       or (r.recipient_id = auth.uid() and r.requester_id = p_other_id)
  ) or exists (
    select 1 from public.change_requests c
    where (c.requester_id = auth.uid() and c.approver_id = p_other_id)
       or (c.approver_id = auth.uid() and c.requester_id = p_other_id)
  );
$$;

-- Photo preview for the approver: while a set_photo request is pending,
-- its approver may read exactly the uploaded object (nothing else in the
-- requester's tree).
drop policy if exists person_photos_change_request_select on storage.objects;
create policy person_photos_change_request_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'person-photos'
    and exists (
      select 1 from public.change_requests c
       where c.approver_id = auth.uid()
         and c.status = 'pending'
         and c.change_type = 'set_photo'
         and c.payload ->> 'photo_path' = storage.objects.name
    )
  );

-- ============================================================================
-- Email invitations from a node: the tree owner clicks a person, enters
-- their email, and they get a link. Accepting (signed in with that email)
-- links their account to that persona, shares the inviter's tree with
-- them as a viewer, and — if they already have a tree with a "this is me"
-- persona — records a same_person tree_connection between the two trees.
-- Run once in: Supabase Dashboard -> SQL Editor -> New query -> Run
-- (Also folded into schema.sql for fresh installs.)
-- Run supabase/change-requests.sql first (this file extends its
-- shares_connection / guard functions).
--
-- Only the SHA-256 hash of the invitation token is stored; the raw token
-- is returned exactly once by create_invitation and lives only in the
-- emailed / copied link. Tokens expire after 30 days.
-- ============================================================================

create table if not exists public.invitations (
  id           uuid primary key default gen_random_uuid(),
  inviter_id   uuid not null references public.profiles (id) on delete cascade,
  tree_id      uuid not null references public.family_trees (id) on delete cascade,
  -- No FK on person_id (name snapshot below), mirroring change_requests:
  -- deleting the person must not erase the invitation record. The FK to
  -- the tree cascades, so replacing a tree clears its invitations.
  person_id    uuid not null,
  person_name  text not null default '',
  email        citext not null
                 check (char_length(email::text) <= 254
                        and email::text ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  token_hash   text not null unique,
  status       text not null default 'pending'
                 check (status in ('pending', 'accepted', 'declined',
                                   'revoked', 'expired')),
  expires_at   timestamptz not null default (now() + interval '30 days'),
  accepted_by  uuid references public.profiles (id) on delete set null,
  created_at   timestamptz not null default now(),
  decided_at   timestamptz,
  updated_at   timestamptz not null default now()
);

create index if not exists invitations_inviter_idx
  on public.invitations (inviter_id, status);
create index if not exists invitations_person_idx
  on public.invitations (tree_id, person_id, status);

-- One pending invitation per person and per email within a tree, so
-- the same persona can never be joined by two accounts from two
-- invitation links. First revoke older duplicates (keep the newest
-- per person, then per email) so the unique indexes can be created
-- on databases that already have duplicates. Safe to re-run.
update public.invitations i
   set status = 'revoked', decided_at = now()
 where i.status = 'pending'
   and exists (select 1 from public.invitations newer
                where newer.tree_id = i.tree_id
                  and newer.person_id = i.person_id
                  and newer.status = 'pending'
                  and (newer.created_at, newer.id) > (i.created_at, i.id));
update public.invitations i
   set status = 'revoked', decided_at = now()
 where i.status = 'pending'
   and exists (select 1 from public.invitations newer
                where newer.tree_id = i.tree_id
                  and lower(newer.email::text) = lower(i.email::text)
                  and newer.status = 'pending'
                  and (newer.created_at, newer.id) > (i.created_at, i.id));
create unique index if not exists invitations_one_pending_per_person
  on public.invitations (tree_id, person_id) where status = 'pending';
create unique index if not exists invitations_one_pending_per_email
  on public.invitations (tree_id, (lower(email::text)))
  where status = 'pending';

drop trigger if exists invitations_set_updated_at on public.invitations;
create trigger invitations_set_updated_at
  before update on public.invitations
  for each row execute function private.set_updated_at();

-- Hash a raw token the same way everywhere. sha256() is built into
-- Postgres 11+, so no pgcrypto schema guessing under search_path = ''.
create or replace function private.invitation_token_hash(p_token text)
returns text
language sql immutable security definer set search_path = ''
as $$
  select encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex');
$$;

-- ----------------------------------------------------------------------------
-- RPCs
-- ----------------------------------------------------------------------------

-- Create an invitation. Owner only; the persona must not already be
-- linked to a user. Returns the raw token ONCE (only its hash is stored).
create or replace function public.create_invitation(
  p_tree_id uuid,
  p_person_id uuid,
  p_email text
)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_person public.persons;
  v_email  text := lower(trim(coalesce(p_email, '')));
  v_token  text;
  v_inv    public.invitations;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in';
  end if;
  if not private.is_tree_owner(p_tree_id) then
    raise exception 'You can only invite people into your own tree';
  end if;
  if char_length(v_email) > 254
     or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid email address';
  end if;
  if exists (select 1 from auth.users u
              where u.id = auth.uid()
                and lower(u.email) = v_email) then
    raise exception 'That is your own email — you are already in this tree';
  end if;

  select * into v_person from public.persons
   where id = p_person_id and tree_id = p_tree_id;
  if not found then
    raise exception 'Person not found in your tree';
  end if;
  if v_person.linked_user_id is not null then
    raise exception 'This person is already linked to a user account';
  end if;
  -- The invited email must not already be an account linked to a
  -- different person in this tree (one account, one persona per tree).
  if exists (select 1 from public.persons p
              join auth.users u on u.id = p.linked_user_id
             where p.tree_id = p_tree_id and p.id <> p_person_id
               and lower(u.email) = v_email) then
    raise exception
      'That email already has an account linked to another person in this tree';
  end if;

  -- Sanity cap so a leaked session cannot spam invitations.
  if (select count(*) from public.invitations i
       where i.inviter_id = auth.uid() and i.status = 'pending'
         and i.expires_at > now()) >= 20 then
    raise exception 'You already have 20 pending invitations — revoke some first';
  end if;

  -- One live invitation per person AND per email in a tree: a fresh
  -- invite supersedes every older pending link for this person
  -- (whatever email it went to) and for this email (whatever person
  -- it was for), so two accounts can never both join from invitations
  -- for the same persona. Partial unique indexes below enforce this
  -- even against direct inserts.
  update public.invitations
     set status = 'revoked', decided_at = now()
   where tree_id = p_tree_id and status = 'pending'
     and (person_id = p_person_id or lower(email::text) = v_email);

  -- 2 x UUIDv4 hex = 64 chars, ~244 bits of entropy.
  v_token := replace(gen_random_uuid()::text, '-', '')
          || replace(gen_random_uuid()::text, '-', '');

  insert into public.invitations
    (inviter_id, tree_id, person_id, person_name, email, token_hash)
  values
    (auth.uid(), p_tree_id, p_person_id,
     trim(v_person.first_name || ' ' || v_person.last_name),
     v_email, private.invitation_token_hash(v_token))
  returning * into v_inv;

  return jsonb_build_object(
    'id', v_inv.id,
    'token', v_token,
    'email', v_inv.email::text,
    'person_id', v_inv.person_id,
    'person_name', v_inv.person_name,
    'expires_at', v_inv.expires_at
  );
end;
$$;

-- Minimal preview for the landing page, callable before login. Reveals
-- only who invited you and as whom — never the invited email or any
-- other tree data. For a signed-in caller it also reports is_inviter
-- and email_matches (booleans only) so the banner can avoid offering
-- Accept to the inviter or to the wrong account. Unknown tokens just
-- return found=false. Safe to re-run (create or replace).
create or replace function public.get_invitation_preview(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_inv public.invitations;
  v_status text;
begin
  if coalesce(trim(p_token), '') = '' then
    return jsonb_build_object('found', false);
  end if;
  select * into v_inv from public.invitations
   where token_hash = private.invitation_token_hash(trim(p_token));
  if not found then
    return jsonb_build_object('found', false);
  end if;
  v_status := case when v_inv.status = 'pending'
                        and v_inv.expires_at <= now()
                   then 'expired' else v_inv.status end;
  return jsonb_build_object(
    'found', true,
    'status', v_status,
    'person_name', v_inv.person_name,
    'tree_name', (select t.name from public.family_trees t
                   where t.id = v_inv.tree_id),
    'inviter_name', (select p.display_name from public.profiles p
                      where p.id = v_inv.inviter_id),
    'inviter_username', (select p.username::text from public.profiles p
                          where p.id = v_inv.inviter_id),
    'expires_at', v_inv.expires_at,
    'is_inviter', coalesce(auth.uid() = v_inv.inviter_id, false),
    'email_matches', case when auth.uid() is null then null
      else exists (select 1 from auth.users u
                    where u.id = auth.uid()
                      and lower(u.email) = lower(v_inv.email::text))
      end
  );
end;
$$;

-- Accept: must be signed in with the invited email. Atomically:
--   1. link the acceptor's account to the invited persona,
--   2. share the inviter's tree with them (viewer),
--   3. if the acceptor owns a tree with a "this is me" persona, record
--      a same_person connection between the two personas/trees
--      (via an accepted connection_requests row, which tree_connections
--      requires). Without their own tree/me yet, 1+2 still complete the
--      connection; the tree-to-tree link can be made later.
create or replace function public.accept_invitation(p_token text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_inv        public.invitations;
  v_person     public.persons;
  v_my_tree    public.family_trees;
  v_my_person  public.persons;
  v_req        public.connection_requests;
  v_connected  boolean := false;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in to accept an invitation';
  end if;
  select * into v_inv from public.invitations
   where token_hash = private.invitation_token_hash(trim(coalesce(p_token, '')))
   for update;
  if not found then
    raise exception 'This invitation link is not valid';
  end if;
  if v_inv.status <> 'pending' then
    raise exception 'This invitation has already been %', v_inv.status;
  end if;
  if v_inv.expires_at <= now() then
    raise exception 'This invitation has expired — ask for a new one';
  end if;
  if not exists (select 1 from auth.users u
                  where u.id = auth.uid()
                    and lower(u.email) = lower(v_inv.email::text)) then
    raise exception
      'This invitation was sent to a different email — sign in with that email to accept';
  end if;
  if v_inv.inviter_id = auth.uid() then
    raise exception 'You cannot accept your own invitation';
  end if;

  select * into v_person from public.persons
   where id = v_inv.person_id and tree_id = v_inv.tree_id
   for update;
  if not found then
    raise exception 'The invited person is no longer in that tree';
  end if;
  if v_person.linked_user_id is not null
     and v_person.linked_user_id <> auth.uid() then
    raise exception 'This person is already linked to another user account';
  end if;
  if exists (select 1 from public.persons p
              where p.tree_id = v_inv.tree_id
                and p.linked_user_id = auth.uid()
                and p.id <> v_inv.person_id) then
    raise exception
      'Your account is already linked to a different person in that tree';
  end if;

  -- Let the shared-persona guard know this write is an accepted invite.
  perform set_config('app.accepting_invitation', 'on', true);

  update public.persons
     set linked_user_id = auth.uid()
   where id = v_inv.person_id and tree_id = v_inv.tree_id;

  insert into public.tree_members (tree_id, user_id, role, invited_by)
  values (v_inv.tree_id, auth.uid(), 'viewer', v_inv.inviter_id)
  on conflict (tree_id, user_id) do nothing;

  -- Tree-to-tree connection, when the acceptor has their own tree + me.
  select * into v_my_tree from public.family_trees t
   where t.owner_id = auth.uid();
  if found and v_my_tree.id <> v_inv.tree_id then
    -- Mutual view access: the inviter can now see the acceptor's
    -- tree too, so the connection merges both ways at this person.
    insert into public.tree_members (tree_id, user_id, role, invited_by)
    values (v_my_tree.id, v_inv.inviter_id, 'viewer', auth.uid())
    on conflict (tree_id, user_id) do nothing;
    select * into v_my_person from public.persons p
     where p.tree_id = v_my_tree.id and p.linked_user_id = auth.uid();
    if found and not exists (
      select 1 from public.tree_connections c
       where c.status = 'active' and c.relationship_type = 'same_person'
         and ((c.tree_a_id = v_inv.tree_id and c.person_a_id = v_inv.person_id
               and c.tree_b_id = v_my_tree.id and c.person_b_id = v_my_person.id)
           or (c.tree_b_id = v_inv.tree_id and c.person_b_id = v_inv.person_id
               and c.tree_a_id = v_my_tree.id and c.person_a_id = v_my_person.id))
    ) then
      -- Reuse a still-pending request for this pair/persona if there is
      -- one (unique index), else create it; then accept it as recipient.
      select * into v_req from public.connection_requests r
       where r.requester_id = v_inv.inviter_id
         and r.recipient_id = auth.uid()
         and r.requester_person_id = v_inv.person_id
         and r.status = 'pending'
       for update;
      if not found then
        insert into public.connection_requests
          (requester_id, recipient_id, requester_tree_id,
           requester_person_id, relationship_type, message)
        values
          (v_inv.inviter_id, auth.uid(), v_inv.tree_id, v_inv.person_id,
           'same_person', 'Connected by email invitation.')
        returning * into v_req;
      end if;
      update public.connection_requests
         set status = 'accepted',
             recipient_tree_id = v_my_tree.id,
             recipient_person_id = v_my_person.id,
             relationship_type = 'same_person'
       where id = v_req.id
      returning * into v_req;
      insert into public.tree_connections (
        connection_request_id, tree_a_id, person_a_id,
        tree_b_id, person_b_id, relationship_type, relationship_detail,
        person_a_name, tree_a_name, person_b_name, tree_b_name
      ) values (
        v_req.id, v_req.requester_tree_id, v_req.requester_person_id,
        v_req.recipient_tree_id, v_req.recipient_person_id,
        'same_person', '',
        v_req.requester_person_name, v_req.requester_tree_name,
        v_req.recipient_person_name, v_req.recipient_tree_name
      );
      v_connected := true;
    end if;
  end if;

  update public.invitations
     set status = 'accepted', accepted_by = auth.uid(), decided_at = now()
   where id = v_inv.id;

  -- Belt and braces for rows created before the one-pending rule:
  -- accepting kills every other pending link for this person/email.
  update public.invitations
     set status = 'revoked', decided_at = now()
   where tree_id = v_inv.tree_id and status = 'pending'
     and id <> v_inv.id
     and (person_id = v_inv.person_id
          or lower(email::text) = lower(v_inv.email::text));

  return jsonb_build_object(
    'tree_id', v_inv.tree_id,
    'person_id', v_inv.person_id,
    'person_name', v_inv.person_name,
    'tree_name', (select t.name from public.family_trees t
                   where t.id = v_inv.tree_id),
    'linked', true,
    'shared', true,
    'connection_created', v_connected,
    'has_own_tree', v_my_tree.id is not null
  );
end;
$$;

-- Decline: signed in with the invited email (same check as accept, so a
-- leaked link alone cannot kill someone else's invitation).
create or replace function public.decline_invitation(p_token text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_inv public.invitations;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in to decline an invitation';
  end if;
  select * into v_inv from public.invitations
   where token_hash = private.invitation_token_hash(trim(coalesce(p_token, '')))
   for update;
  if not found then
    raise exception 'This invitation link is not valid';
  end if;
  if v_inv.status <> 'pending' then
    raise exception 'This invitation has already been %', v_inv.status;
  end if;
  if not exists (select 1 from auth.users u
                  where u.id = auth.uid()
                    and lower(u.email) = lower(v_inv.email::text)) then
    raise exception
      'This invitation was sent to a different email — sign in with that email to decline';
  end if;
  update public.invitations
     set status = 'declined', decided_at = now()
   where id = v_inv.id;
  return jsonb_build_object('status', 'declined',
                            'person_name', v_inv.person_name);
end;
$$;

-- Revoke a pending invitation you sent (the link stops working).
create or replace function public.revoke_invitation(p_invitation_id uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_inv public.invitations;
begin
  update public.invitations
     set status = 'revoked', decided_at = now()
   where id = p_invitation_id
     and inviter_id = auth.uid()
     and status = 'pending'
  returning * into v_inv;
  if not found then
    raise exception 'Invitation not found, already answered, or not yours';
  end if;
  return jsonb_build_object('id', v_inv.id, 'status', 'revoked');
end;
$$;

revoke all on function
  public.create_invitation(uuid, uuid, text),
  public.accept_invitation(text),
  public.decline_invitation(text),
  public.revoke_invitation(uuid)
from public;
grant execute on function
  public.create_invitation(uuid, uuid, text),
  public.accept_invitation(text),
  public.decline_invitation(text),
  public.revoke_invitation(uuid)
to authenticated;

-- Preview is the one anon-callable RPC (landing page before login);
-- it returns only inviter + persona/tree names for a valid token.
revoke all on function public.get_invitation_preview(text) from public;
grant execute on function public.get_invitation_preview(text)
  to anon, authenticated;

-- ----------------------------------------------------------------------------
-- RLS: the inviter can read their own invitations; every write goes
-- through the RPCs above (so tokens/approvals can never be forged).
-- ----------------------------------------------------------------------------

alter table public.invitations enable row level security;
revoke all on public.invitations from anon;
grant select on public.invitations to authenticated;

drop policy if exists invitations_select on public.invitations;
create policy invitations_select on public.invitations
  for select to authenticated
  using (inviter_id = auth.uid());

-- Inviter and acceptor can see each other's username/name.
create or replace function private.shares_connection(p_other_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.connection_requests r
    where (r.requester_id = auth.uid() and r.recipient_id = p_other_id)
       or (r.recipient_id = auth.uid() and r.requester_id = p_other_id)
  ) or exists (
    select 1 from public.change_requests c
    where (c.requester_id = auth.uid() and c.approver_id = p_other_id)
       or (c.approver_id = auth.uid() and c.requester_id = p_other_id)
  ) or exists (
    select 1 from public.invitations i
    where i.accepted_by is not null
      and ((i.inviter_id = auth.uid() and i.accepted_by = p_other_id)
        or (i.accepted_by = auth.uid() and i.inviter_id = p_other_id))
  );
$$;

-- Accepting an invitation writes linked_user_id inside the RPC; exempt
-- that local flag in the shared-persona guard (the linked_user_id-only
-- exemption below would already allow it — this is belt and braces).
create or replace function private.guard_shared_person()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_approver uuid;
begin
  if auth.uid() is null
     or coalesce(current_setting('app.applying_change_request', true), '') = 'on'
     or coalesce(current_setting('app.accepting_invitation', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  v_approver := private.person_approver(old.tree_id, old.id, auth.uid());
  if v_approver is null then
    return coalesce(new, old);
  end if;
  -- Linking/unlinking your own account ("this is me") is still allowed.
  if tg_op = 'UPDATE'
     and (to_jsonb(new) - 'linked_user_id' - 'updated_at')
       = (to_jsonb(old) - 'linked_user_id' - 'updated_at') then
    return new;
  end if;
  raise exception
    'This person is connected to another user — send a change request for their approval instead';
end;
$$;

-- Adopt the tree you were invited into (see adopt-tree.sql).
create or replace function public.adopt_invited_tree(
  p_tree_id uuid,
  p_person_id uuid,
  p_tree_name text default ''
)
returns public.family_trees
language plpgsql security definer set search_path = ''
as $$
declare
  v_person public.persons;
  v_source public.family_trees;
  v_tree   public.family_trees;
  v_me     public.persons;
  v_req    public.connection_requests;
begin
  if auth.uid() is null then
    raise exception 'Sign in first';
  end if;
  if exists (select 1 from public.family_trees where owner_id = auth.uid()) then
    raise exception 'You already have your own tree';
  end if;

  select * into v_person from public.persons
   where id = p_person_id and tree_id = p_tree_id
     and linked_user_id = auth.uid();
  if not found then
    raise exception 'That persona is not linked to your account';
  end if;
  select * into v_source from public.family_trees where id = p_tree_id;
  if v_source.owner_id = auth.uid() then
    raise exception 'That is already your tree';
  end if;

  insert into public.family_trees (owner_id, name)
  values (auth.uid(),
          coalesce(nullif(trim(p_tree_name), ''),
                   trim(v_person.first_name || ' ' || v_person.last_name)
                     || ' family tree'))
  returning * into v_tree;

  insert into public.tree_members (tree_id, user_id, role)
  values (v_tree.id, auth.uid(), 'owner')
  on conflict (tree_id, user_id) do nothing;

  -- My persona in my new tree, copied from the invited persona.
  insert into public.persons (
    tree_id, created_by, linked_user_id, first_name, last_name,
    maiden_name, gender, birth_date, birth_place, phone, email,
    photo_path, is_living
  ) values (
    v_tree.id, auth.uid(), auth.uid(), v_person.first_name,
    v_person.last_name, v_person.maiden_name, v_person.gender,
    v_person.birth_date, v_person.birth_place, v_person.phone,
    v_person.email, v_person.photo_path, true
  )
  returning * into v_me;

  update public.family_trees set root_person_id = v_me.id
   where id = v_tree.id
  returning * into v_tree;

  -- The connection, defined on this person: same_person between the
  -- inviter's persona and mine, already accepted by the invitation.
  insert into public.connection_requests (
    requester_id, recipient_id, requester_tree_id, requester_person_id,
    recipient_tree_id, recipient_person_id, relationship_type,
    relationship_detail, message, status,
    requester_person_name, requester_tree_name,
    recipient_person_name, recipient_tree_name
  ) values (
    v_source.owner_id, auth.uid(), v_source.id, v_person.id,
    v_tree.id, v_me.id, 'same_person', '',
    'Adopted from invitation', 'accepted',
    trim(v_person.first_name || ' ' || v_person.last_name), v_source.name,
    trim(v_me.first_name || ' ' || v_me.last_name), v_tree.name
  )
  returning * into v_req;

  insert into public.tree_connections (
    connection_request_id, tree_a_id, person_a_id,
    tree_b_id, person_b_id, relationship_type, relationship_detail,
    person_a_name, tree_a_name, person_b_name, tree_b_name
  ) values (
    v_req.id, v_source.id, v_person.id, v_tree.id, v_me.id,
    'same_person', '',
    trim(v_person.first_name || ' ' || v_person.last_name), v_source.name,
    trim(v_me.first_name || ' ' || v_me.last_name), v_tree.name
  );

  -- Mutual view access so the families merge both ways.
  insert into public.tree_members (tree_id, user_id, role, invited_by)
  values (v_source.id, auth.uid(), 'viewer', v_source.owner_id),
         (v_tree.id, v_source.owner_id, 'viewer', auth.uid())
  on conflict (tree_id, user_id) do nothing;

  return v_tree;
end;
$$;

revoke all on function public.adopt_invited_tree(uuid, uuid, text)
  from public, anon;
grant execute on function public.adopt_invited_tree(uuid, uuid, text)
  to authenticated;

-- Invitation recovery (see invitation-recovery.sql): accept a pending
-- invitation just by logging in with the invited email, and connect
-- your own tree to a shared tree where your persona is linked.
-- Pending, unexpired invitations sent to the signed-in user's email.
-- Returns a jsonb array (possibly empty). Only ever the caller's own
-- invitations: the email is read from auth.users, never passed in.
create or replace function public.my_pending_invitations()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'You must be signed in';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', i.id,
             'person_id', i.person_id,
             'person_name', i.person_name,
             'tree_id', i.tree_id,
             'tree_name', t.name,
             'inviter_name', p.display_name,
             'inviter_username', p.username::text,
             'expires_at', i.expires_at
           ) order by i.created_at)
      from public.invitations i
      join public.family_trees t on t.id = i.tree_id
      left join public.profiles p on p.id = i.inviter_id
     where i.status = 'pending'
       and i.expires_at > now()
       and i.inviter_id <> auth.uid()
       and lower(i.email::text) = (
             select lower(u.email) from auth.users u
              where u.id = auth.uid())
  ), '[]'::jsonb);
end;
$$;

-- Accept one of MY pending invitations by id, without the emailed
-- link. Validates the caller, then rotates the stored token hash to
-- a fresh token inside this same transaction and hands that token to
-- the existing accept_invitation(), so all of its checks and writes
-- (link persona, share tree, connect trees) are reused, not copied.
-- The fresh token is never returned or logged; if accepting fails,
-- the whole transaction rolls back, the rotation included, so the
-- original emailed link keeps working. The row lock (for update) is
-- held until commit, so two accepts of the same invitation cannot
-- race — the second one waits, then sees it already accepted.
create or replace function public.accept_my_invitation(
  p_invitation_id uuid
)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_inv   public.invitations;
  v_token text;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in to accept an invitation';
  end if;
  select * into v_inv from public.invitations
   where id = p_invitation_id
   for update;
  if not found then
    raise exception 'This invitation link is not valid';
  end if;
  if v_inv.status <> 'pending' then
    raise exception 'This invitation has already been %', v_inv.status;
  end if;
  if v_inv.expires_at <= now() then
    raise exception 'This invitation has expired — ask for a new one';
  end if;
  if not exists (select 1 from auth.users u
                  where u.id = auth.uid()
                    and lower(u.email) = lower(v_inv.email::text)) then
    raise exception
      'This invitation was sent to a different email — sign in with that email to accept';
  end if;
  if v_inv.inviter_id = auth.uid() then
    raise exception 'You cannot accept your own invitation';
  end if;

  -- 2 x UUIDv4 hex, same shape as create_invitation's tokens.
  v_token := replace(gen_random_uuid()::text, '-', '')
          || replace(gen_random_uuid()::text, '-', '');
  update public.invitations
     set token_hash = private.invitation_token_hash(v_token)
   where id = v_inv.id;

  return public.accept_invitation(v_token);
end;
$$;

-- Decline one of MY pending invitations by id. Same token-rotation
-- trick, reusing decline_invitation() and its checks.
create or replace function public.decline_my_invitation(
  p_invitation_id uuid
)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_inv   public.invitations;
  v_token text;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in to decline an invitation';
  end if;
  select * into v_inv from public.invitations
   where id = p_invitation_id
   for update;
  if not found then
    raise exception 'This invitation link is not valid';
  end if;
  if v_inv.status <> 'pending' then
    raise exception 'This invitation has already been %', v_inv.status;
  end if;
  if not exists (select 1 from auth.users u
                  where u.id = auth.uid()
                    and lower(u.email) = lower(v_inv.email::text)) then
    raise exception
      'This invitation was sent to a different email — sign in with that email to decline';
  end if;

  v_token := replace(gen_random_uuid()::text, '-', '')
          || replace(gen_random_uuid()::text, '-', '');
  update public.invitations
     set token_hash = private.invitation_token_hash(v_token)
   where id = v_inv.id;

  return public.decline_invitation(v_token);
end;
$$;

-- Connect MY tree to a shared tree where a persona is already linked
-- to my account (I accepted an invitation there, then created my own
-- tree, but the trees were never connected). Creates my persona in
-- my tree if I don't have one yet, makes sure both owners can view
-- each other's tree, and records the accepted same_person connection
-- anchored on my persona in each tree, so the family merges into my
-- tree (and mine into theirs). Idempotent: if the trees are already
-- connected as same_person, returns already_connected = true.
-- Returns jsonb: tree_id/person_id are MY tree and MY persona in it;
-- shared_tree_id/shared_person_id echo the shared side.
create or replace function public.connect_my_tree(
  p_tree_id uuid,
  p_person_id uuid
)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_person public.persons;
  v_source public.family_trees;
  v_mine   public.family_trees;
  v_me     public.persons;
  v_req    public.connection_requests;
begin
  if auth.uid() is null then
    raise exception 'Sign in first';
  end if;

  select * into v_person from public.persons
   where id = p_person_id and tree_id = p_tree_id
     and linked_user_id = auth.uid()
   for update;
  if not found then
    raise exception 'That persona is not linked to your account';
  end if;
  select * into v_source from public.family_trees where id = p_tree_id;
  if not found then
    raise exception 'That tree no longer exists';
  end if;
  if v_source.owner_id = auth.uid() then
    raise exception 'That is already your tree';
  end if;

  select * into v_mine from public.family_trees
   where owner_id = auth.uid();
  if not found then
    raise exception 'You do not have your own tree yet';
  end if;

  -- My persona in my tree: reuse the linked one, else copy it from
  -- the shared persona (same copy adopt_invited_tree makes).
  select * into v_me from public.persons
   where tree_id = v_mine.id and linked_user_id = auth.uid();
  if not found then
    insert into public.persons (
      tree_id, created_by, linked_user_id, first_name, last_name,
      maiden_name, gender, birth_date, birth_place, phone, email,
      photo_path, is_living
    ) values (
      v_mine.id, auth.uid(), auth.uid(), v_person.first_name,
      v_person.last_name, v_person.maiden_name, v_person.gender,
      v_person.birth_date, v_person.birth_place, v_person.phone,
      v_person.email, v_person.photo_path, true
    )
    returning * into v_me;
  end if;
  if v_mine.root_person_id is null then
    update public.family_trees set root_person_id = v_me.id
     where id = v_mine.id;
  end if;

  -- Mutual view access so the families merge both ways. Existing
  -- memberships (e.g. editor) are left untouched.
  insert into public.tree_members (tree_id, user_id, role, invited_by)
  values (v_source.id, auth.uid(), 'viewer', v_source.owner_id),
         (v_mine.id, v_source.owner_id, 'viewer', auth.uid())
  on conflict (tree_id, user_id) do nothing;

  -- Already connected as the same person between these trees?
  if exists (
    select 1 from public.tree_connections c
     where c.status = 'active' and c.relationship_type = 'same_person'
       and ((c.tree_a_id = v_source.id and c.tree_b_id = v_mine.id)
         or (c.tree_b_id = v_source.id and c.tree_a_id = v_mine.id))
  ) then
    return jsonb_build_object(
      'tree_id', v_mine.id,
      'person_id', v_me.id,
      'shared_tree_id', v_source.id,
      'shared_person_id', v_person.id,
      'connection_created', false,
      'already_connected', true
    );
  end if;

  -- The connection record: reuse a still-pending request for this
  -- pair/persona if there is one (unique index), else create it;
  -- then accept it as recipient. Going through pending -> accepted
  -- lets the guard trigger fill the recipient name snapshots.
  select * into v_req from public.connection_requests r
   where r.requester_id = v_source.owner_id
     and r.recipient_id = auth.uid()
     and r.requester_person_id = v_person.id
     and r.status = 'pending'
   for update;
  if not found then
    insert into public.connection_requests
      (requester_id, recipient_id, requester_tree_id,
       requester_person_id, relationship_type, message)
    values
      (v_source.owner_id, auth.uid(), v_source.id, v_person.id,
       'same_person', 'Connected from invitation.')
    returning * into v_req;
  end if;
  update public.connection_requests
     set status = 'accepted',
         recipient_tree_id = v_mine.id,
         recipient_person_id = v_me.id,
         relationship_type = 'same_person'
   where id = v_req.id
  returning * into v_req;

  insert into public.tree_connections (
    connection_request_id, tree_a_id, person_a_id,
    tree_b_id, person_b_id, relationship_type, relationship_detail,
    person_a_name, tree_a_name, person_b_name, tree_b_name
  ) values (
    v_req.id, v_req.requester_tree_id, v_req.requester_person_id,
    v_req.recipient_tree_id, v_req.recipient_person_id,
    'same_person', '',
    v_req.requester_person_name, v_req.requester_tree_name,
    v_req.recipient_person_name, v_req.recipient_tree_name
  );

  return jsonb_build_object(
    'tree_id', v_mine.id,
    'person_id', v_me.id,
    'shared_tree_id', v_source.id,
    'shared_person_id', v_person.id,
    'connection_created', true,
    'already_connected', false
  );
end;
$$;

revoke all on function
  public.my_pending_invitations(),
  public.accept_my_invitation(uuid),
  public.decline_my_invitation(uuid),
  public.connect_my_tree(uuid, uuid)
from public, anon;
grant execute on function
  public.my_pending_invitations(),
  public.accept_my_invitation(uuid),
  public.decline_my_invitation(uuid),
  public.connect_my_tree(uuid, uuid)
to authenticated;

-- ============================================================================
-- After running this:
--   1. Authentication -> Providers: enable Email (confirm email ON for prod).
--   2. Authentication -> URL Configuration: add your site URL + redirect URLs
--      (e.g. https://serdarselcuk.github.io/soyAgaci/ and http://localhost:*).
--   3. Project Settings -> API: copy Project URL + publishable/anon key into
--      the UI config (config.js). NEVER copy the service_role key there.
-- ============================================================================

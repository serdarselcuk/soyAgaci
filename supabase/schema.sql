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

  if p_grant_view_access then
    insert into public.tree_members (tree_id, user_id, role, invited_by)
    values (v_req.requester_tree_id, v_req.recipient_id, 'viewer', v_req.requester_id),
           (v_req.recipient_tree_id, v_req.requester_id, 'viewer', v_req.recipient_id)
    on conflict (tree_id, user_id) do nothing;
  end if;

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
-- After running this:
--   1. Authentication -> Providers: enable Email (confirm email ON for prod).
--   2. Authentication -> URL Configuration: add your site URL + redirect URLs
--      (e.g. https://serdarselcuk.github.io/soyAgaci/ and http://localhost:*).
--   3. Project Settings -> API: copy Project URL + publishable/anon key into
--      the UI config (config.js). NEVER copy the service_role key there.
-- ============================================================================

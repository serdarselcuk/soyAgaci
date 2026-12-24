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
-- Afterwards run supabase/invitation-recovery.sql so an invitee who
-- lost the link can still accept just by logging in.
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

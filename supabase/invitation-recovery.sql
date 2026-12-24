-- ============================================================================
-- Invitation recovery: accept an invitation just by logging in.
-- Run once in: Supabase Dashboard -> SQL Editor -> New query -> Run.
-- Safe to re-run. (Also folded into schema.sql for fresh installs.)
-- Requires supabase/invitations.sql + supabase/adopt-tree.sql first
-- (this file reuses their accept/decline logic).
--
-- Why: an invited person can end up with an account but never see the
-- family tree — e.g. the emailed link's ?invite=... token was lost in
-- a redirect, or the Accept banner was dismissed. The invitation row
-- is still pending, but nothing in the app ever showed it again.
-- With these functions, logging in with the invited email is enough:
-- the app asks "any pending invitations for my email?" and shows the
-- same Accept/Decline banner, no link needed.
--
-- It also covers the follow-up case: the person accepted, then made
-- their own tree, but the two trees were never connected, so the
-- family does not merge into their tree. connect_my_tree() records
-- that same_person connection (anchored on their persona in each
-- tree) and makes sure both owners can view each other's tree.
-- ============================================================================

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

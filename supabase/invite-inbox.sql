-- Invitation inbox: a signed-in user sees pending invitations sent to
-- their account email and can accept/decline without the email link.
-- Run in Supabase Dashboard -> SQL Editor. Re-runnable.

create or replace function public.list_my_invitations()
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_email text;
  v_result jsonb;
begin
  select email into v_email from auth.users where id = auth.uid();
  if v_email is null then return '[]'::jsonb; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', i.id,
           'person_name', i.person_name,
           'tree_name', t.name,
           'inviter_name', p.display_name,
           'inviter_username', p.username,
           'expires_at', i.expires_at,
           'created_at', i.created_at
         ) order by i.created_at desc), '[]'::jsonb)
    into v_result
    from public.invitations i
    join public.family_trees t on t.id = i.tree_id
    join public.profiles p on p.id = i.inviter_id
   where lower(i.email::text) = lower(v_email)
     and i.status = 'pending'
     and i.expires_at > now()
     and i.inviter_id <> auth.uid();
  return v_result;
end;
$$;

-- Accept from the inbox (same logic as accept_invitation, by id;
-- email ownership is still verified inside).
create or replace function public.accept_my_invitation(p_invitation_id uuid)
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
   where id = p_invitation_id
   for update;
  if not found then
    raise exception 'This invitation is not valid';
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

create or replace function public.decline_my_invitation(p_invitation_id uuid)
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
   where id = p_invitation_id for update;
  if not found then
    raise exception 'This invitation is not valid';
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

revoke all on function
  public.list_my_invitations(),
  public.accept_my_invitation(uuid),
  public.decline_my_invitation(uuid)
from public;
grant execute on function
  public.list_my_invitations(),
  public.accept_my_invitation(uuid),
  public.decline_my_invitation(uuid)
to authenticated;

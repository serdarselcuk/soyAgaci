-- ============================================================================
-- Connection = merged family at an anchor person.
-- Run once in: Supabase Dashboard -> SQL Editor -> New query -> Run.
-- Safe to re-run. (Also folded into schema.sql / invitations.sql.)
--
-- Accepting a connection (request or invitation) now always grants
-- BOTH owners view access to each other's tree, so each side sees
-- the other family merged into their own tree at the connected
-- person. The backfill below grants that access for connections
-- that were accepted before this change.
-- ============================================================================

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


-- Backfill mutual view access for existing active connections.
insert into public.tree_members (tree_id, user_id, role, invited_by)
select c.tree_a_id, tb.owner_id, 'viewer', ta.owner_id
  from public.tree_connections c
  join public.family_trees ta on ta.id = c.tree_a_id
  join public.family_trees tb on tb.id = c.tree_b_id
 where c.status = 'active'
union all
select c.tree_b_id, ta.owner_id, 'viewer', tb.owner_id
  from public.tree_connections c
  join public.family_trees ta on ta.id = c.tree_a_id
  join public.family_trees tb on tb.id = c.tree_b_id
 where c.status = 'active'
on conflict (tree_id, user_id) do nothing;

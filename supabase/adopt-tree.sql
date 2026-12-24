-- ============================================================================
-- Adopt the tree you were invited into.
-- Run once in: Supabase Dashboard -> SQL Editor -> New query -> Run.
-- Safe to re-run. (Also folded into schema.sql for fresh installs.)
--
-- An invited user who accepted an invitation is linked to a persona
-- in the inviter's tree but may have no tree of their own. Adopting
-- creates their own tree with themselves in it and records a
-- same_person connection anchored on that persona, so the inviter's
-- family merges into their tree (and theirs into the inviter's).
-- See also supabase/invitation-recovery.sql: accept-by-login for a
-- lost invite link, and connect_my_tree for someone who already made
-- their own tree before the connection was recorded.
-- ============================================================================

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

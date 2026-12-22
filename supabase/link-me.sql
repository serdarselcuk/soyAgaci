-- "This is me": link a login account to exactly one person in its tree.
-- Run once in: Supabase Dashboard -> SQL Editor -> New query -> Run
--
-- persons.linked_user_id already exists; this adds:
--   1. a unique partial index: one linked person per (tree, user)
--   2. set_my_persona(tree, person): atomic clear-previous + set-new,
--      owner-only. The UI falls back to plain updates (allowed by the
--      existing persons_update RLS policy for tree editors/owners) until
--      this migration is run, so it is safe to deploy UI first.

-- If a tree somehow has the same user linked to several people, keep the
-- earliest-created link and clear the rest so the index can be created.
update public.persons p
   set linked_user_id = null
 where p.linked_user_id is not null
   and exists (
     select 1 from public.persons q
      where q.tree_id = p.tree_id
        and q.linked_user_id = p.linked_user_id
        and (q.created_at, q.id) < (p.created_at, p.id)
   );

create unique index if not exists persons_one_linked_user_per_tree_idx
  on public.persons (tree_id, linked_user_id)
  where linked_user_id is not null;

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

revoke all on function public.set_my_persona(uuid, uuid) from public;
grant execute on function public.set_my_persona(uuid, uuid) to authenticated;

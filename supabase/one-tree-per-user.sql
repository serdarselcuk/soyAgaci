-- One family tree per user.
-- Run this once in: Supabase Dashboard -> SQL Editor -> New query -> Run
--
-- NOTE: creating the unique index will FAIL if any user already owns more
-- than one tree. Delete the extra trees first (keep the one you want),
-- then run this again. Trees shared with you (tree_members) are unaffected:
-- the rule is one OWNED tree per user.

create unique index if not exists family_trees_one_per_owner_idx
  on public.family_trees (owner_id);

-- Same signature as before; a second create now raises a friendly error
-- instead of silently making another tree.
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
  v_tree      public.family_trees;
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

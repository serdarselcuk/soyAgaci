-- ============================================================================
-- Closest-account approval: extends private.person_approver so that when
-- someone with an account is STRICTLY CLOSER (family-graph distance:
-- parent/child/spouse = 1 step) to a person than the editor, that closest
-- account holder must approve the edit. Ties and editor-closest edit
-- directly. Example: Serdar edits his maternal grandfather; his mother
-- (distance 1) approves, not Serdar (distance 2). Editing his father is a
-- 1-1 tie, so it applies directly.
-- Run once in: Supabase Dashboard -> SQL Editor -> New query -> Run
-- Requires change-requests.sql (guard triggers + create_change_request
-- already call private.person_approver, so they pick this up unchanged).
-- Client mirror: editing.js closestApprover().
-- ============================================================================

create or replace function private.person_approver(
  p_tree_id uuid, p_person_id uuid, p_exclude uuid
)
returns uuid
language sql stable security definer set search_path = ''
as $$
  with recursive edges(a, b) as (
    select parent_id, child_id from public.parent_child where tree_id = p_tree_id
    union select child_id, parent_id from public.parent_child where tree_id = p_tree_id
    union select person_a_id, person_b_id from public.partnerships where tree_id = p_tree_id
    union select person_b_id, person_a_id from public.partnerships where tree_id = p_tree_id
  ),
  walk(id, dist) as (
    select p_person_id, 0
    union
    select e.b, w.dist + 1
      from walk w join edges e on e.a = w.id
     where w.dist < 12
  ),
  nearest as (
    select p.linked_user_id as user_id, min(w.dist) as dist
      from walk w
      join public.persons p on p.id = w.id and p.tree_id = p_tree_id
     where p.linked_user_id is not null
     group by p.linked_user_id
  ),
  editor as (
    select coalesce((select dist from nearest where user_id = p_exclude),
                    2147483647) as dist
  )
  select coalesce(
    -- Closest account holder strictly closer than the editor.
    (select n.user_id from nearest n, editor e
      where n.user_id <> p_exclude and n.dist < e.dist
      order by n.dist, n.user_id
      limit 1),
    -- Fallback (previous rule): owner of a tree connected to this persona.
    (select t.owner_id
       from public.tree_connections c
       join public.family_trees t
         on t.id = case when c.tree_a_id = p_tree_id
                        then c.tree_b_id else c.tree_a_id end
      where c.status = 'active'
        and ((c.tree_a_id = p_tree_id and c.person_a_id = p_person_id)
          or (c.tree_b_id = p_tree_id and c.person_b_id = p_person_id))
        and t.owner_id <> p_exclude
        -- Only when the editor is not already among the closest:
        and not exists (select 1 from nearest n, editor e
                         where n.user_id = p_exclude and n.dist <= 1)
      order by t.owner_id
      limit 1)
  );
$$;

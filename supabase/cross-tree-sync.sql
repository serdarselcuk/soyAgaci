-- ============================================================================
-- Cross-tree sync for same-person copies (merging rules, part 2).
-- Prepared 2026-12-26, NOT yet run. Run once in:
--   Supabase Dashboard -> SQL Editor -> New query -> Run
-- Run AFTER closest-approver.sql (order between the two does not actually
-- matter; they touch different objects).
--
-- What it does: when a person who is connected to another tree as
-- 'same_person' (active tree_connections row) is edited -- directly by
-- the closest account holder, or via an approved change request -- only
-- the fields that actually changed are copied to the counterpart copy in
-- the connected tree. Fields the editor did not touch keep the other
-- tree's values, so a stale copy never overwrites fresher data.
--
-- Deliberately NOT synced in v1:
--   phone, email, notes  (sensitive; each tree keeps its own)
--   photo_path           (storage path belongs to the source tree's folder)
--   linked_user_id       (account link is per-tree)
--   deletes and relationship changes (parent/child/spouse links stay
--   governed by the existing change-request flow)
-- ============================================================================

create or replace function private.sync_same_person()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_prev_sync   text := coalesce(
    current_setting('app.syncing_same_person', true), '');
  v_prev_apply  text := coalesce(
    current_setting('app.applying_change_request', true), '');
begin
  -- Recursion guard: the counterpart update below fires this trigger too.
  if v_prev_sync = 'on' then
    return new;
  end if;

  -- Nothing syncable changed.
  if (old.first_name, old.last_name, old.maiden_name, old.gender,
      old.birth_date, old.birth_place, old.death_date, old.death_place,
      old.is_living, old.generation)
     is not distinct from
     (new.first_name, new.last_name, new.maiden_name, new.gender,
      new.birth_date, new.birth_place, new.death_date, new.death_place,
      new.is_living, new.generation) then
    return new;
  end if;

  -- The source update already passed the closest-approver guard (or was
  -- applied by approve_change_request), so the mirror write is allowed
  -- past persons_guard_shared; restore both flags afterwards so the rest
  -- of the transaction keeps its original protections.
  perform set_config('app.syncing_same_person', 'on', true);
  perform set_config('app.applying_change_request', 'on', true);

  update public.persons p set
    first_name  = case when old.first_name  is distinct from new.first_name
                    then new.first_name  else p.first_name  end,
    last_name   = case when old.last_name   is distinct from new.last_name
                    then new.last_name   else p.last_name   end,
    maiden_name = case when old.maiden_name is distinct from new.maiden_name
                    then new.maiden_name else p.maiden_name end,
    gender      = case when old.gender      is distinct from new.gender
                    then new.gender      else p.gender      end,
    birth_date  = case when old.birth_date  is distinct from new.birth_date
                    then new.birth_date  else p.birth_date  end,
    birth_place = case when old.birth_place is distinct from new.birth_place
                    then new.birth_place else p.birth_place end,
    death_date  = case when old.death_date  is distinct from new.death_date
                    then new.death_date  else p.death_date  end,
    death_place = case when old.death_place is distinct from new.death_place
                    then new.death_place else p.death_place end,
    is_living   = case when old.is_living   is distinct from new.is_living
                    then new.is_living   else p.is_living   end,
    generation  = case when old.generation  is distinct from new.generation
                    then new.generation  else p.generation  end
  from (
    select case when c.tree_a_id = new.tree_id
                then c.person_b_id else c.person_a_id end as counterpart_id,
           case when c.tree_a_id = new.tree_id
                then c.tree_b_id else c.tree_a_id end as counterpart_tree
      from public.tree_connections c
     where c.status = 'active'
       and c.relationship_type = 'same_person'
       and ((c.tree_a_id = new.tree_id and c.person_a_id = new.id)
         or (c.tree_b_id = new.tree_id and c.person_b_id = new.id))
  ) cp
  where p.id = cp.counterpart_id
    and p.tree_id = cp.counterpart_tree;

  perform set_config('app.syncing_same_person', v_prev_sync, true);
  perform set_config('app.applying_change_request', v_prev_apply, true);
  return new;
end;
$$;

drop trigger if exists persons_sync_same_person on public.persons;
create trigger persons_sync_same_person
  after update on public.persons
  for each row execute function private.sync_same_person();

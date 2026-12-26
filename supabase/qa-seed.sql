-- QA seed: fake 3-generation family for invite/merge testing.
-- QA PROJECT ONLY — never run on production.
-- Prerequisite: sign up once in the QA app (?env=qa) with
-- dev.s.seljuk+qa1@gmail.com / username qa_serdar, then run this.
-- Re-running resets the QA tree to the same starting state.

do $$
declare
  v_me uuid := (select id from public.profiles where username = 'qa_serdar');
  v_tree uuid;
  v_gf uuid; v_gm uuid; v_mom uuid; v_dad uuid; v_me_p uuid; v_uncle uuid;
begin
  if v_me is null then
    raise exception 'Sign up as qa_serdar in the QA app first';
  end if;

  -- Reset: drop existing QA tree(s) owned by qa_serdar (cascades persons)
  delete from public.family_trees where owner_id = v_me;
  delete from public.invitations where inviter_id = v_me;
  delete from public.connection_requests
   where requester_id = v_me or recipient_id = v_me;

  insert into public.family_trees (owner_id, name)
  values (v_me, 'QA Test Family') returning id into v_tree;
  insert into public.tree_members (tree_id, user_id, role)
  values (v_tree, v_me, v_me, 'owner') on conflict do nothing;

  insert into public.persons (tree_id, created_by, first_name, last_name, gender, birth_date, is_living)
  values (v_tree, v_me, 'QA', 'Grandfather', 'male', '1940-01-01', false) returning id into v_gf;
  insert into public.persons (tree_id, created_by, first_name, last_name, gender, birth_date, is_living)
  values (v_tree, v_me, 'QA', 'Grandmother', 'female', '1945-01-01', false) returning id into v_gm;
  insert into public.persons (tree_id, created_by, first_name, last_name, gender, birth_date, is_living)
  values (v_tree, v_me, 'QA', 'Mother', 'female', '1970-01-01', true) returning id into v_mom;
  insert into public.persons (tree_id, created_by, first_name, last_name, gender, birth_date, is_living)
  values (v_tree, v_me, 'QA', 'Uncle', 'male', '1968-01-01', true) returning id into v_uncle;
  insert into public.persons (tree_id, created_by, first_name, last_name, gender, birth_date, is_living)
  values (v_tree, v_me, 'QA', 'Father', 'male', '1969-01-01', true) returning id into v_dad;
  insert into public.persons (tree_id, created_by, first_name, last_name, gender, birth_date, is_living, linked_user_id)
  values (v_tree, v_me, 'QA', 'Serdar', 'male', '1995-01-01', true, v_me) returning id into v_me_p;

  insert into public.partnerships (tree_id, person_a_id, person_b_id) values
    (v_tree, v_gf, v_gm), (v_tree, v_mom, v_dad);
  insert into public.parent_child (tree_id, parent_id, child_id) values
    (v_tree, v_gf, v_mom), (v_tree, v_gm, v_mom),
    (v_tree, v_gf, v_uncle), (v_tree, v_gm, v_uncle),
    (v_tree, v_mom, v_me_p), (v_tree, v_dad, v_me_p);

  raise notice 'QA tree seeded: %', v_tree;
end $$;

-- Test checklist:
-- 1. Invite QA Mother -> dev.s.seljuk+qa2@gmail.com
--    Expect: signup tab, email prefilled, forced password set, accept,
--    adopted tree, same-person link.
-- 2. As qa_serdar edit QA Grandfather -> closest popup (mother approves).
-- 3. As mother approve -> change syncs to both trees.
-- 4. Edit QA Father as qa_serdar -> tie, applies directly.
-- Reset anytime by re-running this file.

-- ============================================================================
-- Change-approval requests: editing a persona that is shared with another
-- user (linked to their account, or connected to their tree) must not apply
-- directly — it becomes a request that user approves or rejects.
-- Run once in: Supabase Dashboard -> SQL Editor -> New query -> Run
-- (Also folded into schema.sql for fresh installs.)
--
-- Approval applies the change in the REQUESTER's tree only (v1). The
-- approver's own copy of the person is not auto-synced.
-- ============================================================================

create table if not exists public.change_requests (
  id            uuid primary key default gen_random_uuid(),
  requester_id  uuid not null references public.profiles (id) on delete cascade,
  approver_id   uuid not null references public.profiles (id) on delete cascade,
  tree_id       uuid not null references public.family_trees (id) on delete cascade,
  -- No FK on person_id: an approved delete_person removes the person, and
  -- the request row (with its name snapshot) must survive as the record.
  person_id     uuid not null,
  person_name   text not null default '',
  change_type   text not null
                  check (change_type in
                    ('update_person', 'set_photo', 'remove_photo',
                     'add_parent', 'remove_parent',
                     'add_child', 'remove_child',
                     'add_spouse', 'remove_spouse', 'delete_person')),
  payload       jsonb not null default '{}'::jsonb,
  summary       text not null default '',
  status        text not null default 'pending'
                  check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  decided_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (requester_id <> approver_id)
);

create index if not exists change_requests_approver_idx
  on public.change_requests (approver_id, status);
create index if not exists change_requests_requester_idx
  on public.change_requests (requester_id, status);

drop trigger if exists change_requests_set_updated_at on public.change_requests;
create trigger change_requests_set_updated_at
  before update on public.change_requests
  for each row execute function private.set_updated_at();

-- Who must approve edits to this persona (excluding p_exclude, usually the
-- editor)? Linked account wins; otherwise the owner of a tree connected
-- to this persona. Null = purely local, edit directly.
create or replace function private.person_approver(
  p_tree_id uuid, p_person_id uuid, p_exclude uuid
)
returns uuid
language sql stable security definer set search_path = ''
as $$
  select coalesce(
    (select p.linked_user_id
       from public.persons p
      where p.id = p_person_id and p.tree_id = p_tree_id
        and p.linked_user_id is not null
        and p.linked_user_id <> p_exclude),
    (select t.owner_id
       from public.tree_connections c
       join public.family_trees t
         on t.id = case when c.tree_a_id = p_tree_id
                        then c.tree_b_id else c.tree_a_id end
      where c.status = 'active'
        and ((c.tree_a_id = p_tree_id and c.person_a_id = p_person_id)
          or (c.tree_b_id = p_tree_id and c.person_b_id = p_person_id))
        and t.owner_id <> p_exclude
      order by t.owner_id
      limit 1)
  );
$$;

-- ----------------------------------------------------------------------------
-- Guard triggers: even via the API directly, a shared persona cannot be
-- edited/deleted, nor its relationships changed, except by the approver
-- themself or inside approve_change_request (which sets a local flag).
-- ----------------------------------------------------------------------------

create or replace function private.guard_shared_person()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_approver uuid;
begin
  if auth.uid() is null
     or coalesce(current_setting('app.applying_change_request', true), '') = 'on' then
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

drop trigger if exists persons_guard_shared on public.persons;
create trigger persons_guard_shared
  before update or delete on public.persons
  for each row execute function private.guard_shared_person();

create or replace function private.guard_shared_relationship()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_row   jsonb := to_jsonb(coalesce(new, old));
  v_tree  uuid  := (v_row ->> 'tree_id')::uuid;
  v_ids   uuid[];
  v_id    uuid;
begin
  if auth.uid() is null
     or coalesce(current_setting('app.applying_change_request', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  if tg_table_name = 'parent_child' then
    v_ids := array[(v_row ->> 'parent_id')::uuid,
                   (v_row ->> 'child_id')::uuid];
  else
    v_ids := array[(v_row ->> 'person_a_id')::uuid,
                   (v_row ->> 'person_b_id')::uuid];
  end if;
  foreach v_id in array v_ids loop
    if private.person_approver(v_tree, v_id, auth.uid()) is not null then
      raise exception
        'This relationship involves a person connected to another user — send a change request for their approval instead';
    end if;
  end loop;
  return coalesce(new, old);
end;
$$;

drop trigger if exists parent_child_guard_shared on public.parent_child;
create trigger parent_child_guard_shared
  before insert or update or delete on public.parent_child
  for each row execute function private.guard_shared_relationship();

drop trigger if exists partnerships_guard_shared on public.partnerships;
create trigger partnerships_guard_shared
  before insert or update or delete on public.partnerships
  for each row execute function private.guard_shared_relationship();

-- ----------------------------------------------------------------------------
-- RPCs
-- ----------------------------------------------------------------------------

-- Create a change request. The approver and the human-readable summary
-- are derived server-side (client values are never trusted for either).
create or replace function public.create_change_request(
  p_tree_id uuid,
  p_person_id uuid,
  p_change_type text,
  p_payload jsonb default '{}'::jsonb
)
returns public.change_requests
language plpgsql security definer set search_path = ''
as $$
declare
  v_person   public.persons;
  v_approver uuid;
  v_payload  jsonb := coalesce(p_payload, '{}'::jsonb);
  v_fields   jsonb;
  v_key      text;
  v_related  public.persons;
  v_summary  text;
  v_username text;
  v_req      public.change_requests;
  v_parent   uuid;
  v_child    uuid;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in';
  end if;
  if not private.is_tree_owner(p_tree_id) then
    raise exception 'You can only request changes in your own tree';
  end if;
  select * into v_person from public.persons
   where id = p_person_id and tree_id = p_tree_id;
  if not found then
    raise exception 'Person not found in your tree';
  end if;
  v_approver := private.person_approver(p_tree_id, p_person_id, auth.uid());
  if v_approver is null and p_change_type = 'delete_person' then
    -- Deleting also unlinks parents/children/spouses; if any of them is
    -- shared, that user approves the deletion.
    select private.person_approver(p_tree_id, rel_id, auth.uid())
      into v_approver
      from (
        select parent_id as rel_id from public.parent_child
         where tree_id = p_tree_id and child_id = p_person_id
        union
        select child_id from public.parent_child
         where tree_id = p_tree_id and parent_id = p_person_id
        union
        select case when person_a_id = p_person_id
                    then person_b_id else person_a_id end
          from public.partnerships
         where tree_id = p_tree_id
           and p_person_id in (person_a_id, person_b_id)
      ) rels
     where private.person_approver(p_tree_id, rel_id, auth.uid()) is not null
     limit 1;
  end if;
  if v_approver is null then
    raise exception 'This person is not shared with another user — edit directly';
  end if;
  select username::text into v_username
    from public.profiles where id = auth.uid();

  -- Validate + normalise the payload per change type.
  if p_change_type = 'update_person' then
    v_fields := v_payload -> 'fields';
    if v_fields is null or jsonb_typeof(v_fields) <> 'object'
       or v_fields = '{}'::jsonb then
      raise exception 'No changes supplied';
    end if;
    for v_key in select jsonb_object_keys(v_fields) loop
      if v_key not in ('first_name', 'last_name', 'maiden_name', 'gender',
                       'birth_date', 'birth_place', 'death_date',
                       'death_place', 'is_living', 'phone', 'email',
                       'notes', 'generation') then
        raise exception 'Field % cannot be edited this way', v_key;
      end if;
    end loop;
    if v_fields ? 'first_name'
       and coalesce(trim(v_fields ->> 'first_name'), '') = '' then
      raise exception 'First name cannot be empty';
    end if;
    if v_fields ? 'generation' and v_fields ->> 'generation' is not null
       and v_fields ->> 'generation' !~ '^[0-9]{1,2}$' then
      raise exception 'Generation must be a whole number between 1 and 99';
    end if;
    if v_fields ? 'is_living'
       and jsonb_typeof(v_fields -> 'is_living') <> 'boolean' then
      raise exception 'Living status must be true or false';
    end if;
    if v_fields ? 'gender' and v_fields ->> 'gender' is not null
       and v_fields ->> 'gender' not in ('female', 'male', 'other', 'unknown') then
      raise exception 'Gender is not a valid choice';
    end if;
    begin
      perform (v_fields ->> 'birth_date')::date;
      perform (v_fields ->> 'death_date')::date;
    exception when others then
      raise exception 'Dates must be valid calendar dates';
    end;
    if coalesce((v_fields ->> 'death_date')::date, v_person.death_date)
         < coalesce((v_fields ->> 'birth_date')::date, v_person.birth_date) then
      raise exception 'Death date cannot be before birth date';
    end if;
    if coalesce((v_fields ->> 'is_living')::boolean, v_person.is_living)
       and coalesce((v_fields ->> 'death_date')::date, v_person.death_date)
             is not null then
      raise exception 'A living person cannot have a death date';
    end if;
    v_payload := jsonb_build_object('fields', v_fields);
    select 'Edit ' || trim(v_person.first_name || ' ' || v_person.last_name)
           || ' in @' || v_username || '''s tree: '
           || string_agg(
                replace(k, '_', ' ') || ' → ' ||
                coalesce(v_fields ->> k, '(blank)'), ', ' order by k)
      into v_summary
      from jsonb_object_keys(v_fields) as k;

  elsif p_change_type = 'set_photo' then
    if coalesce(v_payload ->> 'photo_path', '') not like
         p_tree_id::text || '/' || p_person_id::text || '/%'
       or position('..' in (v_payload ->> 'photo_path')) > 0 then
      raise exception 'Photo path must be inside this person''s folder';
    end if;
    v_payload := jsonb_build_object(
      'photo_path', v_payload ->> 'photo_path');
    v_summary := 'Change the photo of '
      || trim(v_person.first_name || ' ' || v_person.last_name)
      || ' in @' || v_username || '''s tree';

  elsif p_change_type in ('remove_photo', 'delete_person') then
    if p_change_type = 'delete_person'
       and v_person.linked_user_id = auth.uid() then
      raise exception 'This is you — link your account to someone else before deleting';
    end if;
    v_payload := '{}'::jsonb;
    v_summary := case p_change_type
      when 'remove_photo' then 'Remove the photo of '
      else 'Delete ' end
      || trim(v_person.first_name || ' ' || v_person.last_name)
      || ' in @' || v_username || '''s tree'
      || case when p_change_type = 'delete_person'
              then ' (and their relationship links)' else '' end;

  elsif p_change_type in ('add_parent', 'remove_parent', 'add_child',
                          'remove_child', 'add_spouse', 'remove_spouse') then
    select * into v_related from public.persons
     where id = private.try_uuid(v_payload ->> 'related_person_id')
       and tree_id = p_tree_id;
    if not found then
      raise exception 'Related person not found in your tree';
    end if;
    if v_related.id = p_person_id then
      raise exception 'A person cannot be related to themself';
    end if;
    if p_change_type in ('add_parent', 'remove_parent') then
      v_parent := v_related.id; v_child := p_person_id;
    elsif p_change_type in ('add_child', 'remove_child') then
      v_parent := p_person_id; v_child := v_related.id;
    end if;
    if p_change_type like 'add_%' and p_change_type <> 'add_spouse' then
      if exists (select 1 from public.parent_child
                  where tree_id = p_tree_id and parent_id = v_parent
                    and child_id = v_child) then
        raise exception 'That parent/child link already exists';
      end if;
      if exists (
        with recursive ancestors as (
          select parent_id from public.parent_child
           where tree_id = p_tree_id and child_id = v_parent
          union
          select pc.parent_id from public.parent_child pc
            join ancestors a on pc.child_id = a.parent_id
           where pc.tree_id = p_tree_id
        ) select 1 from ancestors where parent_id = v_child
      ) then
        raise exception 'That would create a cycle in the family tree';
      end if;
    end if;
    if p_change_type like 'remove_%' and p_change_type <> 'remove_spouse'
       and not exists (select 1 from public.parent_child
                        where tree_id = p_tree_id and parent_id = v_parent
                          and child_id = v_child) then
      raise exception 'That parent/child link does not exist';
    end if;
    if p_change_type = 'add_spouse' and exists (
      select 1 from public.partnerships
       where tree_id = p_tree_id
         and person_a_id = least(p_person_id, v_related.id)
         and person_b_id = greatest(p_person_id, v_related.id)) then
      raise exception 'That partnership already exists';
    end if;
    if p_change_type = 'remove_spouse' and not exists (
      select 1 from public.partnerships
       where tree_id = p_tree_id
         and person_a_id = least(p_person_id, v_related.id)
         and person_b_id = greatest(p_person_id, v_related.id)) then
      raise exception 'That partnership does not exist';
    end if;
    v_payload := jsonb_build_object(
      'related_person_id', v_related.id,
      'related_person_name',
        trim(v_related.first_name || ' ' || v_related.last_name));
    v_summary := case p_change_type
        when 'add_parent'    then 'Add '
        when 'remove_parent' then 'Remove '
        when 'add_child'     then 'Add '
        when 'remove_child'  then 'Remove '
        when 'add_spouse'    then 'Add '
        else 'Remove ' end
      || trim(v_related.first_name || ' ' || v_related.last_name)
      || case p_change_type
           when 'add_parent'    then ' as a parent of '
           when 'remove_parent' then ' as a parent of '
           when 'add_child'     then ' as a child of '
           when 'remove_child'  then ' as a child of '
           when 'add_spouse'    then ' as spouse/partner of '
           else ' as spouse/partner of ' end
      || trim(v_person.first_name || ' ' || v_person.last_name)
      || ' in @' || v_username || '''s tree';
  else
    raise exception 'Unknown change type %', p_change_type;
  end if;

  insert into public.change_requests
    (requester_id, approver_id, tree_id, person_id, person_name,
     change_type, payload, summary)
  values
    (auth.uid(), v_approver, p_tree_id, p_person_id,
     trim(v_person.first_name || ' ' || v_person.last_name),
     p_change_type, v_payload, v_summary)
  returning * into v_req;
  return v_req;
end;
$$;

-- Approve: only the approver, applies the payload in the requester's
-- tree atomically, then marks the request approved.
create or replace function public.approve_change_request(p_request_id uuid)
returns public.change_requests
language plpgsql security definer set search_path = ''
as $$
declare
  v_req     public.change_requests;
  v_fields  jsonb;
  v_related uuid;
  v_parent  uuid;
  v_child   uuid;
begin
  select * into v_req from public.change_requests
   where id = p_request_id for update;
  if not found then
    raise exception 'Change request not found';
  end if;
  if v_req.approver_id <> auth.uid() then
    raise exception 'Only the approver can approve this request';
  end if;
  if v_req.status <> 'pending' then
    raise exception 'This change request has already been decided';
  end if;

  -- Let the guard triggers know this write is the approved change.
  perform set_config('app.applying_change_request', 'on', true);

  if v_req.change_type = 'update_person' then
    v_fields := v_req.payload -> 'fields';
    update public.persons set
      first_name  = case when v_fields ? 'first_name'
                      then trim(v_fields ->> 'first_name') else first_name end,
      last_name   = case when v_fields ? 'last_name'
                      then coalesce(v_fields ->> 'last_name', '') else last_name end,
      maiden_name = case when v_fields ? 'maiden_name'
                      then coalesce(v_fields ->> 'maiden_name', '') else maiden_name end,
      gender      = case when v_fields ? 'gender'
                      then v_fields ->> 'gender' else gender end,
      birth_date  = case when v_fields ? 'birth_date'
                      then (v_fields ->> 'birth_date')::date else birth_date end,
      birth_place = case when v_fields ? 'birth_place'
                      then coalesce(v_fields ->> 'birth_place', '') else birth_place end,
      death_date  = case when v_fields ? 'death_date'
                      then (v_fields ->> 'death_date')::date else death_date end,
      death_place = case when v_fields ? 'death_place'
                      then coalesce(v_fields ->> 'death_place', '') else death_place end,
      is_living   = case when v_fields ? 'is_living'
                      then (v_fields ->> 'is_living')::boolean else is_living end,
      phone       = case when v_fields ? 'phone'
                      then coalesce(v_fields ->> 'phone', '') else phone end,
      email       = case when v_fields ? 'email'
                      then coalesce(v_fields ->> 'email', '') else email end,
      notes       = case when v_fields ? 'notes'
                      then coalesce(v_fields ->> 'notes', '') else notes end,
      generation  = case when v_fields ? 'generation'
                      then (v_fields ->> 'generation')::integer else generation end
     where id = v_req.person_id and tree_id = v_req.tree_id;
    if not found then
      raise exception 'That person no longer exists in the tree';
    end if;

  elsif v_req.change_type = 'set_photo' then
    update public.persons
       set photo_path = v_req.payload ->> 'photo_path'
     where id = v_req.person_id and tree_id = v_req.tree_id;
    if not found then
      raise exception 'That person no longer exists in the tree';
    end if;

  elsif v_req.change_type = 'remove_photo' then
    update public.persons set photo_path = null
     where id = v_req.person_id and tree_id = v_req.tree_id;

  elsif v_req.change_type in ('add_parent', 'remove_parent',
                              'add_child', 'remove_child') then
    v_related := (v_req.payload ->> 'related_person_id')::uuid;
    if v_req.change_type in ('add_parent', 'remove_parent') then
      v_parent := v_related; v_child := v_req.person_id;
    else
      v_parent := v_req.person_id; v_child := v_related;
    end if;
    if v_req.change_type like 'add_%' then
      insert into public.parent_child
        (tree_id, parent_id, child_id, created_by)
      values (v_req.tree_id, v_parent, v_child, v_req.requester_id)
      on conflict (tree_id, parent_id, child_id) do nothing;
    else
      delete from public.parent_child
       where tree_id = v_req.tree_id
         and parent_id = v_parent and child_id = v_child;
    end if;

  elsif v_req.change_type in ('add_spouse', 'remove_spouse') then
    v_related := (v_req.payload ->> 'related_person_id')::uuid;
    if v_req.change_type = 'add_spouse' then
      insert into public.partnerships
        (tree_id, person_a_id, person_b_id, created_by)
      values (v_req.tree_id,
              least(v_req.person_id, v_related),
              greatest(v_req.person_id, v_related),
              v_req.requester_id)
      on conflict (tree_id, person_a_id, person_b_id) do nothing;
    else
      delete from public.partnerships
       where tree_id = v_req.tree_id
         and person_a_id = least(v_req.person_id, v_related)
         and person_b_id = greatest(v_req.person_id, v_related);
    end if;

  elsif v_req.change_type = 'delete_person' then
    if exists (select 1 from public.persons
                where id = v_req.person_id and tree_id = v_req.tree_id
                  and linked_user_id = v_req.requester_id) then
      raise exception 'That person is the requester themself — they must unlink first';
    end if;
    delete from public.persons
     where id = v_req.person_id and tree_id = v_req.tree_id;
  end if;

  update public.change_requests
     set status = 'approved', decided_at = now()
   where id = p_request_id
  returning * into v_req;
  return v_req;
end;
$$;

create or replace function public.reject_change_request(p_request_id uuid)
returns public.change_requests
language plpgsql security definer set search_path = ''
as $$
declare
  v_req public.change_requests;
begin
  update public.change_requests
     set status = 'rejected', decided_at = now()
   where id = p_request_id and approver_id = auth.uid()
     and status = 'pending'
  returning * into v_req;
  if not found then
    raise exception 'Change request not found, not yours to reject, or already decided';
  end if;
  return v_req;
end;
$$;

create or replace function public.cancel_change_request(p_request_id uuid)
returns public.change_requests
language plpgsql security definer set search_path = ''
as $$
declare
  v_req public.change_requests;
begin
  update public.change_requests
     set status = 'cancelled', decided_at = now()
   where id = p_request_id and requester_id = auth.uid()
     and status = 'pending'
  returning * into v_req;
  if not found then
    raise exception 'Change request not found, not yours to cancel, or already decided';
  end if;
  return v_req;
end;
$$;

revoke all on function
  public.create_change_request(uuid, uuid, text, jsonb),
  public.approve_change_request(uuid),
  public.reject_change_request(uuid),
  public.cancel_change_request(uuid)
from public;
grant execute on function
  public.create_change_request(uuid, uuid, text, jsonb),
  public.approve_change_request(uuid),
  public.reject_change_request(uuid),
  public.cancel_change_request(uuid)
to authenticated;

-- ----------------------------------------------------------------------------
-- RLS: parties can read; all writes go through the RPCs above (so the
-- approver and summary can never be forged by the client).
-- ----------------------------------------------------------------------------

alter table public.change_requests enable row level security;
revoke all on public.change_requests from anon;
grant select on public.change_requests to authenticated;

drop policy if exists change_requests_select on public.change_requests;
create policy change_requests_select on public.change_requests
  for select to authenticated
  using (requester_id = auth.uid() or approver_id = auth.uid());

-- The two sides of a change request can see each other's username/name.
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
  );
$$;

-- Photo preview for the approver: while a set_photo request is pending,
-- its approver may read exactly the uploaded object (nothing else in the
-- requester's tree).
drop policy if exists person_photos_change_request_select on storage.objects;
create policy person_photos_change_request_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'person-photos'
    and exists (
      select 1 from public.change_requests c
       where c.approver_id = auth.uid()
         and c.status = 'pending'
         and c.change_type = 'set_photo'
         and c.payload ->> 'photo_path' = storage.objects.name
    )
  );

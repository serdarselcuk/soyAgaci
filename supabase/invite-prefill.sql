-- Invite landing prefill: preview returns invited email + has_account
-- so the app can prefill the form and open the right tab.
-- Run once in Supabase SQL Editor.

create or replace function public.get_invitation_preview(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_inv public.invitations;
  v_status text;
begin
  if coalesce(trim(p_token), '') = '' then
    return jsonb_build_object('found', false);
  end if;
  select * into v_inv from public.invitations
   where token_hash = private.invitation_token_hash(trim(p_token));
  if not found then
    return jsonb_build_object('found', false);
  end if;
  v_status := case when v_inv.status = 'pending'
                        and v_inv.expires_at <= now()
                   then 'expired' else v_inv.status end;
  return jsonb_build_object(
    'found', true,
    'status', v_status,
    'person_name', v_inv.person_name,
    'tree_name', (select t.name from public.family_trees t
                   where t.id = v_inv.tree_id),
    'inviter_name', (select p.display_name from public.profiles p
                      where p.id = v_inv.inviter_id),
    'inviter_username', (select p.username::text from public.profiles p
                          where p.id = v_inv.inviter_id),
    'expires_at', v_inv.expires_at,
    -- The token holder received this at the invited address, so echoing
    -- it back to prefill the login/signup form leaks nothing new.
    'email', v_inv.email::text,
    'has_account', exists (
      select 1 from auth.users u
       where lower(u.email) = lower(v_inv.email::text))
  );
end;
$$;

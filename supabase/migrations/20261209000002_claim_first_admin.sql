-- Accounts created before the init migration ran never passed through the on_auth_user_created trigger,
-- so a project could end up with users but no members and no way in. While the team is still empty,
-- the signed-in user may claim admin: the same "first account becomes admin" rule as the trigger.
create or replace function public.claim_first_admin()
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_email text;
begin
  if auth.uid() is null then
    return false;
  end if;
  -- Serialise concurrent claims so two users can't both become the first admin.
  lock table public.members in exclusive mode;
  if exists (select 1 from public.members) then
    return false;
  end if;
  select email into v_email from auth.users where id = auth.uid();
  insert into public.members (user_id, email, role) values (auth.uid(), lower(v_email), 'admin');
  return true;
end;
$$;

revoke execute on function public.claim_first_admin() from public, anon;
grant execute on function public.claim_first_admin() to authenticated;

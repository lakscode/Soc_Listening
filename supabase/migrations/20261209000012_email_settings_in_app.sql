-- Microsoft 365 email can be set up in the app (Settings > Email) instead of with `supabase secrets set`.
-- Tenant ID, client ID and sender mailbox are plain settings; the client secret is stored encrypted in
-- Supabase Vault and is never returned to the browser. Function secrets (M365_*), when set, take precedence.

alter table public.app_settings
  add column m365_tenant_id text not null default '' check (m365_tenant_id = '' or m365_tenant_id ~* '^[0-9a-f-]{36}$|^[a-z0-9.-]+\.[a-z]{2,}$'),
  add column m365_client_id text not null default '' check (m365_client_id = '' or m365_client_id ~* '^[0-9a-f-]{36}$'),
  add column m365_sender    text not null default '' check (m365_sender = '' or m365_sender ~* '^[^@\s]+@[^@\s]+\.[a-z]{2,}$');

-- Admins save the settings; a blank p_client_secret keeps the stored one.
create or replace function public.save_email_settings(
  p_tenant_id text, p_client_id text, p_sender text, p_client_secret text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_secret text := nullif(trim(coalesce(p_client_secret, '')), '');
  v_email text;
begin
  if not public.is_admin() then
    raise exception 'Only admins can change email settings' using errcode = '42501';
  end if;
  update public.app_settings set
    m365_tenant_id = trim(coalesce(p_tenant_id, '')),
    m365_client_id = trim(coalesce(p_client_id, '')),
    m365_sender    = lower(trim(coalesce(p_sender, ''))),
    updated_at     = now()
  where id = 1;
  if v_secret is not null then
    if char_length(v_secret) > 500 then raise exception 'The client secret is too long'; end if;
    select id into v_id from vault.secrets where name = 'forecaster_m365_client_secret';
    if v_id is null then
      perform vault.create_secret(v_secret, 'forecaster_m365_client_secret', 'Microsoft 365 app client secret for watchlist emails');
    else
      perform vault.update_secret(v_id, v_secret);
    end if;
  end if;
  select email into v_email from public.members where user_id = auth.uid();
  insert into public.logs (level, source, message, details) values (
    'info', 'admin', format('Email settings updated by %s', coalesce(v_email, 'an admin')),
    jsonb_build_object('sender', lower(trim(coalesce(p_sender, ''))), 'client_secret_changed', v_secret is not null));
  return public.email_settings_status();
end;
$$;

-- What members may see: everything except the secret itself.
create or replace function public.email_settings_status()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'tenant_id', s.m365_tenant_id, 'client_id', s.m365_client_id, 'sender', s.m365_sender,
    'has_secret', exists (select 1 from vault.secrets where name = 'forecaster_m365_client_secret'),
    'secret_updated_at', (select updated_at from vault.secrets where name = 'forecaster_m365_client_secret'))
  from public.app_settings s where s.id = 1 and public.is_member();
$$;

-- For the collect function only.
create or replace function public.email_client_secret()
returns text language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'forecaster_m365_client_secret';
$$;

revoke execute on function public.save_email_settings(text, text, text, text) from public, anon;
grant execute on function public.save_email_settings(text, text, text, text) to authenticated;
revoke execute on function public.email_settings_status() from public, anon;
grant execute on function public.email_settings_status() to authenticated;
revoke execute on function public.email_client_secret() from public, anon, authenticated;
grant execute on function public.email_client_secret() to service_role;

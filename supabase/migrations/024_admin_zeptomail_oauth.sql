-- The Zoho OAuth app the admin "Домейни" page uses to read DKIM keys from
-- ZeptoMail, saved from the "Свържи ZeptoMail" form. One row. Only the
-- service role reads it; env vars ZEPTOMAIL_OAUTH_* take precedence.
create table if not exists public.admin_zeptomail_oauth (
  id smallint primary key default 1 check (id = 1),
  client_id text not null,
  client_secret text not null,
  refresh_token text not null,
  data_center text not null default 'eu',
  updated_at timestamptz not null default now()
);

alter table public.admin_zeptomail_oauth enable row level security;

revoke all on public.admin_zeptomail_oauth from public, anon, authenticated;
grant select, insert, update, delete on public.admin_zeptomail_oauth to service_role;

notify pgrst, 'reload schema';

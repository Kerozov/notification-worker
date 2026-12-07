-- The Mail Agent alias new domains are linked to when the admin "Домейни" page
-- adds them to ZeptoMail. Saved from the "Свържи ZeptoMail" form; the env var
-- ZEPTOMAIL_MAIL_AGENT_KEY takes precedence. Same table, same grants (024).
alter table public.admin_zeptomail_oauth
  add column if not exists mail_agent_key text;

notify pgrst, 'reload schema';

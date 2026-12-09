-- Kør i Supabase: SQL Editor. Tabel til Minubas OAuth-tokens.
-- RLS er slået til uden policies, så kun service_role (vores Netlify-funktioner) kan læse/skrive.
create table if not exists public.minuba_tokens (
  id            int primary key default 1 check (id = 1),
  access_token  text,
  refresh_token text,
  scope         text,
  expires_at    timestamptz,
  updated_at    timestamptz default now()
);
alter table public.minuba_tokens enable row level security;
revoke all on public.minuba_tokens from anon, authenticated;

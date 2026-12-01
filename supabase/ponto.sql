-- Bate-ponto: registros lidos do canal de logs do bot de ponto no Discord (rode depois do discord.sql).
-- Pode ser executado de novo sem problema.

alter table public.rota_discord_settings add column if not exists ponto_channel_id text not null default '';
alter table public.rota_discord_settings add column if not exists ponto_last_message_id text not null default '';
alter table public.rota_discord_settings add column if not exists ponto_last_run jsonb not null default '{}';
-- ROTA AO VIVO: canal de voz (VTR) atual de quem está em serviço, atualizado a cada minuto.
alter table public.rota_discord_settings add column if not exists ponto_live jsonb not null default '{}';

create table if not exists public.rota_ponto_events (
  message_id text primary key check (message_id ~ '^[0-9]{5,25}$'),
  discord_id text not null check (discord_id ~ '^[0-9]{5,25}$'),
  author_name text not null default '',
  action text not null check (action in ('inicio', 'pausa', 'retorno', 'fim', 'outro')),
  action_text text not null default '',
  absence boolean not null default false,
  duration_seconds integer check (duration_seconds is null or duration_seconds >= 0),
  voice_channel_id text not null default '',
  voice_channel_name text not null default '',
  happened_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists rota_ponto_events_time_idx on public.rota_ponto_events (happened_at desc);
create index if not exists rota_ponto_events_user_idx on public.rota_ponto_events (discord_id, happened_at desc);

-- Só as funções do servidor (chave secreta) leem e gravam; o navegador passa por /api/ponto.
alter table public.rota_ponto_events enable row level security;
revoke all on public.rota_ponto_events from public, anon, authenticated;
grant all on public.rota_ponto_events to service_role;

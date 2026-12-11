-- The connector's switch: one row, one position. 'off' refuses every call, 'read' offers the read tools
-- only, 'full' offers them all. Changed by hand in the dashboard (or with the service role) and read on
-- every call, so a change needs no release. Anyone may read it; nothing but the service role writes it.
-- The primary key admits a single value, so there is never a second row to disagree with the first.
create table if not exists public.connector_state (
  id boolean primary key default true check (id),
  mode text not null default 'off' check (mode in ('off', 'read', 'full'))
);

insert into public.connector_state (id, mode) values (true, 'off') on conflict (id) do nothing;

alter table public.connector_state enable row level security;
grant select on public.connector_state to anon, authenticated;
-- Supabase grants the service role everything by default; spelled out so this also holds on a plain Postgres.
grant all on public.connector_state to service_role;

drop policy if exists "anyone reads the connector state" on public.connector_state;
create policy "anyone reads the connector state" on public.connector_state for select to anon, authenticated using (true);

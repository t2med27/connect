-- T2MED Connect - database setup for Supabase
-- Paste all of this into Supabase > SQL Editor > New query, then click Run.

-- 1. One table that keeps every record of the system (outreach, contacts, organizations, notes, activity)
create table if not exists public.records (
  collection text not null,                       -- which list the record belongs to
  id text not null,                               -- the record id
  data jsonb not null default '{}'::jsonb,        -- the record itself
  updated_at timestamptz not null default now(),  -- when it last changed
  primary key (collection, id)
);

-- 2. Lock the table: nobody can read or write without signing in with the team code
alter table public.records enable row level security;

drop policy if exists "team can read" on public.records;
drop policy if exists "team can add" on public.records;
drop policy if exists "team can change" on public.records;
drop policy if exists "team can delete" on public.records;

create policy "team can read"   on public.records for select to authenticated using (true);
create policy "team can add"    on public.records for insert to authenticated with check (true);
create policy "team can change" on public.records for update to authenticated using (true) with check (true);
create policy "team can delete" on public.records for delete to authenticated using (true);

-- 3. Allow the signed-in team to use the table through the website (needed on new Supabase projects)
grant select, insert, update, delete on table public.records to authenticated;
revoke all on table public.records from anon;

-- 4. Turn on live updates, so changes appear for everyone without refreshing
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'records') then
    alter publication supabase_realtime add table public.records;
  end if;
end $$;

-- Rollback: Energy Web bridge via Supabase realtime (#918)
do $$
begin
  if exists (
    select 1 from pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'certificates'
  ) then
    alter publication supabase_realtime drop table public.certificates;
  end if;
end;
$$;

alter table public.certificates
  drop column if exists erc1888_attempts,
  drop column if exists erc1888_last_error;

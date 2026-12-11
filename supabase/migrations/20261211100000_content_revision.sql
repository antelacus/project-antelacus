-- A content item's revision: how many times its row has been changed. The trigger bumps it on every
-- update, whoever makes it (the admin, the connector, a hand edit in the dashboard), and the save function
-- updates the parent row on every save, so a change to tags, images or links moves it too. A reader who
-- sends the revision back with a save can be told exactly: this is no longer what you read.
alter table public.content_items add column if not exists revision bigint not null default 1;

create or replace function public.bump_content_revision()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  new.revision = old.revision + 1;
  return new;
end;
$$;

drop trigger if exists bump_content_items_revision on public.content_items;
create trigger bump_content_items_revision
before update on public.content_items
for each row
execute function public.bump_content_revision();

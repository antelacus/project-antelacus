-- The connector account reads through its own token, like the admin through its session (…_admin_read.sql):
-- a signed-in user whose app_metadata.role is 'connector' reads every content item and its relations,
-- drafts included. Not site_pages: the about page is outside the connector. It writes nothing here —
-- writes go through the service role, handed out after the token is checked.
create or replace function public.is_connector()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb -> 'app_metadata' ->> 'role') = 'connector',
    false
  )
$$;

grant execute on function public.is_connector() to anon, authenticated, service_role;

drop policy if exists "the connector reads all content" on public.content_items;
create policy "the connector reads all content" on public.content_items for select to authenticated using (public.is_connector());

drop policy if exists "the connector reads all tags" on public.content_tags;
create policy "the connector reads all tags" on public.content_tags for select to authenticated using (public.is_connector());

drop policy if exists "the connector reads all tag links" on public.content_item_tags;
create policy "the connector reads all tag links" on public.content_item_tags for select to authenticated using (public.is_connector());

drop policy if exists "the connector reads all gallery images" on public.gallery_images;
create policy "the connector reads all gallery images" on public.gallery_images for select to authenticated using (public.is_connector());

drop policy if exists "the connector reads all project links" on public.project_links;
create policy "the connector reads all project links" on public.project_links for select to authenticated using (public.is_connector());

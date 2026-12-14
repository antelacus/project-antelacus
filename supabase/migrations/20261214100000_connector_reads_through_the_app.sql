-- The connector account holds no right of its own in the database. Its token is checked by the app, which
-- then reads and writes for it with the service role (src/lib/server/admin-auth.ts); the token itself goes
-- no further than Auth. Sent to the data API directly it reads what an anonymous visitor reads, so the
-- switch and the deletion of the account govern everything the token can reach. The policies below gave
-- the account every draft; no released version read through them.
drop policy if exists "the connector reads all content" on public.content_items;
drop policy if exists "the connector reads all tags" on public.content_tags;
drop policy if exists "the connector reads all tag links" on public.content_item_tags;
drop policy if exists "the connector reads all gallery images" on public.gallery_images;
drop policy if exists "the connector reads all project links" on public.project_links;
drop function if exists public.is_connector();

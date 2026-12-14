#!/usr/bin/env bash
# Applies every migration to a throwaway Postgres (same major as Supabase's) and exercises
# save_content_item: idempotent on the natural key, update by id, relations replaced, publication
# date kept, cover dropped when not in the image set, and all-or-nothing on a failing relation.
# Then what a caller that read first relies on (mcp-publishing REQ §5.3, DESIGN §4): the revision, the two
# expectations under both commit orders of two connections, and tag names kept.
# Needs Docker. Prints one line per check; exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")/.."

PG_MAJOR="${PG_MAJOR:-17}"
NAME="antelacus-db-check"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -e POSTGRES_PASSWORD=check -e POSTGRES_DB=app "postgres:$PG_MAJOR" >/dev/null
trap 'docker rm -f "$NAME" >/dev/null' EXIT
# Over TCP, not the socket: the image's init runs a temporary server on the socket only, which answers
# before the database exists and is then restarted.
for _ in $(seq 1 60); do docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres -d app >/dev/null 2>&1 && break; sleep 1; done

psql() { docker exec -i "$NAME" psql -v ON_ERROR_STOP=1 -U postgres -d app -q -t -A "$@"; }

# Supabase's roles, so the grants in the migrations resolve; like Supabase's, the service role bypasses RLS.
psql <<'SQL'
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role bypassrls; end if;
end $$;
SQL
for f in supabase/migrations/*.sql; do psql < "$f"; done
echo "migrations applied: $(ls supabase/migrations/*.sql | wc -l | tr -d ' ')"

check() { local label="$1" expected="$2" got="$3"; if [[ "$got" == "$expected" ]]; then echo "ok   $label"; else echo "FAIL $label: expected [$expected] got [$got]"; exit 1; fi; }

save() { psql -c "select id from public.save_content_item('$1'::jsonb);"; }

base='"content_type":"note","slug":"twice","title":"Twice","body_markdown":"b","locale":"en","status":"draft"'
id1=$(save "{$base,\"tags\":[\"a\",\"b\"]}")
id2=$(save "{$base,\"title\":\"Twice, edited\",\"tags\":[\"b\",\"c\"]}")
check "second save of the same natural key is an update" "$id1" "$id2"
check "one row" "1" "$(psql -c "select count(*) from public.content_items where slug='twice'")"
check "title updated" "Twice, edited" "$(psql -c "select title from public.content_items where id='$id1'")"
check "tags replaced" "b,c" "$(psql -c "select string_agg(t.name, ',' order by t.name) from public.content_item_tags it join public.content_tags t on t.id=it.tag_id where it.content_item_id='$id1'")"
check "a draft has no publication date" "" "$(psql -c "select published_at from public.content_items where id='$id1'")"
save "{$base,\"id\":\"$id1\",\"published_at\":\"2024-05-01T00:00:00Z\",\"status\":\"draft\"}" >/dev/null
check "a draft with an explicit date still has no publication date" "" "$(psql -c "select published_at from public.content_items where id='$id1'")"
check "omitted metadata keeps the row's own" "kept" "$(psql -c "update public.content_items set extra_metadata='{\"location\":\"kept\"}' where id='$id1'; select public.save_content_item('{$base,\"id\":\"$id1\"}'::jsonb) is not null; select extra_metadata->>'location' from public.content_items where id='$id1'" | tail -1)"
check "an explicit null array is an empty array" "0" "$(psql -c "select count(*) from public.gallery_images where content_item_id = (select id from public.save_content_item('{$base,\"id\":\"$id1\",\"images\":null,\"tags\":null,\"links\":null}'::jsonb))")"

save "{$base,\"id\":\"$id1\",\"status\":\"published\",\"tags\":[]}" >/dev/null
first=$(psql -c "select published_at from public.content_items where id='$id1'")
check "publishing sets the date" "true" "$(psql -c "select ('$first'::timestamptz is not null)::text")"
save "{$base,\"id\":\"$id1\",\"slug\":\"renamed\",\"status\":\"draft\"}" >/dev/null
check "update by id can rename the slug" "renamed" "$(psql -c "select slug from public.content_items where id='$id1'")"
check "old address is gone" "0" "$(psql -c "select count(*) from public.content_items where slug='twice'")"
save "{$base,\"id\":\"$id1\",\"slug\":\"renamed\",\"status\":\"published\"}" >/dev/null
check "re-publishing keeps the original date" "$first" "$(psql -c "select published_at from public.content_items where id='$id1'")"

gid=$(save '{"content_type":"gallery","slug":"album","title":"A","body_markdown":"","locale":"en","status":"draft","cover_image_url":"https://x/elsewhere.jpg","images":[{"storage_path":"album/1.jpg","public_url":"https://x/1.jpg"},{"storage_path":"album/2.jpg","public_url":"https://x/2.jpg","alt_text":"two"}]}')
check "two images stored in order" "1:https://x/1.jpg,2:https://x/2.jpg" "$(psql -c "select string_agg(sort_order||':'||public_url, ',' order by sort_order) from public.gallery_images where content_item_id='$gid'")"
check "a cover outside the image set is dropped" "" "$(psql -c "select cover_image_url from public.content_items where id='$gid'")"
save "{\"content_type\":\"gallery\",\"id\":\"$gid\",\"slug\":\"album\",\"title\":\"A\",\"body_markdown\":\"\",\"locale\":\"en\",\"status\":\"draft\",\"cover_image_url\":\"https://x/2.jpg\",\"images\":[{\"storage_path\":\"album/2.jpg\",\"public_url\":\"https://x/2.jpg\"}]}" >/dev/null
check "images replaced wholesale" "https://x/2.jpg" "$(psql -c "select string_agg(public_url, ',') from public.gallery_images where content_item_id='$gid'")"
check "a cover inside the set is kept" "https://x/2.jpg" "$(psql -c "select cover_image_url from public.content_items where id='$gid'")"

pid=$(save '{"content_type":"project","slug":"tool","title":"T","body_markdown":"","locale":"en","status":"draft","links":[{"label":"Repo","url":"https://github.com/x","link_type":"repository"}]}')
check "links stored" "repository:https://github.com/x" "$(psql -c "select string_agg(link_type||':'||url, ',') from public.project_links where content_item_id='$pid'")"

set +e
psql -c "select public.save_content_item('{\"content_type\":\"gallery\",\"slug\":\"broken\",\"title\":\"B\",\"body_markdown\":\"\",\"locale\":\"en\",\"status\":\"draft\",\"images\":[{\"storage_path\":\"b/1.jpg\"}]}'::jsonb);" >/dev/null 2>&1
status=$?
set -e
check "a failing relation fails the call" "1" "$( [[ $status -ne 0 ]] && echo 1 || echo 0 )"
check "and leaves no parent row behind" "0" "$(psql -c "select count(*) from public.content_items where slug='broken'")"
# The same on an edit: the links are written last, so by then the row, its tags and its images have all been replaced.
kid=$(save '{"content_type":"project","slug":"kept","title":"K","body_markdown":"stored body","locale":"en","status":"draft","tags":["kept-tag"],"links":[{"label":"Repo","url":"https://github.com/kept","link_type":"repository"}]}')
check "§5.3-h an edit whose link the database refuses fails the call" "1" "$( psql -c "select public.save_content_item('{\"content_type\":\"project\",\"id\":\"$kid\",\"slug\":\"kept\",\"title\":\"K2\",\"body_markdown\":\"new body\",\"locale\":\"en\",\"status\":\"draft\",\"tags\":[\"new-tag\"],\"links\":[{\"label\":\"x\",\"url\":\"https://x\",\"link_type\":\"no-such-type\"}]}'::jsonb);" >/dev/null 2>&1 && echo 0 || echo 1 )"
check "§5.3-h and leaves the stored title, body, tags and links as they were" "K|stored body|kept-tag|https://github.com/kept" "$(psql -c "select title||'|'||body_markdown||'|'||(select string_agg(t.name, ',') from public.content_item_tags j join public.content_tags t on t.id = j.tag_id where j.content_item_id = c.id)||'|'||(select string_agg(url, ',') from public.project_links where content_item_id = c.id) from public.content_items c where id='$kid'")"
check "§5.3-h a tag the failed edit would have coined does not exist" "0" "$(psql -c "select count(*) from public.content_tags where slug='new-tag'")"

check "slug unique per type across locales" "1" "$( psql -c "insert into public.content_items (content_type, slug, title, body_markdown, locale) values ('note','renamed','x','','fr');" >/dev/null 2>&1 && echo 0 || echo 1 )"
check "anon cannot call the function" "1" "$( psql -c "set role anon; select public.save_content_item('{}'::jsonb);" >/dev/null 2>&1 && echo 0 || echo 1 )"
# ---------- mcp-publishing: revision, expectations, tag names ----------
# The SQLSTATE a statement fails with; empty when it succeeds.
sqlstate() { docker exec -i "$NAME" psql -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate -U postgres -d app -q -t -A -c "$1" 2>&1 >/dev/null | sed -n 's/^.*ERROR: *\([A-Z0-9]\{5\}\).*/\1/p' | head -1; }
rev() { psql -c "select revision from public.content_items where id='$1'"; }
call() { echo "select public.save_content_item('$1'::jsonb)"; }
item='"content_type":"post","slug":"versioned","title":"V","body_markdown":"b","locale":"en","status":"draft"'

vid=$(save "{$item,\"expect_absent\":true}")
check "a new row starts at revision 1" "1" "$(rev "$vid")"
check "the saved row comes back with its revision" "2" "$(psql -c "select revision from public.save_content_item('{$item,\"id\":\"$vid\",\"expect_revision\":1}'::jsonb)")"
psql -c "update public.content_items set title = title where id='$vid'" >/dev/null
check "a hand edit moves the revision too" "3" "$(rev "$vid")"
save "{$item,\"id\":\"$vid\",\"tags\":[\"only-a-tag-changed\"]}" >/dev/null
check "a change to relations alone moves it" "4" "$(rev "$vid")"

check "§5.3-c a stale revision is refused as CI002" "CI002" "$(sqlstate "$(call "{$item,\"id\":\"$vid\",\"title\":\"late\",\"expect_revision\":3}")")"
check "§5.3-c the refusal names the current revision" "4" "$(docker exec -i "$NAME" psql -v VERBOSITY=verbose -U postgres -d app -q -t -A -c "$(call "{$item,\"id\":\"$vid\",\"expect_revision\":3}")" 2>&1 | sed -n 's/^DETAIL: *//p')"
check "§5.3-c and changes nothing" "V:4" "$(psql -c "select title||':'||revision from public.content_items where id='$vid'")"
check "an id that matches no row is CI001" "CI001" "$(sqlstate "$(call "{$item,\"id\":\"00000000-0000-4000-8000-000000000000\",\"expect_revision\":1}")")"

check "§5.3-d a new item whose slug exists is refused as CI003" "CI003" "$(sqlstate "$(call "{$item,\"title\":\"second\",\"expect_absent\":true}")")"
check "§5.3-d also when the existing one is in another language" "CI003" "$(sqlstate "$(call "{$item,\"locale\":\"fr\",\"expect_absent\":true}")")"
check "§5.3-d the first is untouched and alone" "1:V" "$(psql -c "select count(*)||':'||max(title) from public.content_items where content_type='post' and slug='versioned'")"

# Two connections, both commit orders. The first holds its transaction open; the second must wait for it and
# then be judged against what it committed.
hold() { docker exec -i "$NAME" psql -v ON_ERROR_STOP=1 -U postgres -d app -q -c "begin; $1; select pg_sleep(3); commit;" >/dev/null & }
r=$(rev "$vid")
hold "$(call "{$item,\"id\":\"$vid\",\"title\":\"first writer\",\"expect_revision\":$r}")"; sleep 1
check "§5.3-c two savers of one revision: the second is refused" "CI002" "$(sqlstate "$(call "{$item,\"id\":\"$vid\",\"title\":\"second writer\",\"expect_revision\":$r}")")"
wait
check "§5.3-c and the first one's save stands" "first writer" "$(psql -c "select title from public.content_items where id='$vid'")"
r=$(rev "$vid")
hold "$(call "{$item,\"id\":\"$vid\",\"status\":\"published\"}")"; sleep 1
check "§5.3-b a draft save that read before the admin published is refused" "CI002" "$(sqlstate "$(call "{$item,\"id\":\"$vid\",\"status\":\"draft\",\"expect_revision\":$r}")")"
wait
check "§5.3-b and the item stays published" "published" "$(psql -c "select status from public.content_items where id='$vid'")"
hold "$(call '{"content_type":"post","slug":"raced","title":"winner","body_markdown":"b","locale":"en","status":"draft","expect_absent":true}')"; sleep 1
check "§5.3-d two first saves of one slug: the second is refused" "CI003" "$(sqlstate "$(call '{"content_type":"post","slug":"raced","title":"loser","body_markdown":"b","locale":"zh-CN","status":"draft","expect_absent":true}')")"
wait
check "§5.3-d and there is one row, the first" "1:winner" "$(psql -c "select count(*)||':'||max(title) from public.content_items where slug='raced'")"

tagged=$(save '{"content_type":"post","slug":"tagged","title":"T","body_markdown":"b","locale":"en","status":"published","tags":["Travel"]}')
r=$(rev "$tagged")
save '{"content_type":"note","slug":"tagging","title":"N","body_markdown":"b","locale":"en","status":"draft","tags":["travel"],"expect_absent":true,"keep_tag_names":true}' >/dev/null
check "§5.3-i a save that keeps tag names leaves the published item's tag as it was" "Travel" "$(psql -c "select t.name from public.content_item_tags it join public.content_tags t on t.id=it.tag_id where it.content_item_id='$tagged'")"
check "§5.3-i both items share the one tag" "2" "$(psql -c "select count(*) from public.content_item_tags it join public.content_tags t on t.id=it.tag_id where t.slug='travel'")"
check "§5.3-i the published item's revision did not move" "$r" "$(rev "$tagged")"
save '{"content_type":"note","slug":"tagging","title":"N","body_markdown":"b","locale":"en","status":"draft","tags":["TRAVEL"]}' >/dev/null
check "without that key a save renames the tag, as the admin form always has" "TRAVEL" "$(psql -c "select name from public.content_tags where slug='travel'")"

# site_pages: the about migration's rows, who may read and write, and a re-run that must not overwrite.
check "the about page is in five languages, all published, none empty" "5" "$(psql -c "select count(*) from public.site_pages where slug='about' and status='published' and length(trim(body_markdown)) > 0 and length(trim(title)) > 0")"
psql -c "insert into public.site_pages (slug, locale, title, body_markdown, status) values ('check','en','T','B','draft'), ('check','fr','T','B','published');" >/dev/null
check "anon reads the published version only" "fr" "$(psql -c "set role anon; select string_agg(locale, ',') from public.site_pages where slug='check';" | tail -1)"
check "anon cannot write a page" "1" "$( psql -c "set role anon; insert into public.site_pages (slug, locale, title, body_markdown) values ('check','es','T','B');" >/dev/null 2>&1 && echo 0 || echo 1 )"
check "authenticated cannot update a page" "1" "$( psql -c "set role authenticated; update public.site_pages set title='x' where slug='check';" >/dev/null 2>&1 && echo 0 || echo 1 )"
before=$(psql -c "select updated_at from public.site_pages where slug='check' and locale='en'")
psql -c "set role service_role; insert into public.site_pages (slug, locale, title, body_markdown, status) values ('check','en','T2','B2','published') on conflict (slug, locale) do update set title=excluded.title, body_markdown=excluded.body_markdown, status=excluded.status;" >/dev/null
check "the service role upserts by page and language" "1:T2:published" "$(psql -c "select count(*)||':'||max(title)||':'||max(status::text) from public.site_pages where slug='check' and locale='en'")"
check "an update moves updated_at" "true" "$(psql -c "select (updated_at > '$before'::timestamptz)::text from public.site_pages where slug='check' and locale='en'")"
psql -c "update public.site_pages set title='Edited in the admin' where slug='about' and locale='en';" >/dev/null
psql < supabase/migrations/20260923100100_about_content.sql >/dev/null
check "re-running the about migration keeps an admin edit" "Edited in the admin" "$(psql -c "select title from public.site_pages where slug='about' and locale='en'")"
# REQ release-pipeline §5.8-a: the admin reads drafts through its session; any other signed-in user does not.
as_user() { psql -c "set role authenticated; set request.jwt.claims = '$1'; $2" | tail -1; }
admin_claims='{"role":"authenticated","app_metadata":{"role":"admin"}}'
member_claims='{"role":"authenticated","app_metadata":{}}'
drafts="select count(*) from public.content_items where status = 'draft'"
psql -c "insert into public.site_pages (slug, locale, title, body_markdown, status) values ('rls','en','T','B','draft');" >/dev/null
check "there are drafts to hide" "true" "$(psql -c "select (($drafts) > 0)::text")"
check "§5.8-a a signed-in non-admin reads no draft" "0" "$(as_user "$member_claims" "$drafts")"
check "§5.8-a a user cannot claim admin through the top-level role" "0" "$(as_user '{"role":"admin"}' "$drafts")"
check "§5.8-a the admin reads every draft" "$(psql -c "$drafts")" "$(as_user "$admin_claims" "$drafts")"
check "§5.8-a the admin reads a draft page version" "1" "$(as_user "$admin_claims" "select count(*) from public.site_pages where slug='rls' and status='draft'")"
check "§5.8-a a non-admin does not" "0" "$(as_user "$member_claims" "select count(*) from public.site_pages where slug='rls' and status='draft'")"
check "§5.8-a anon reads no draft" "0" "$(psql -c "set role anon; $drafts" | tail -1)"
check "§5.8-a the admin still cannot write" "1" "$( psql -c "set role authenticated; set request.jwt.claims = '$admin_claims'; update public.content_items set title='x';" >/dev/null 2>&1 && echo 0 || echo 1 )"
check "§5.8-a nor call the save function" "1" "$( psql -c "set role authenticated; set request.jwt.claims = '$admin_claims'; select public.save_content_item('{}'::jsonb);" >/dev/null 2>&1 && echo 0 || echo 1 )"
# mcp-publishing REQ §5.1, §5.6, §6: the connector account holds no right of its own — its token, sent to the
# database directly, reads what any signed-in stranger reads. The app reads for it. And the switch.
connector_claims='{"role":"authenticated","app_metadata":{"role":"connector"}}'
check "there are drafts for it not to read" "true" "$(psql -c "select (count(*) > 0)::text from public.content_items where status = 'draft'")"
check "the connector account's own token reads no draft" "0" "$(as_user "$connector_claims" "$drafts")"
check "nor the relations of a draft" "0" "$(as_user "$connector_claims" "select count(*) from public.content_item_tags it join public.content_items i on i.id = it.content_item_id where i.status = 'draft'")"
check "nor a draft version of a page" "0" "$(as_user "$connector_claims" "select count(*) from public.site_pages where slug='rls' and status='draft'")"
check "it cannot write an item" "1" "$( psql -c "set role authenticated; set request.jwt.claims = '$connector_claims'; update public.content_items set title='x';" >/dev/null 2>&1 && echo 0 || echo 1 )"
check "nor call the save function" "1" "$( psql -c "set role authenticated; set request.jwt.claims = '$connector_claims'; select public.save_content_item('{}'::jsonb);" >/dev/null 2>&1 && echo 0 || echo 1 )"
check "the switch starts off, in one row" "1:off" "$(psql -c "select count(*)||':'||max(mode) from public.connector_state")"
check "anon reads the switch" "off" "$(psql -c "set role anon; select mode from public.connector_state;" | tail -1)"
check "there cannot be a second row" "1" "$( psql -c "insert into public.connector_state (id, mode) values (false, 'full');" >/dev/null 2>&1 && echo 0 || echo 1 )"
check "nor a position that does not exist" "1" "$( psql -c "update public.connector_state set mode = 'everything';" >/dev/null 2>&1 && echo 0 || echo 1 )"
psql -c "set role authenticated; set request.jwt.claims = '$connector_claims'; update public.connector_state set mode = 'full';" >/dev/null 2>&1 || true
check "the connector account cannot move the switch" "off" "$(psql -c "select mode from public.connector_state")"
psql -c "set role service_role; update public.connector_state set mode = 'read';" >/dev/null
check "the service role can" "read" "$(psql -c "select mode from public.connector_state")"
echo "all checks passed"

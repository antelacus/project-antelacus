# AnteLacus

**antelacus.com** — a multilingual personal blog/portfolio with the 《临湖》 (Ante Lacus) aesthetic. Next.js App Router, Supabase (PostgreSQL), self-hosted on a VPS with Docker + nginx, Cloudflare in front.

Routes live in `src/app/`, UI in `src/components/`, localized messages in `src/messages/`, and static assets in `public/`. See `package.json` for development and server commands.

## Commands

The scripts are in `package.json`. **Locally, only the fast part runs** — `npm run lint && npx tsc --noEmit && npm run test`, before every push. Anything that needs Docker or a build (the UI gate, the database-function check, `npm run build`, the runtime suite) runs only in CI, and a look by hand is staging's: the development machine has no room for Docker images or build output. What the names do not tell you:

- `npm run test` — unit tests on Node's built-in runner (no Jest/Vitest). It preloads `tests/setup/stub-server-only.mjs` so modules that import `server-only` can be tested; one file: `node --import tsx --import ./tests/setup/stub-server-only.mjs --test tests/posts-repo.test.ts`. Database-touching code is tested against `tests/fakes/supabase.ts`.
- `npm run test:runtime` — acceptance checks against a **running** server; needs `BASE_URL`. How to build and start a local server without a database is in the header of `tests/runtime/acceptance.runtime.mjs`.
- `npm run build` must succeed without reaching Supabase; the gate builds with placeholder env vars to prove it.
- The UI gate builds to `NEXT_DIST_DIR=.next-ui`: `tsconfig.json` already lists it, and any other directory makes Next add its own include lines to `tsconfig.json`.
- `npm run test:ui` — the UI gate, `scripts/ui-check.sh`: a Supabase stack in Docker on the CI runner seeded from `supabase/seed.sql`, a build against it, then `tests/ui/` and the runtime suite with the database. It tears down everything it started and refuses any address off this machine. Takes a few minutes.

**The gate** is the `check` and `ui` jobs of `.github/workflows/branch.yml`, run once per push to any branch but `main`; the same workflow then builds the image and puts it on staging, and its `staging-check` job is required to merge, as is `pr-checklist`: a box only the person who looked at staging may tick — start the PR body from `.github/pull_request_template.md`. `.github/workflows/production.yml` promotes that image when `main` moves. `.github/workflows/drift.yml` runs weekly, not per push: it scans the image production runs and checks that the Node major in `.nvmrc` (the one place it is written; a test holds the `Dockerfile` and the workflows to it) is still supported.

## Architecture

### Data flow

```
Supabase (content_items, content_tags, gallery_images, project_links)
  → src/lib/server/content-repo.ts             server-only reads and the save (one RPC), parameterised by content type
  → src/lib/{posts,notes,gallery,projects}.ts  public loaders: unstable_cache, one tag per content type, half an hour
  → src/lib/markdown/                          the one Markdown renderer (public pages and the admin preview)
  → src/app/[locale]/…                         server components
```

What differs between the four content types (cache tag, section, relation, mappers) is one row each in `src/lib/content-types.ts`; the repo, the loaders and the admin read it there. A content type's mapper lives in its `src/lib/*-types.ts` on the shared row of `src/lib/content-row.ts`.

Writes go through `/admin/content/<type>/<slug>` → `src/app/admin/(protected)/content/actions.ts` → `save_content_item`, a database function (in `supabase/migrations/`) that writes the row and its relations in one transaction; `scripts/db-function-check.sh` exercises it on a throwaway Postgres. After a save the action invalidates the type's tag; every page showing that content reads it through the tag, so nothing is revalidated by path. Images upload through `POST /api/admin/upload` into the `media` bucket.

A second door writes the same way: the connector, `src/app/api/mcp/route.ts` (an MCP server for any client the owner approves; tools in `src/lib/server/connector/`). Both doors hand a whole item to `src/lib/server/publishing.ts`, the one place content is validated and saved, and each invalidates the tag itself. The connector exists only where `CONNECTOR_URL` is set, is governed by the one row of `connector_state` (off / read / full), and is operated from `docs/DEPLOYMENT.md`.

The about page is not content: one row per language in `site_pages`, read through `src/lib/pages.ts` (tag `pages`; the language fallback is `src/lib/page-locale.ts`) and edited, text only, at `/admin/pages/about`.

Bodies are Markdown, never executed: raw HTML and JSX render as text, links are http(s)/mailto only.

### Routing and languages

- Supported locales, the default, and the public sections are listed in `src/i18n/routing.ts` and nowhere else (a test enforces it).
- Every locale rule lives in `src/i18n/route-decision.ts`, a pure function; `src/proxy.ts` (Next 16's name for the middleware) only carries out its decision. The proxy must stay in `src/` — at the repo root Next builds without error and silently does not register it.
- There is no top-level layout. `src/app/[locale]/layout.tsx` and `src/app/admin/layout.tsx` are the root layouts and share `src/components/SiteDocument.tsx`, so `<html lang>` comes from the URL.
- **Public pages stay cacheable**: nothing rendered under `src/app/[locale]/` reads cookies or headers, and every layout and page there calls `setRequestLocale`. Evidence of cacheability is a running server's response headers — the build's route table is not.
- A new public section = a directory under `src/app/[locale]/` **and** an entry in `localizedSections`; without the entry its unprefixed URL is a 404 instead of a redirect.
- A new top-level route or file in `public/` must be registered in `src/i18n/routing.ts` too: the proxy answers 404 for any first segment it does not know, compared by whole segment, never by prefix (a test enforces the registry).
- Every 404 is answered by `src/app/global-not-found.tsx` (an experimental Next flag in `next.config.ts`), in the address's language: the proxy decides it before any page runs — by path shape, and for slugs, tags and the about page by the content index `/api/route-index`. A page's own `notFound()` is never server-rendered (Next #62228, TD-027), so it is only a backstop: a new page that can 404 must be a shape `src/i18n/route-decision.ts` looks up (a test enforces it).
- Share images (`og.png` routes) keep their unprefixed URLs — external platforms have cached them.
- UI strings: `src/messages/<locale>.json`; a key missing from a locale falls back to `en`. Content is single-source — every locale shows the same article.

The framework constraints behind these rules, each with the measurement that established it: `docs/features/routing-slimdown/DESIGN.md` §7–§8.

### Search

`src/components/SearchDialog.tsx` fetches `/api/search-index` on first open and filters in memory with `src/lib/search-filter.ts`.

### Authentication

Supabase Auth, cookie sessions (`@supabase/ssr`); an admin is a user whose `app_metadata.role` is `admin` (how to set it: `docs/DEPLOYMENT.md`). The admin reads through its own session and RLS (`getAdminReadClient`); the service-role client bypasses RLS and is handed out only by `getAdminServiceRoleClient` in `src/lib/server/admin-auth.ts` (a test enforces it). It takes a credential of a named kind, and the two never stand in for each other: the admin's session, which uses the client for writes only; or the connector account's token (a user whose role is `connector`, never the admin), for which the app does all the reading and writing — that account has no rights of its own in the database, and its token is shown to Auth and never sent there. Without the key (staging) a save answers read-only. A check in a layout does not protect a page — Next renders them in parallel.

### Styling

The public site's styles are all in `src/app/globals.css`, never in its components: theme variables, the layout, one section per page form — the gate and its windows, the catalogue (`.catalog`), the handscroll (`.scroll`). The admin has a section there too, plus inline styles. Tailwind 4 is imported only for its base reset; no utility classes are used. The design rules the public styles carry out: `docs/aesthetic-thesis.md`.

## Environment and deployment

Variables: `.env.example`. The real `.env` exists only on the VPS. `SUPABASE_SERVICE_ROLE_KEY` is server-only; nothing secret goes in a `NEXT_PUBLIC_*` variable.

A push to a branch deploys staging; a merge to `main` promotes the image staging verified — no build on the VPS, ever (`scripts/release/release.sh`). The release, step by step: `docs/DEPLOYMENT.md`.

**The agent assigned to production database migrations may apply and verify them without asking each time** (Jason's standing ruling), through the Supabase MCP in `.mcp.json` — writable, scoped to this project. Apply each one before pushing the code that needs it, every time in this order:

1. The newest dump in `ANTELACUS_DATA_DIR` on the VPS (`ssh vps-deploy`) must be at most 26 hours old. If it is older, run `scripts/backup.sh` there first.
2. The migration must be additive, or carry a contract-step marker (`docs/features/release-pipeline/REQ.md` §5.7).
3. Apply it with `apply_migration`, named after its file without the timestamp, passing the file's text with its trailing newline stripped: the deploy check compares that stored text with the file.
4. Confirm it with `list_migrations` and the schema.

The migration record numbers entries by when they were applied, so it matches files by name, never by version. Checks read the schema and exact counts (`list_tables` row counts are stale estimates), never row contents. Other SQL that writes to production is not covered by this ruling and still asks.

## Conventions

- Keep modules focused, shared types centralized, scripts in kebab-case and formatting consistent with the surrounding code.
- Keep secrets on the server and out of Git. See `.env.example` for variable names. Use environment variables for deployment-specific settings.
- Before opening a PR, run lint. Include a summary, relevant issue or version document, verification commands and screenshots for visible changes. Verify affected search, SEO and metadata routes on staging and include relevant check results.
- TypeScript strict; `@/*` maps to `src/`. Components `PascalCase.tsx`, utilities `camelCase.ts`.
- Server-only modules import `"server-only"`. Wrap `JSON.parse` in try-catch. No tokens in localStorage.
- Commits: Conventional Commits with the version or module as scope — `feat(v2.2.0): …`, `fix(og): …`.
- Branching: a feature branch → PR into `main` → tag.

## Documentation

Feature docs live in `docs/features/<feature>/` as `REQ.md`, `DESIGN.md` and the live `TRACK.md`. Open debt: `docs/TECHNICAL_DEBT.md`. Cross-feature vocabulary: `docs/GLOSSARY.md`. `docs/versions/` is the archive from before that convention.

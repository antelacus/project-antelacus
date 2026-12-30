import 'server-only';

import { z } from 'zod';

import { isValidSlug } from '@/lib/content-slug';
import { CONTENT_TYPES } from '@/lib/content-types';
import { getAdminRow, getAdminRowById, listAdminSummaries, listTags, type AnyRow, type ContentClient } from '@/lib/server/content-repo';
import { contentStatusSchema, contentTypeSchema, type ContentType } from '@/lib/server/database.types';
import { UPLOADS_PAGE_SIZE, type MediaStorage } from '@/lib/server/media';
import { publishContent, type PublishOutcome } from '@/lib/server/publishing';
import { applyChanges, changesShape, draftOf, emptyFields, errorsByToolField, fieldsOf, previewUrl, publicUrl, type Changes, type ItemFields } from './item';
import type { ConnectorMode } from './state';

export { EDITABLE_FIELDS, FIELDS } from './item';
export { UPLOADS_PAGE_SIZE };
export { readMode, type ConnectorMode } from './state';

// What a connected client can do on this site, all of it: the tools below and nothing else. One table says what each
// tool is, which switch positions offer it, and how it runs; the list a client sees and the dispatch of a
// call are both read from it, so a tool that is not listed cannot be called (mcp-publishing DESIGN §4).

/** What a tool is handed. The route builds it per call; a test passes fakes. */
export type ToolDeps = {
  mode: ConnectorMode;
  /**
   * The database, for reads and writes alike: the client the credential outlet handed out after checking
   * the caller's token. The connector account has no right of its own there, so what a tool may read is
   * decided here, by the tools — nothing but content items, their relations and the tags.
   */
  db: ContentClient;
  /** Asks for the public pages of a content type to be rebuilt. May throw. */
  invalidate: (tag: string) => void;
  /** Takes the one line a write call leaves behind. */
  log: (line: string) => void;
  /** The site's public origin, for the addresses a result carries. */
  origin: string;
  /** The bucket uploads land in, to read them back. */
  storage: MediaStorage;
};

export type ToolResult = { ok: true; [key: string]: unknown } | { ok: false; reason: string; next?: string; [key: string]: unknown };

const READ_AGAIN = 'Read the item again with get_item and repeat the change on what it holds now.';

// What the publishing core answered, as a tool result. `done` names what a success did.
function resultOf(outcome: PublishOutcome, type: ContentType, done: string, { origin }: ToolDeps): ToolResult {
  if (outcome.ok) {
    return { ok: true, result: done, id: outcome.id, type, slug: outcome.slug, status: outcome.status, version: outcome.version, preview_url: previewUrl(origin, type, outcome.slug) };
  }
  switch (outcome.reason) {
    case 'invalid':
      return { ok: false, reason: 'invalid', errors: errorsByToolField(outcome.errors), next: 'Correct the fields named in errors and call again. Nothing was saved.' };
    case 'version_conflict':
      return { ok: false, reason: 'version_conflict', current_version: outcome.currentVersion, next: `The item changed since it was read. ${READ_AGAIN}` };
    case 'already_exists':
      return { ok: false, reason: 'already_exists', next: `A ${type} with this slug already exists and was not touched. Read it with get_item, or choose another slug.` };
    case 'not_found':
      return { ok: false, reason: 'not_found', next: 'No item has this id. list_items shows what exists.' };
    case 'read_only':
      // Not reached through the connector, which does not run without the key; the admin form's outcome.
      return { ok: false, reason: 'read_only', next: 'This environment cannot be written to.' };
  }
}

// The item a change addresses, if the caller's version is still the item's. The caller's version — never
// the one just read — is what goes on to the database, which compares again under a lock on the row.
async function itemToChange(id: string, version: string, { db }: ToolDeps): Promise<{ row: AnyRow } | { refusal: ToolResult }> {
  const row = await getAdminRowById(db, id);
  if (!row) return { refusal: { ok: false, reason: 'not_found', next: 'No item has this id. list_items shows what exists.' } };
  const about = { type: row.content_type, slug: row.slug };
  if (String(row.revision ?? '') !== version) {
    return { refusal: { ok: false, reason: 'version_conflict', current_version: String(row.revision ?? ''), ...about, next: `The item changed since it was read. ${READ_AGAIN}` } };
  }
  return { row };
}

const BAD_SLUG: ToolResult = { ok: false, reason: 'invalid', errors: { slug: 'lowercase letters, digits and hyphens only (max 80)' }, next: 'Decide a valid slug first: it names the folder the images go to.' };

const metadataOf = (row: AnyRow) =>
  row.extra_metadata && typeof row.extra_metadata === 'object' && !Array.isArray(row.extra_metadata) ? (row.extra_metadata as Record<string, unknown>) : undefined;

async function saveChanged(row: AnyRow, changes: Changes, status: 'draft' | 'published', done: string, version: string, deps: ToolDeps): Promise<ToolResult> {
  const about = { type: row.content_type, slug: row.slug };
  const changed = applyChanges(fieldsOf(row), changes);
  if (!changed.ok) return { ...changed, ...about };
  const item = draftOf(row.content_type, changed.fields, { id: row.id, status, metadata: metadataOf(row) });
  const result = resultOf(await publishContent(async () => deps.db, item, { kind: 'version', version }), row.content_type, done, deps);
  return result.ok ? result : { ...about, ...result };
}

type Tool<S extends z.ZodType = z.ZodType> = {
  kind: 'read' | 'write';
  /** Leaves a line in the log, refused or not (REQ §5.6 rule 3). */
  traced?: true;
  description: string;
  input: S;
  run: (input: z.infer<S>, deps: ToolDeps) => Promise<ToolResult>;
};
const tool = <S extends z.ZodType>(definition: Tool<S>) => definition as unknown as Tool;

export const TOOLS: Record<string, Tool> = {
  list_items: tool({
    kind: 'read',
    description: 'List the site\'s content items, drafts and published alike, optionally only one type or one status. Each entry has its id, type, slug, language, title, status and last-modified time; read one with get_item.',
    input: z.strictObject({ type: contentTypeSchema.optional(), status: contentStatusSchema.optional() }),
    async run({ type, status }, { db }) {
      const types = type ? [type] : (Object.keys(CONTENT_TYPES) as ContentType[]);
      const lists = await Promise.all(types.map(async (each) => (await listAdminSummaries(db, each)).map((row) => ({ id: row.id, type: each, slug: row.slug, locale: row.locale, title: row.title, status: row.status, updated_at: row.updated_at }))));
      return { ok: true, items: lists.flat().filter((entry) => !status || entry.status === status) };
    },
  }),
  get_item: tool({
    kind: 'read',
    description: 'Read one content item in full: every editable field, its id, its status, and the version to send back with any change. preview_url opens it in the site\'s admin; a published item also has its public_url. published_at is when the item was first published: a draft that has one was published and then withdrawn, and only its status decides whether the public sees it.',
    input: z.strictObject({ type: contentTypeSchema, slug: z.string() }),
    async run({ type, slug }, { db, origin }) {
      const row = await getAdminRow(db, type, slug);
      if (!row) return { ok: false, reason: 'not_found', next: `There is no ${type} with the slug "${slug}". list_items shows what exists.` };
      return {
        ok: true,
        item: { id: row.id, type, status: row.status, published_at: row.published_at, updated_at: row.updated_at, ...fieldsOf(row) },
        version: String(row.revision ?? ''),
        preview_url: previewUrl(origin, type, row.slug),
        ...(row.status === 'published' ? { public_url: publicUrl(origin, type, row.slug) } : {}),
      };
    },
  }),
  list_tags: tool({
    kind: 'read',
    description: 'List every tag the site already uses, so an existing one can be reused instead of a near-duplicate.',
    input: z.strictObject({}),
    async run(_input, { db }) {
      return { ok: true, tags: await listTags(db) };
    },
  }),
  save_draft: tool({
    kind: 'write',
    traced: true,
    description: 'Create a draft, or change one. Nothing this tool saves is public. To create: type, slug, locale, title and the other fields. To change: id and version from get_item, and only the fields to change — the rest stay as they are. It refuses an item that is already published: that is publish_change.',
    input: z.strictObject({
      type: contentTypeSchema.optional().describe('For a new item.'),
      id: z.string().uuid().optional().describe('For a change: the item\'s id from get_item.'),
      version: z.string().optional().describe('For a change: the version get_item returned.'),
      ...changesShape,
    }),
    async run({ type, id, version, ...changes }, deps) {
      if (id) {
        if (!version) return { ok: false, reason: 'invalid_input', next: 'A change needs the version get_item returned.' };
        const found = await itemToChange(id, version, deps);
        if ('refusal' in found) return found.refusal;
        if (found.row.status === 'published') {
          return { ok: false, reason: 'published', type: found.row.content_type, slug: found.row.slug, next: 'This item is published, and save_draft never changes what is public. Use publish_change with action "update" (or "unpublish" first).' };
        }
        return saveChanged(found.row, changes, 'draft', 'saved', version, deps);
      }
      if (!type || !changes.slug || !changes.locale) {
        return { ok: false, reason: 'invalid_input', next: 'A new item needs type, slug and locale; a change to an existing one needs id and version.' };
      }
      const fresh = applyChanges(emptyFields(), changes);
      if (!fresh.ok) return { ...fresh, type, slug: changes.slug };
      // Insert only: a slug already taken is answered, never overwritten.
      const outcome = await publishContent(async () => deps.db, draftOf(type, fresh.fields as ItemFields, { status: 'draft' }), { kind: 'absent' });
      const result = resultOf(outcome, type, 'saved', deps);
      return result.ok ? result : { type, slug: changes.slug, ...result };
    },
  }),
  publish_change: tool({
    kind: 'write',
    traced: true,
    description: 'Change what the public sees, at once: "publish" a draft, "update" a published item (any field, its slug included), or "unpublish" it back to a draft. Takes id and version from get_item, the action, and — except for unpublish — the fields to change. The result carries the item\'s public address; after an unpublish that address answers not found. Nothing is ever deleted.',
    input: z.strictObject({
      id: z.string().uuid().describe('The item\'s id from get_item.'),
      version: z.string().describe('The version get_item returned.'),
      action: z.enum(['publish', 'update', 'unpublish']),
      ...changesShape,
    }),
    async run({ id, version, action, ...changes }, deps) {
      const found = await itemToChange(id, version, deps);
      if ('refusal' in found) return found.refusal;
      const { row } = found;
      const about = { type: row.content_type, slug: row.slug };
      const needs = action === 'publish' ? 'draft' : 'published';
      if (row.status !== needs) {
        return { ok: false, reason: 'wrong_status', ...about, next: `"${action}" needs a ${needs} item and this one is ${row.status}. ${row.status === 'draft' ? 'Use "publish".' : 'Use "update" or "unpublish".'}` };
      }
      if (action === 'unpublish' && Object.values(changes).some((value) => value !== undefined)) {
        return { ok: false, reason: 'invalid_input', ...about, next: '"unpublish" takes no fields. Unpublish first, then change the draft with save_draft.' };
      }
      const done = { publish: 'published', update: 'updated', unpublish: 'unpublished' }[action];
      const result = await saveChanged(row, changes, action === 'unpublish' ? 'draft' : 'published', done, version, deps);
      if (!result.ok) return result;

      // The save is done whatever happens next: the refresh can only be asked for, not awaited.
      let asked = true;
      try {
        deps.invalidate(CONTENT_TYPES[row.content_type].tag);
      } catch {
        asked = false;
      }
      return {
        ...result,
        public_url: publicUrl(deps.origin, row.content_type, String(result.slug)),
        refresh_requested: asked,
        ...(asked ? {} : { message: 'Saved. The refresh of the public pages could not be requested: they may show the previous version for up to about an hour.' }),
      };
    },
  }),
  get_upload_link: tool({
    kind: 'write',
    description: 'Get the address of the page where the site owner uploads images for an item. Decide the item\'s slug first — it names the folder; the item need not exist yet. Give the address to the owner: they open it signed in to the admin, choose the images, and say when they are done. Then call list_uploads. Uploading changes no item.',
    input: z.strictObject({ type: contentTypeSchema, slug: z.string() }),
    async run({ type, slug }, { origin }) {
      return isValidSlug(slug) ? { ok: true, url: `${origin}/admin/upload/${type}/${slug}` } : BAD_SLUG;
    },
  }),
  list_uploads: tool({
    kind: 'write',
    description: 'List the images uploaded for an item, oldest first: each with its address (url), storage path, file name and upload time, followed by one small picture per image in the same order, to tell them apart. Use url as a cover or in the body (![alt](url)); a gallery image takes public_url = url and storage_path = path. When next_cursor is present there are more: call again with it. If a picture cannot be made the call fails and sends no pictures at all, so none can be taken for another; the list is still in the result.',
    // Fifteen digits: every offset the tool can hand out is one it takes back.
    input: z.strictObject({ type: contentTypeSchema, slug: z.string(), cursor: z.string().regex(/^\d{1,15}$/).optional() }),
    async run({ type, slug, cursor }, { storage }) {
      if (!isValidSlug(slug)) return BAD_SLUG;
      const folder = `${type}/${slug}`;
      const offset = Number(cursor ?? 0);
      // One more than a page holds, to know whether there is a next page.
      let found: Awaited<ReturnType<MediaStorage['list']>>;
      try {
        found = await storage.list(folder, { limit: UPLOADS_PAGE_SIZE + 1, offset });
      } catch {
        return { ok: false, reason: 'storage_unavailable', next: 'The uploads could not be listed. Call again shortly.' };
      }
      const page = found.slice(0, UPLOADS_PAGE_SIZE);
      const pictures = await Promise.all(page.map((entry) => storage.thumbnail(`${folder}/${entry.name}`).catch(() => null)));
      const listing = {
        images: page.map((entry) => ({ url: storage.publicUrl(`${folder}/${entry.name}`), path: `${folder}/${entry.name}`, name: entry.name, uploaded_at: entry.created_at })),
        ...(found.length > UPLOADS_PAGE_SIZE ? { next_cursor: String(offset + UPLOADS_PAGE_SIZE) } : {}),
      };
      // The pictures are told apart by their order alone, so one missing would shift every later one onto
      // the wrong file. All of them or none: the list is sent either way, so one unreadable file blocks nothing.
      const failed = page.filter((_, index) => pictures[index] === null).map((entry) => entry.name);
      if (failed.length) {
        return { ok: false, reason: 'thumbnails_failed', failed, ...listing, next: 'No pictures were sent, because one could not be made for the files in `failed`. Call again; if the same files fail again, go by file name and upload time and ask the owner which image is which, or to upload those files again.' };
      }
      return { ok: true, ...listing, thumbnails: pictures };
    },
  }),
};

/** The tools a switch position offers, by name. */
export function toolsFor(mode: ConnectorMode): string[] {
  if (mode === 'off') return [];
  return Object.entries(TOOLS).filter(([, definition]) => mode === 'full' || definition.kind === 'read').map(([name]) => name);
}

async function dispatch(name: string, input: unknown, deps: ToolDeps): Promise<ToolResult> {
  if (deps.mode === 'off') return { ok: false, reason: 'connector_off', next: 'The connector is switched off. Only the site owner can switch it on.' };
  if (!toolsFor(deps.mode).includes(name)) return { ok: false, reason: 'not_available', next: `"${name}" is not available. Available: ${toolsFor(deps.mode).join(', ')}.` };
  const parsed = TOOLS[name].input.safeParse(input ?? {});
  if (!parsed.success) {
    return { ok: false, reason: 'invalid_input', errors: Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join('.') || 'input', issue.message])), next: 'Correct the fields named in errors and call again.' };
  }
  return TOOLS[name].run(parsed.data, deps);
}

/**
 * The one line a write call leaves. A caller's words reach it only as a content type or a well-formed slug:
 * anything else a caller put in those fields — a sentence, a pasted token — is left out, not shortened.
 */
export function traceLine(tool: string, about: { type?: unknown; slug?: unknown }, result: string): string {
  return JSON.stringify({
    time: new Date().toISOString(),
    tool,
    type: contentTypeSchema.safeParse(about.type).success ? about.type : null,
    slug: typeof about.slug === 'string' && isValidSlug(about.slug) ? about.slug : null,
    result,
  });
}

/**
 * The write calls a request body asks for, by tool name. The route needs them for the calls that never reach
 * a tool — refused by the protocol layer for their shape, or not offered at this switch position — which
 * leave their line there (REQ §5.6 rule 3).
 */
export function tracedCalls(body: string): { name: string; input: Record<string, unknown> }[] {
  let sent: unknown;
  try {
    sent = JSON.parse(body);
  } catch {
    return [];
  }
  return (Array.isArray(sent) ? sent : [sent]).flatMap((message) => {
    const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown; arguments?: unknown } | null };
    const name = params?.name;
    if (method !== 'tools/call' || typeof name !== 'string' || !Object.hasOwn(TOOLS, name) || !TOOLS[name].traced) return [];
    const input = params?.arguments;
    return [{ name, input: input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {} }];
  });
}

/** One call. A refusal is a result the model can read and act on, never a thrown error. */
export async function callTool(name: string, input: unknown, deps: ToolDeps): Promise<ToolResult> {
  if (!Object.hasOwn(TOOLS, name) || !TOOLS[name].traced) return dispatch(name, input, deps);

  // The one place a write call ends, accepted, refused or failed — and so the one place its line is written.
  let result: ToolResult | undefined;
  try {
    result = await dispatch(name, input, deps);
    return result;
  } finally {
    const sent = (input ?? {}) as Record<string, unknown>;
    deps.log(traceLine(name, { type: result?.type ?? sent.type, slug: result?.slug ?? sent.slug }, !result ? 'error' : result.ok ? String(result.result) : result.reason));
  }
}

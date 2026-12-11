import 'server-only';

import { z } from 'zod';

import { stringMetadata } from '@/lib/content-row';
import { CONTENT_TYPES } from '@/lib/content-types';
import { getAdminRow, listAdminSummaries, listTags, type ContentClient } from '@/lib/server/content-repo';
import { contentStatusSchema, contentTypeSchema, type ContentType } from '@/lib/server/database.types';
import type { ConnectorMode } from './state';

export { readMode, type ConnectorMode } from './state';

// What Claude can do on this site, all of it: the tools below and nothing else. One table says what each
// tool is, which switch positions offer it, and how it runs; the list a client sees and the dispatch of a
// call are both read from it, so a tool that is not listed cannot be called (mcp-publishing DESIGN §4).

/** What a tool is handed. The route builds it per call; a test passes fakes. */
export type ToolDeps = {
  mode: ConnectorMode;
  /** Reads as the connector account: row-level security decides what it sees. */
  readClient: ContentClient;
  /** The site's public origin, for the addresses a result carries. */
  origin: string;
};

export type ToolResult = { ok: true; [key: string]: unknown } | { ok: false; reason: string; next?: string; [key: string]: unknown };

/** The item's fields as a tool names them → as the publishing core names them (the admin form's names). */
export const FIELDS = {
  slug: 'slug', title: 'title', locale: 'lang', summary: 'summary', body: 'content', tags: 'tags', cover: 'cover',
  display_date: 'displayDate', seo_title: 'seoTitle', seo_description: 'seoDescription', images: 'images', links: 'links',
} as const;
export const EDITABLE_FIELDS = Object.keys(FIELDS) as (keyof typeof FIELDS)[];

type Row = NonNullable<Awaited<ReturnType<typeof getAdminRow>>> & {
  gallery_images?: { storage_path: string; public_url: string; alt_text: string | null; sort_order: number; captured_at: string | null }[] | null;
  project_links?: { label: string; url: string; link_type: string }[] | null;
};

// The row as a tool shows it: every editable field under its tool name, whatever the type, plus what a
// reader needs to act on it next.
function itemOf(type: ContentType, row: Row) {
  return {
    id: row.id,
    type,
    status: row.status,
    published_at: row.published_at,
    updated_at: row.updated_at,
    slug: row.slug,
    title: row.title,
    locale: row.locale,
    summary: row.summary ?? null,
    body: row.body_markdown,
    tags: (row.content_item_tags ?? []).map((entry) => entry.content_tags?.name).filter((name): name is string => Boolean(name)),
    cover: row.cover_image_url ?? null,
    display_date: stringMetadata(row.extra_metadata, 'displayDate') ?? null,
    seo_title: row.seo_title ?? null,
    seo_description: row.seo_description ?? null,
    images: [...(row.gallery_images ?? [])].sort((a, b) => a.sort_order - b.sort_order).map(({ storage_path, public_url, alt_text, captured_at }) => ({ storage_path, public_url, alt_text, captured_at })),
    links: (row.project_links ?? []).map(({ label, url, link_type }) => ({ label, url, link_type })),
  };
}

const previewUrl = (origin: string, type: ContentType, slug: string) => `${origin}/admin/content/${type}/${encodeURIComponent(slug)}?preview=1`;
// Unprefixed: the site sends each visitor to their own language.
const publicUrl = (origin: string, type: ContentType, slug: string) => `${origin}/${CONTENT_TYPES[type].section}/${encodeURIComponent(slug)}`;

type Tool<S extends z.ZodType = z.ZodType> = {
  kind: 'read' | 'write';
  description: string;
  input: S;
  run: (input: z.infer<S>, deps: ToolDeps) => Promise<ToolResult>;
};
const tool = <S extends z.ZodType>(definition: Tool<S>) => definition as unknown as Tool;

export const TOOLS: Record<string, Tool> = {
  list_items: tool({
    kind: 'read',
    description: 'List the site\'s content items, drafts and published alike, optionally only one type or one status. Each entry has its id, type, slug, language, title, status and last-modified time; read one with get_item.',
    input: z.object({ type: contentTypeSchema.optional(), status: contentStatusSchema.optional() }),
    async run({ type, status }, { readClient }) {
      const types = type ? [type] : (Object.keys(CONTENT_TYPES) as ContentType[]);
      const lists = await Promise.all(types.map(async (each) => (await listAdminSummaries(readClient, each)).map((row) => ({ id: row.id, type: each, slug: row.slug, locale: row.locale, title: row.title, status: row.status, updated_at: row.updated_at }))));
      return { ok: true, items: lists.flat().filter((entry) => !status || entry.status === status) };
    },
  }),
  get_item: tool({
    kind: 'read',
    description: 'Read one content item in full: every editable field, its id, its status, and the version to send back with any change. preview_url opens it in the site\'s admin; a published item also has its public_url.',
    input: z.object({ type: contentTypeSchema, slug: z.string() }),
    async run({ type, slug }, { readClient, origin }) {
      const row = (await getAdminRow(readClient, type, slug)) as Row | null;
      if (!row) return { ok: false, reason: 'not_found', next: `There is no ${type} with the slug "${slug}". list_items shows what exists.` };
      return {
        ok: true,
        item: itemOf(type, row),
        version: String(row.revision ?? ''),
        preview_url: previewUrl(origin, type, row.slug),
        ...(row.status === 'published' ? { public_url: publicUrl(origin, type, row.slug) } : {}),
      };
    },
  }),
  list_tags: tool({
    kind: 'read',
    description: 'List every tag the site already uses, so an existing one can be reused instead of a near-duplicate.',
    input: z.object({}),
    async run(_input, { readClient }) {
      return { ok: true, tags: await listTags(readClient) };
    },
  }),
};

/** The tools a switch position offers, by name. */
export function toolsFor(mode: ConnectorMode): string[] {
  if (mode === 'off') return [];
  return Object.entries(TOOLS).filter(([, definition]) => mode === 'full' || definition.kind === 'read').map(([name]) => name);
}

/** One call. A refusal is a result the model can read and act on, never a thrown error. */
export async function callTool(name: string, input: unknown, deps: ToolDeps): Promise<ToolResult> {
  if (deps.mode === 'off') return { ok: false, reason: 'connector_off', next: 'The connector is switched off. Only the site owner can switch it on.' };
  if (!toolsFor(deps.mode).includes(name)) return { ok: false, reason: 'not_available', next: `"${name}" is not available. Available: ${toolsFor(deps.mode).join(', ')}.` };
  const parsed = TOOLS[name].input.safeParse(input ?? {});
  if (!parsed.success) {
    return { ok: false, reason: 'invalid_input', errors: Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join('.') || 'input', issue.message])), next: 'Correct the fields named in errors and call again.' };
  }
  return TOOLS[name].run(parsed.data, deps);
}

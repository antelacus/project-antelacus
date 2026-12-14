import 'server-only';

import { z } from 'zod';

import { locales } from '@/i18n/routing';
import { stringMetadata } from '@/lib/content-row';
import { CONTENT_TYPES } from '@/lib/content-types';
import { byAlbumOrder } from '@/lib/photo-types';
import type { AnyRow } from '@/lib/server/content-repo';
import { projectLinkTypeSchema, type ContentStatus, type ContentType } from '@/lib/server/database.types';

// A content item as a tool shows it and takes it: every field the editor edits, under one name each, the
// same for all four types (mcp-publishing DESIGN §4).

/** The item's fields as a tool names them → as the publishing core names them (the admin form's names). */
export const FIELDS = {
  slug: 'slug', title: 'title', locale: 'lang', summary: 'summary', body: 'content', tags: 'tags', cover: 'cover',
  display_date: 'displayDate', seo_title: 'seoTitle', seo_description: 'seoDescription', images: 'images', links: 'links',
} as const;
export const EDITABLE_FIELDS = Object.keys(FIELDS) as (keyof typeof FIELDS)[];

const image = z.strictObject({ storage_path: z.string(), public_url: z.string(), alt_text: z.string().nullable().optional(), captured_at: z.string().nullable().optional() });
const link = z.strictObject({ label: z.string(), url: z.string(), link_type: projectLinkTypeSchema });
const clearable = (what: string) => z.string().nullable().optional().describe(`${what} null clears it.`);

// What a write may carry. Only the shape is checked here: what a value may be is the publishing core's to
// say, so a refusal reads the same as the admin form's.
export const changesShape = {
  slug: z.string().optional().describe('Lowercase letters, digits and hyphens; part of the public address.'),
  title: z.string().optional(),
  locale: z.string().optional().describe(`The language the item is written in: one of ${locales.join(', ')}.`),
  summary: clearable('One or two sentences shown in lists.'),
  body: z.string().optional().describe('The whole body, in Markdown. Give this or body_replace, never both.'),
  body_replace: z.strictObject({ find: z.string().min(1), replace: z.string() }).optional()
    .describe('Change one passage and keep the rest: `find` is matched literally and must occur exactly once in the stored body.'),
  tags: z.array(z.string()).optional().describe('The complete list of tag names; replaces the current list. list_tags shows the names already in use.'),
  cover: clearable('Cover image: a path on this site or an address from list_uploads.'),
  display_date: clearable('A date to show in place of the publication date.'),
  seo_title: clearable('Title for search engines, when it should differ.'),
  seo_description: clearable('Description for search engines.'),
  images: z.array(image).optional().describe('Gallery only: the complete album, in display order; replaces the current one.'),
  links: z.array(link).optional().describe('Project only: the complete list of links; replaces the current one.'),
};
export type Changes = z.infer<z.ZodObject<typeof changesShape>>;

export type ItemFields = {
  slug: string; title: string; locale: string; summary: string | null; body: string; tags: string[]; cover: string | null;
  display_date: string | null; seo_title: string | null; seo_description: string | null;
  images: z.infer<typeof image>[]; links: z.infer<typeof link>[];
};

export const emptyFields = (): ItemFields => ({
  slug: '', title: '', locale: '', summary: null, body: '', tags: [], cover: null, display_date: null, seo_title: null, seo_description: null, images: [], links: [],
});

type RelationRows = {
  gallery_images?: { storage_path: string; public_url: string; alt_text: string | null; sort_order: number; captured_at: string | null; created_at: string }[] | null;
  project_links?: { label: string; url: string; link_type: z.infer<typeof projectLinkTypeSchema> }[] | null;
};

export function fieldsOf(row: Omit<AnyRow, 'content_type'>): ItemFields {
  const relations = row as RelationRows;
  return {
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
    // The order the public album shows, ties included: a save fixes every position, so a different order here would move images.
    images: [...(relations.gallery_images ?? [])].sort(byAlbumOrder).map(({ storage_path, public_url, alt_text, captured_at }) => ({ storage_path, public_url, alt_text, captured_at })),
    links: (relations.project_links ?? []).map(({ label, url, link_type }) => ({ label, url, link_type })),
  };
}

/** The stored fields with the changes laid over them: what was not sent stays, a list sent replaces the list. */
export function applyChanges(current: ItemFields, changes: Changes): { ok: true; fields: ItemFields } | { ok: false; reason: string; next: string } {
  const { body: wholeBody, body_replace: passage, ...rest } = changes;
  if (wholeBody !== undefined && passage) return { ok: false, reason: 'two_body_forms', next: 'Give body or body_replace, not both.' };

  let body = wholeBody ?? current.body;
  if (passage) {
    // Every place the passage starts, overlapping ones too: "ana" is in "banana" twice.
    const starts: number[] = [];
    for (let at = current.body.indexOf(passage.find); at !== -1; at = current.body.indexOf(passage.find, at + 1)) starts.push(at);
    if (starts.length !== 1) {
      return { ok: false, reason: 'passage_not_unique', next: `\`find\` occurs ${starts.length} times in the stored body and must occur exactly once. Read the item again and quote a longer passage.` };
    }
    body = current.body.slice(0, starts[0]) + passage.replace + current.body.slice(starts[0] + passage.find.length);
  }
  const sent = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
  return { ok: true, fields: { ...current, ...sent, body } };
}

/** The whole item as the publishing core takes it. The metadata the editor does not show rides along untouched. */
export function draftOf(type: ContentType, fields: ItemFields, rest: { id?: string; status: ContentStatus; metadata?: Record<string, unknown> }) {
  return {
    type,
    id: rest.id,
    status: rest.status,
    metadata: rest.metadata,
    slug: fields.slug,
    title: fields.title,
    lang: fields.locale,
    summary: fields.summary ?? '',
    content: fields.body,
    tags: fields.tags,
    cover: fields.cover ?? '',
    displayDate: fields.display_date ?? '',
    seoTitle: fields.seo_title ?? '',
    seoDescription: fields.seo_description ?? '',
    images: fields.images,
    links: fields.links,
  };
}

const TOOL_NAME_OF = Object.fromEntries(Object.entries(FIELDS).map(([tool, core]) => [core, tool]));
/** The core's errors, by the field names a tool caller used. */
export const errorsByToolField = (errors: Record<string, string>) =>
  Object.fromEntries(Object.entries(errors).map(([field, message]) => [TOOL_NAME_OF[field] ?? field, message]));

export const previewUrl = (origin: string, type: ContentType, slug: string) => `${origin}/admin/content/${type}/${encodeURIComponent(slug)}?preview=1`;
// Unprefixed: the site sends each visitor to their own language.
export const publicUrl = (origin: string, type: ContentType, slug: string) => `${origin}/${CONTENT_TYPES[type].section}/${encodeURIComponent(slug)}`;

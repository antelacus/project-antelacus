import 'server-only';

import { z } from 'zod';

import { locales } from '@/i18n/routing';
import { isAllowedImageUrl, isSafeExternalUrl, isValidSlug } from '@/lib/content-slug';
import { isDisplayDate, isTimestamp } from '@/lib/iso-date';
import { imageUrlsOf } from '@/lib/markdown/image-urls';
import { saveContent, type ContentClient, type SaveExpectation, type SaveOutcome } from '@/lib/server/content-repo';
import { contentStatusSchema, contentTypeSchema, projectLinkTypeSchema } from '@/lib/server/database.types';
import { ReadOnlyEnvironment } from '@/lib/server/supabase-env';

// The one path a content item takes into the database, whoever sends it: the admin form and the connector
// both hand a whole item here, so what is accepted and what is refused cannot differ between them. It
// validates and saves; it does not know its caller, fetch a credential, or touch the cache.

const NOT_AN_IMAGE_HERE = 'must be an image on this site or in the storage bucket';

const contentSchema = z.object({
  type: contentTypeSchema,
  id: z.string().uuid().optional(),
  slug: z.string().trim().refine(isValidSlug, 'lowercase letters, digits and hyphens only (max 80)'),
  title: z.string().trim().min(1, 'required'),
  summary: z.string().trim().optional(),
  content: z.string(),
  // The form's tag field is a comma-separated list: a name with a comma would come back from it as two tags.
  tags: z.array(z.string().refine((tag) => !tag.includes(','), 'a tag name cannot contain a comma')),
  lang: z.string().refine((value) => (locales as readonly string[]).includes(value), 'not a supported language'),
  cover: z.string().trim().optional(),
  displayDate: z.string().trim().refine((value) => value === '' || isDisplayDate(value), 'a date: YYYY-MM-DD, with a time if wanted, or only a year or a year and month').optional(),
  seoTitle: z.string().trim().optional(),
  seoDescription: z.string().trim().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  images: z.array(z.object({
    storage_path: z.string().min(1),
    public_url: z.string().refine(isAllowedImageUrl, NOT_AN_IMAGE_HERE),
    alt_text: z.string().nullable().optional(),
    captured_at: z.string().refine((value) => value === '' || isTimestamp(value), 'a date: YYYY-MM-DD, with a time if wanted').nullable().optional(),
  })).default([]),
  links: z.array(z.object({
    label: z.string().trim().min(1, 'a link needs a label'),
    url: z.string().trim().refine(isSafeExternalUrl, 'links must be http(s)'),
    link_type: projectLinkTypeSchema,
  })).default([]),
  status: contentStatusSchema,
}).superRefine((value, ctx) => {
  // An album's text is its summary; every other type needs a body.
  if (value.type !== 'gallery' && value.content.trim() === '') ctx.addIssue({ code: 'custom', path: ['content'], message: 'required' });
  // The database would store either on any type; no page and no editor would ever show them again.
  if (value.type !== 'gallery' && value.images.length) ctx.addIssue({ code: 'custom', path: ['images'], message: 'only an album has images' });
  if (value.type !== 'project' && value.links.length) ctx.addIssue({ code: 'custom', path: ['links'], message: 'only a project has links' });
  if (value.cover && !isAllowedImageUrl(value.cover)) ctx.addIssue({ code: 'custom', path: ['cover'], message: NOT_AN_IMAGE_HERE });
  // next/image and the Content-Security-Policy admit no other origin: an image from elsewhere would be a broken page.
  const foreign = imageUrlsOf(value.content).find((url) => !isAllowedImageUrl(url));
  if (foreign) ctx.addIssue({ code: 'custom', path: ['content'], message: `an image in the body ${NOT_AN_IMAGE_HERE}: ${foreign}` });
});

export type ContentDraft = z.infer<typeof contentSchema>;

/** Errors by field, the first one per field: the form shows them beside the field, a tool lists them. */
export function validateContent(input: unknown): { ok: true; item: ContentDraft } | { ok: false; errors: Record<string, string> } {
  const parsed = contentSchema.safeParse(input);
  if (parsed.success) return { ok: true, item: parsed.data };
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) errors[String(issue.path[0] ?? 'form')] ??= issue.message;
  return { ok: false, errors };
}

export type PublishOutcome =
  | SaveOutcome
  | { ok: false; reason: 'invalid'; errors: Record<string, string> }
  | { ok: false; reason: 'read_only' };

/**
 * `client` is asked for only once the item is valid, so a mistake is reported the same way where nothing
 * can be saved (staging has no service-role key). Image order is the order given.
 */
export async function publishContent(client: () => Promise<ContentClient>, input: unknown, expectation: SaveExpectation = { kind: 'none' }): Promise<PublishOutcome> {
  const checked = validateContent(input);
  if (!checked.ok) return { ok: false, reason: 'invalid', errors: checked.errors };
  const { type, images, ...item } = checked.item;

  let db: ContentClient;
  try {
    db = await client();
  } catch (error) {
    if (error instanceof ReadOnlyEnvironment) return { ok: false, reason: 'read_only' };
    throw error;
  }
  return saveContent(db, type, { ...item, images: images.map((image, index) => ({ ...image, sort_order: index })) }, expectation);
}

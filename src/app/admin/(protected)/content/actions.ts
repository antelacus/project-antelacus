'use server';

import { updateTag } from 'next/cache';
import { redirect } from 'next/navigation';

import { CONTENT_TYPES } from '@/lib/content-types';
import { getAdminServiceRoleClient, requireAdminUser } from '@/lib/server/admin-auth';
import { contentTypeSchema } from '@/lib/server/database.types';
import { publishContent } from '@/lib/server/publishing';
import { READ_ONLY_MESSAGE } from '@/lib/server/supabase-env';

export type SaveState = { errors: Record<string, string>; message?: string } | null;

// The form's own part: three fields arrive as JSON text. What the values may be is the publishing core's to say.
function parseJson(raw: string | undefined, fallback: unknown): { ok: true; value: unknown } | { ok: false } {
  if (!raw) return { ok: true, value: fallback };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

const field = (formData: FormData, name: string) => {
  const value = formData.get(name);
  return typeof value === 'string' ? value : undefined;
};

export async function saveContentAction(_previous: SaveState, formData: FormData): Promise<SaveState> {
  const type = contentTypeSchema.safeParse(field(formData, 'type'));
  if (!type.success) return { errors: { type: 'unknown content type' } };
  await requireAdminUser(`/admin/content/${type.data}`);

  const text = (name: string) => field(formData, name);
  const json = { metadata: parseJson(text('metadata'), {}), images: parseJson(text('images'), []), links: parseJson(text('links'), []) };
  const broken = Object.entries(json).filter(([, parsed]) => !parsed.ok).map(([name]) => [name, 'not valid JSON']);
  if (broken.length) return { errors: Object.fromEntries(broken) };
  const value = (name: keyof typeof json) => (json[name] as { value: unknown }).value;

  // Both buttons say which; a submission that says neither must not be taken for "draft", which on a
  // published item is a retraction.
  const intent = text('intent');
  if (intent !== 'draft' && intent !== 'publish') return { errors: {}, message: 'Not saved: the form did not say whether to publish.' };
  const status = intent === 'publish' ? 'published' : 'draft';
  let outcome: Awaited<ReturnType<typeof publishContent>>;
  try {
    outcome = await publishContent(() => getAdminServiceRoleClient({ kind: 'session', nextPath: `/admin/content/${type.data}` }), {
      type: type.data,
      id: text('id') || undefined,
      slug: text('slug') ?? '',
      title: text('title') ?? '',
      summary: text('summary'),
      content: text('content') ?? '',
      tags: text('tags')?.split(',') ?? [],
      lang: text('lang') ?? '',
      cover: text('cover'),
      displayDate: text('displayDate'),
      status,
      seoTitle: text('seoTitle'),
      seoDescription: text('seoDescription'),
      metadata: value('metadata'),
      images: value('images'),
      links: value('links'),
    });
  } catch (error) {
    // The transaction rolled back; nothing was written. The form keeps what was typed.
    return { errors: {}, message: error instanceof Error ? error.message : 'Could not save' };
  }
  if (!outcome.ok) {
    if (outcome.reason === 'invalid') return { errors: outcome.errors };
    if (outcome.reason === 'read_only') return { errors: {}, message: READ_ONLY_MESSAGE };
    // The form sets no expectation, so these cannot come back; said plainly if they ever do.
    return { errors: {}, message: `Could not save: ${outcome.reason.replace('_', ' ')}` };
  }
  const saved = outcome;

  // Every page showing this type reads it through this tag. updateTag, not revalidateTag('max'): the
  // latter serves the stale page once and refreshes behind it, so the author's own change would show
  // on the second visit; updateTag expires the tag so the very next request is fresh (REQ §5.3 rule 6).
  // If it throws, the save has still happened — the editor says so and the pages refresh within the
  // cache lifetime.
  let stale = '';
  try {
    updateTag(CONTENT_TYPES[type.data].tag);
  } catch {
    stale = '&stale=1';
  }
  redirect(`/admin/content/${type.data}/${encodeURIComponent(saved.slug)}?saved=${status}${stale}`);
}

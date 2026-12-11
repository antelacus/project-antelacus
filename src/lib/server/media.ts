import 'server-only';

import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { ContentType, Database } from '@/lib/server/database.types';
import { getAdminServiceRoleClient } from './admin-auth';

// Uploads go to the `media` bucket, under <type>/<slug>/, with a random prefix so re-uploading a
// file of the same name never overwrites — and never collides with an image a page already shows.
export const MEDIA_BUCKET = 'media';
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
// Body images are plain <img> tags (the Markdown renderer's output), not next/image, so what sits in the
// bucket is what browsers get. A phone's HEIC would show only in Safari: photos (HEIC, HEIF, JPEG) are
// therefore re-encoded as JPEG at most PHOTO_LONG_EDGE wide before upload. PNG, WebP, GIF, AVIF are
// stored as they are (a screenshot's text must not be smeared; an animation must stay one).
export const PHOTO_LONG_EDGE = 2400;
export const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

export class UploadRejected extends Error {}

export type UploadedImage = { url: string; path: string };

const safeName = (name: string) =>
  name.toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'image';

export async function uploadImage(input: { type: ContentType; slug: string; file: File }): Promise<UploadedImage> {
  const { type, slug, file } = input;
  const extension = IMAGE_TYPES[file.type];
  if (!extension) throw new UploadRejected(`Not an accepted image type: ${file.type || 'unknown'}`);
  if (file.size > MAX_IMAGE_BYTES) throw new UploadRejected(`Larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  if (file.size === 0) throw new UploadRejected('The file is empty');

  const client = await getAdminServiceRoleClient({ kind: 'session', nextPath: '/admin' });
  const prepared = await prepareImage(Buffer.from(await file.arrayBuffer()), file.type, extension);
  const path = `${type}/${slug}/${randomBytes(4).toString('hex')}-${safeName(file.name)}.${prepared.extension}`;
  const { error } = await client.storage
    .from(MEDIA_BUCKET)
    .upload(path, prepared.bytes, { contentType: prepared.contentType, upsert: false });
  if (error) throw new Error(`Upload failed: ${error.message}`);

  return { url: client.storage.from(MEDIA_BUCKET).getPublicUrl(path).data.publicUrl, path };
}

const PHOTO_TYPES = new Set(['image/heic', 'image/heif', 'image/jpeg']);

// Photos come back as JPEG no wider than PHOTO_LONG_EDGE, EXIF orientation applied; everything else untouched.
export async function prepareImage(bytes: Buffer, contentType: string, extension: string): Promise<{ bytes: Buffer; contentType: string; extension: string }> {
  if (!PHOTO_TYPES.has(contentType)) return { bytes, contentType, extension };
  const out = await sharp(bytes)
    .rotate()
    .resize({ width: PHOTO_LONG_EDGE, height: PHOTO_LONG_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
  return { bytes: out, contentType: 'image/jpeg', extension: 'jpg' };
}

// Reading uploads back (the connector's list_uploads): how many at a time, and how large the picture of
// each that travels with the list — enough to tell one image from another, small enough to send several.
export const UPLOADS_PAGE_SIZE = 8;
export const THUMBNAIL_LONG_EDGE = 320;
const THUMBNAIL_FETCH_MS = 8000;

/** What reading uploads back needs of the bucket. */
export type MediaStorage = {
  /** The files under `<type>/<slug>`, oldest first. */
  list: (folder: string, page: { limit: number; offset: number }) => Promise<{ name: string; created_at: string | null }[]>;
  thumbnail: (path: string) => Promise<{ mimeType: string; data: string }>;
  publicUrl: (path: string) => string;
};

// The bucket is public to read, so any client lists it; nothing here writes.
export function mediaStorage(client: SupabaseClient<Database>): MediaStorage {
  const bucket = client.storage.from(MEDIA_BUCKET);
  const publicUrl = (path: string) => bucket.getPublicUrl(path).data.publicUrl;
  return {
    publicUrl,
    async list(folder, { limit, offset }) {
      const { data, error } = await bucket.list(folder, { limit, offset, sortBy: { column: 'created_at', order: 'asc' } });
      if (error) throw new Error(`Listing uploads failed: ${error.message}`);
      return (data ?? []).map((entry) => ({ name: entry.name, created_at: entry.created_at ?? null }));
    },
    // Made per call and never stored. JPEG on white: every client shows it, whatever the original was.
    async thumbnail(path) {
      const res = await fetch(publicUrl(path), { signal: AbortSignal.timeout(THUMBNAIL_FETCH_MS), cache: 'no-store' });
      if (!res.ok) throw new Error(`Fetching ${path} answered ${res.status}`);
      const small = await sharp(Buffer.from(await res.arrayBuffer()))
        .rotate()
        .resize({ width: THUMBNAIL_LONG_EDGE, height: THUMBNAIL_LONG_EDGE, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 70 })
        .toBuffer();
      return { mimeType: 'image/jpeg', data: small.toString('base64') };
    },
  };
}

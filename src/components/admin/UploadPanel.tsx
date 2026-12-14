'use client';

import { useState } from 'react';

type Upload = { key: string; name: string; state: 'waiting' | 'uploading' | 'done' | 'failed'; message?: string };

const LABEL: Record<Upload['state'], string> = { waiting: 'Waiting', uploading: 'Uploading…', done: 'Uploaded', failed: 'Not uploaded' };

// One request per image, one after another: an image that is refused says why on its own line and the
// others go on.
export default function UploadPanel({ type, slug }: { type: string; slug: string }) {
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [busy, setBusy] = useState(false);
  const patch = (key: string, change: Partial<Upload>) => setUploads((all) => all.map((upload) => (upload.key === key ? { ...upload, ...change } : upload)));

  const send = async (files: File[]) => {
    const stamp = Date.now();
    const batch = files.map((file, index): Upload => ({ key: `${stamp}-${index}`, name: file.name, state: 'waiting' }));
    setUploads((all) => [...all, ...batch]);
    setBusy(true);
    for (const [index, file] of files.entries()) {
      const { key } = batch[index];
      patch(key, { state: 'uploading' });
      try {
        const body = new FormData();
        body.set('file', file);
        body.set('type', type);
        body.set('slug', slug);
        const res = await fetch('/api/admin/upload', { method: 'POST', body });
        const answer = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
        if (!res.ok || !answer.url) throw new Error(answer.error ?? `Upload failed (${res.status})`);
        patch(key, { state: 'done' });
      } catch (error) {
        patch(key, { state: 'failed', message: error instanceof Error ? error.message : 'Upload failed' });
      }
    }
    setBusy(false);
  };

  const done = uploads.filter((upload) => upload.state === 'done').length;

  return (
    <div style={{ display: 'grid', gap: '1rem' }}>
      <label style={{ display: 'grid', gap: '0.5rem' }}>
        <span>Images</span>
        <input
          type="file"
          accept="image/*"
          multiple
          disabled={busy}
          style={{ maxWidth: '100%' }}
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            if (files.length) void send(files);
          }}
        />
      </label>

      <p role="status" style={{ margin: 0 }}>{uploads.length ? `${done} of ${uploads.length} uploaded` : 'Nothing chosen yet.'}</p>

      {uploads.length > 0 && (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '0.5rem' }}>
          {uploads.map((upload) => (
            <li key={upload.key} data-upload-state={upload.state} className={upload.state === 'failed' ? 'admin-notice admin-notice-error' : 'admin-notice'} style={{ overflowWrap: 'anywhere' }}>
              <strong>{LABEL[upload.state]}</strong> — {upload.name}{upload.message ? `: ${upload.message}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

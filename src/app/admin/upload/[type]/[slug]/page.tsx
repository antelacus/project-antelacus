import { notFound } from 'next/navigation';

import UploadPanel from '@/components/admin/UploadPanel';
import { isValidSlug } from '@/lib/content-slug';
import { requireAdminUser } from '@/lib/server/admin-auth';
import { contentTypeSchema } from '@/lib/server/database.types';

export const metadata = { title: 'Upload images · Admin' };

// Where images enter the site for the connector (mcp-publishing REQ §5.5): the owner picks them here, the client
// reads them back and places them. It uploads and changes no item. Outside the (protected) group on
// purpose: that layout sends a signed-out visitor to the login page with the admin's front page as the
// way back, and whichever redirect lands first wins — here the way back must be this page.
export default async function UploadPage({ params }: { params: Promise<{ type: string; slug: string }> }) {
  const { type: rawType, slug } = await params;
  const type = contentTypeSchema.safeParse(rawType);
  if (!type.success || !isValidSlug(slug)) notFound();
  await requireAdminUser(`/admin/upload/${type.data}/${slug}`);

  return (
    <div className="content-container content-container-standard">
      <section style={{ maxWidth: '34rem', margin: '0 auto', border: '1px solid rgba(29, 29, 27, 0.16)', borderRadius: '12px', padding: '1.5rem', background: 'rgba(249, 248, 246, 0.96)' }}>
        <p style={{ marginBottom: '0.75rem', color: 'var(--color-seal)', fontSize: '0.95rem' }}>Connector</p>
        <h1 style={{ marginTop: 0 }}>Upload images</h1>
        <p style={{ marginBottom: '1.5rem', overflowWrap: 'anywhere' }}>
          For the {type.data} <code>{slug}</code>. Choose the images, wait until each says uploaded, then tell the assistant that asked for them.
          Nothing on the site changes until the assistant places them.
        </p>
        <UploadPanel type={type.data} slug={slug} />
      </section>
    </div>
  );
}

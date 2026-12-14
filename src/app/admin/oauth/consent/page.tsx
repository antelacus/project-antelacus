import { connectorUrl } from '@/lib/server/connector/config';
import { answer } from './actions';

export const metadata = { title: 'Approve a connection · Admin' };

type ConsentPageProps = {
  searchParams: Promise<{ authorization_id?: string; error?: string }>;
};

const errorMessages: Record<string, string> = {
  credentials: 'Not approved. Check the connector account\'s email and password.',
  authorization: 'This request has expired or was already answered. Start the connection again from Claude.',
  callback: 'Not approved: this request would send its result somewhere other than Claude.',
  declined: 'Not approved.',
  unavailable: 'The connector is not available on this site.',
};

const field = { border: '1px solid rgba(29, 29, 27, 0.2)', borderRadius: '8px', padding: '0.75rem 0.875rem', background: '#fff' };

// Where Supabase Auth sends the browser when a client asks to be connected (mcp-publishing DESIGN §4).
// What is being approved can only be read after signing in, so the page asks first and the action checks.
export default async function ConsentPage({ searchParams }: ConsentPageProps) {
  const { authorization_id: authorizationId, error } = await searchParams;
  const available = Boolean(connectorUrl()) && Boolean(authorizationId);
  const message = error ? errorMessages[error] ?? errorMessages.authorization : !available ? errorMessages[connectorUrl() ? 'authorization' : 'unavailable'] : null;

  return (
    <div className="content-container content-container-standard">
      <section style={{ maxWidth: '34rem', margin: '0 auto', border: '1px solid rgba(29, 29, 27, 0.16)', borderRadius: '12px', padding: '2rem', background: 'rgba(249, 248, 246, 0.96)' }}>
        <p style={{ marginBottom: '0.75rem', color: 'var(--color-seal)', fontSize: '0.95rem' }}>Connector</p>
        <h1 style={{ marginTop: 0 }}>Approve a connection to this site</h1>
        <p style={{ marginBottom: '1.5rem' }}>
          A Claude client is asking to read and write this site&apos;s content. Approve only a connection you started
          yourself a moment ago, with the connector account — not your admin account.
        </p>

        {message && <p role="alert" className="admin-notice admin-notice-error" style={{ marginBottom: '1rem' }}>{message}</p>}

        {available && (
          <form action={answer} style={{ display: 'grid', gap: '1rem' }}>
            <input type="hidden" name="authorization_id" value={authorizationId} />
            <label style={{ display: 'grid', gap: '0.5rem' }}>
              <span>Connector account email</span>
              <input type="email" name="email" required autoComplete="username" style={field} />
            </label>
            <label style={{ display: 'grid', gap: '0.5rem' }}>
              <span>Password</span>
              <input type="password" name="password" required autoComplete="current-password" style={field} />
            </label>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <button type="submit" name="decision" value="approve" className="admin-button admin-button-primary">Approve</button>
              <button type="submit" name="decision" value="deny" className="admin-button">Deny</button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}

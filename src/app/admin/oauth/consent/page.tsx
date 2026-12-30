import { connectorUrl } from '@/lib/server/connector/config';
import { consentReview } from '@/lib/server/connector/consent';
import { answer, review } from './actions';
import { consentCookie } from './cookie';

export const metadata = { title: 'Approve a connection · Admin' };

type ConsentPageProps = {
  searchParams: Promise<{ authorization_id?: string; review?: string; error?: string }>;
};

const errorMessages: Record<string, string> = {
  credentials: 'Not approved. Check the connector account\'s email and password.',
  authorization: 'This request has expired or was already answered. Start the connection again from your client.',
  callback: 'The callback could not be verified. No result was sent to the client.',
  expired: 'This review is no longer available. Sign in again to review the request; if that fails, start the connection again from your client.',
  declined: 'Connection canceled. Earlier connections are still active.',
  unavailable: 'The connector is not available on this site.',
};

const field = { border: '1px solid rgba(29, 29, 27, 0.2)', borderRadius: '8px', padding: '0.75rem 0.875rem', background: '#fff' };

export default async function ConsentPage({ searchParams }: ConsentPageProps) {
  const { authorization_id: authorizationId, error, review: step } = await searchParams;
  const configured = Boolean(connectorUrl());
  const available = configured && typeof authorizationId === 'string' && Boolean(authorizationId);
  const request = available && step === '1' && !error
    ? consentReview((await consentCookie()).handle, authorizationId)
    : null;
  const reason = !configured ? 'unavailable' : !available ? 'authorization' : error || (step && !request ? 'expired' : null);
  const message = reason && (Object.hasOwn(errorMessages, reason) ? errorMessages[reason] : errorMessages.authorization);

  return (
    <div className="content-container content-container-standard">
      <section style={{ maxWidth: '34rem', margin: '0 auto', border: '1px solid rgba(29, 29, 27, 0.16)', borderRadius: '12px', padding: '2rem', background: 'rgba(249, 248, 246, 0.96)' }}>
        <p style={{ marginBottom: '0.75rem', color: 'var(--color-seal)', fontSize: '0.95rem' }}>Connector</p>
        <h1 style={{ marginTop: 0 }}>Approve a connection to this site</h1>
        <p style={{ marginBottom: '1.5rem' }}>
          A client is asking to read and write this site&apos;s content. Approve only a connection you just started yourself.
        </p>

        {message && <p role="alert" className="admin-notice admin-notice-error" style={{ marginBottom: '1rem' }}>{message}</p>}

        {request ? (
          <form action={answer} style={{ display: 'grid', gap: '1rem', overflowWrap: 'anywhere' }}>
            <input type="hidden" name="authorization_id" value={authorizationId} />
            <div>
              <p>The authorization result will go to</p>
              <strong style={{ fontSize: '1.5rem' }}>{request.target.host}</strong>
              <p>{request.target.address}</p>
            </div>
            {request.target.parameters.length > 0 && (
              <div>
                <p>Additional query parameters</p>
                <ul>{request.target.parameters.map((name, index) => <li key={index}><bdi>{name || '(empty name)'}</bdi></li>)}</ul>
              </div>
            )}
            {request.target.loopback && <p>This is a loopback address. A program on this device will receive the result.</p>}
            {request.approvedBefore ? (
              <p>You previously approved this client. Its name is unavailable. Cancel to skip this request.
                This does not disconnect earlier connections.</p>
            ) : (
              <div>
                <p>Client name (self-reported, not verified)</p>
                <bdi>{request.clientName || 'No name supplied'}</bdi>
              </div>
            )}
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <button type="submit" name="decision" value="approve" className="admin-button admin-button-primary">{request.approvedBefore ? 'Continue' : 'Approve'}</button>
              <button type="submit" name="decision" value="deny" className="admin-button">{request.approvedBefore ? 'Cancel' : 'Deny'}</button>
            </div>
          </form>
        ) : available && (!reason || reason === 'credentials' || reason === 'expired') && (
          <form action={review} style={{ display: 'grid', gap: '1rem' }}>
            <input type="hidden" name="authorization_id" value={authorizationId} />
            <p>Sign in with your connector account. Your admin account cannot approve connections.</p>
            <label style={{ display: 'grid', gap: '0.5rem' }}>
              <span>Connector account email</span>
              <input type="email" name="email" required autoComplete="username" style={field} />
            </label>
            <label style={{ display: 'grid', gap: '0.5rem' }}>
              <span>Password</span>
              <input type="password" name="password" required autoComplete="current-password" style={field} />
            </label>
            <button type="submit" className="admin-button admin-button-primary">Review request</button>
          </form>
        )}
      </section>
    </div>
  );
}

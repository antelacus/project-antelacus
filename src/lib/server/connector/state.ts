import 'server-only';

// The switch (supabase/migrations/…_connector_state.sql). Read on every call and never cached, so a change
// in the dashboard counts on the next call. Whatever cannot be read as exactly one known position is 'off'.

export type ConnectorMode = 'off' | 'read' | 'full';

const MODES: readonly string[] = ['off', 'read', 'full'];
const READ_TIMEOUT_MS = 3000;

type StateClient = { from: (table: string) => { select: (columns: string) => PromiseLike<{ data: unknown; error: unknown }> } };

export async function readMode(client: unknown): Promise<ConnectorMode> {
  try {
    const query = Promise.resolve((client as StateClient).from('connector_state').select('mode'));
    const timeout = new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('timeout')), READ_TIMEOUT_MS).unref(); });
    const { data, error } = await Promise.race([query, timeout]);
    if (error || !Array.isArray(data) || data.length !== 1) return 'off';
    const mode = (data[0] as { mode?: unknown }).mode;
    return typeof mode === 'string' && MODES.includes(mode) ? (mode as ConnectorMode) : 'off';
  } catch {
    return 'off';
  }
}

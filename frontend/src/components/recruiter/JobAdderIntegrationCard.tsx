import React from 'react';
import { useApp } from '../AppContext';
import { Link, LogOut, Loader2, CheckCircle, AlertTriangle } from 'lucide-react';

// Recruiter Settings card for the JobAdder integration (backend: /api/v1/integrations/jobadder)
const BASE = 'https://qani.io/api/v1/integrations/jobadder';

type Status = {
  configured: boolean; connected: boolean; status: string | null; account: string | null;
  lastError: string | null; connectedAt: string | null; lastRefreshedAt: string | null;
};

const authHeaders = (): Record<string, string> => {
  const t = localStorage.getItem('qani_auth_token');
  return t ? { Authorization: `Bearer ${t}` } : {};
};

const RESULT_MSG: Record<string, [string, 'success' | 'error']> = {
  connected: ['JobAdder connected successfully.', 'success'],
  denied: ['JobAdder access was not granted.', 'error'],
  error: ['Could not connect to JobAdder. Please try again.', 'error'],
};

const JobAdderIntegrationCard: React.FC<{ showToast: any }> = ({ showToast }) => {
  const { activeParams, navigate } = useApp() as any;
  const [status, setStatus] = React.useState<Status | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const handled = React.useRef(false);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const r = await fetch(`${BASE}/status`, { headers: authHeaders() });
      setStatus(r.ok ? await r.json() : null);
    } catch { setStatus(null); }
    setLoading(false);
  }, []);
  React.useEffect(() => { load(); }, [load]);

  // Result of the JobAdder OAuth redirect: /recruiter/settings?jobadder=connected|denied|error
  React.useEffect(() => {
    const result = activeParams && activeParams.jobadder;
    if (!result || handled.current) return;
    handled.current = true;
    const m = RESULT_MSG[result];
    if (m) showToast(m[0], m[1]);
    navigate('recruiter-settings', {});
  }, [activeParams, navigate, showToast]);

  const connect = async () => {
    setBusy(true);
    try {
      const r = await fetch(`${BASE}/connect`, { method: 'POST', headers: authHeaders() });
      const d = await r.json().catch(() => ({} as any));
      if (r.ok && d.url) { window.location.href = d.url; return; }
      showToast(d.error === 'not_configured' ? 'JobAdder integration is not available yet.' : 'Could not start the JobAdder connection.', 'error');
    } catch { showToast('Could not start the JobAdder connection.', 'error'); }
    setBusy(false);
  };

  const disconnect = async () => {
    if (!window.confirm('Disconnect JobAdder? The "Screen with QANI" button will be removed from your JobAdder account.')) return;
    setBusy(true);
    try {
      const r = await fetch(`${BASE}/connection`, { method: 'DELETE', headers: authHeaders() });
      showToast(r.ok ? 'JobAdder disconnected.' : 'Could not disconnect JobAdder.', r.ok ? 'success' : 'error');
    } catch { showToast('Could not disconnect JobAdder.', 'error'); }
    setBusy(false);
    load();
  };

  const needsReconnect = !!status && !status.connected && status.status === 'error';

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-6 mb-6">
      <h3 className="text-lg font-semibold text-gray-900">JobAdder</h3>
      <p className="text-sm text-gray-500 mt-1">
        Connect your JobAdder account to screen applicants with QANI and send Q-Scores back to JobAdder.
      </p>
      <div className="mt-4">
        {loading ? (
          <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
        ) : !status ? (
          <p className="text-sm text-red-600">Could not load integration status.</p>
        ) : status.connected ? (
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <p className="text-sm text-gray-700 flex items-center gap-2">
              <CheckCircle className="w-4 h-4 text-emerald-600" />
              Connected{status.account ? ` (JobAdder account ${status.account})` : ''}
            </p>
            <button onClick={disconnect} disabled={busy}
              className="px-4 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 flex items-center gap-2">
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <LogOut className="w-4 h-4" />}Disconnect
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <p className="text-sm text-gray-700 flex items-center gap-2">
              {needsReconnect
                ? (<><AlertTriangle className="w-4 h-4 text-amber-600" />Connection lost. Please reconnect.</>)
                : (status.configured ? 'Not connected.' : 'Coming soon.')}
            </p>
            <button onClick={connect} disabled={busy || !status.configured}
              className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center gap-2">
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Link className="w-4 h-4" />}
              {needsReconnect ? 'Reconnect' : 'Connect JobAdder'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default JobAdderIntegrationCard;

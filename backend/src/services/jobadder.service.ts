import axios, { AxiosError } from 'axios';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { saveTokens, getTokens } from './integration-token.service';
import { encryptField, decryptField } from './encryption.service';

// JobAdder integration core. Sources: JobAdder API reference (Getting Started, Scopes),
// help articles: OAuth2 Authentication, API Throttling, Partner Action Security Hashed URL.
// Tokens never appear in logs or thrown errors.

const prisma = new PrismaClient();
export const PROVIDER = 'jobadder';
const AUTHORIZE_URL = 'https://id.jobadder.com/connect/authorize';
const TOKEN_URL = 'https://id.jobadder.com/connect/token';
const DEFAULT_API_BASE = 'https://api.jobadder.com/v2';
export const SCOPES = [
  'read_job', 'read_jobapplication', 'read_candidate',
  'write_jobapplication_note', 'write_jobapplication',
  'partner_ui_action', 'offline_access',
];
const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const KEEPALIVE_AFTER_MS = 7 * 24 * 3600 * 1000; // refresh tokens die after 2 weeks unused

export class JobAdderError extends Error {
  constructor(message: string, public status?: number, public code?: string) {
    super(message); this.name = 'JobAdderError';
  }
}
export class JobAdderRateLimitError extends JobAdderError {
  constructor(public retryAfterSeconds: number) {
    super(`JobAdder rate limit: retry after ${retryAfterSeconds}s`, 429, 'rate_limited');
    this.name = 'JobAdderRateLimitError';
  }
}

function cfg() {
  const clientId = process.env.JOBADDER_CLIENT_ID;
  const clientSecret = process.env.JOBADDER_CLIENT_SECRET;
  const redirectUri = process.env.JOBADDER_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new JobAdderError('JobAdder integration is not configured', 503, 'not_configured');
  }
  return { clientId, clientSecret, redirectUri };
}
export function isConfigured(): boolean { try { cfg(); return true; } catch { return false; } }

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const where = (tenantId: string) => ({ provider_tenantId: { provider: PROVIDER, tenantId } });

// ---------- OAuth state (CSRF protection, binds the callback to the QANI user/tenant) ----------
function stateKey(): Buffer {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return crypto.createHash('sha256').update('jobadder-oauth-state:' + s).digest();
}
export function createState(userId: string, tenantId: string): string {
  const body = b64url(Buffer.from(JSON.stringify({
    u: userId, t: tenantId, n: b64url(crypto.randomBytes(12)), e: Date.now() + STATE_TTL_MS,
  })));
  const sig = b64url(crypto.createHmac('sha256', stateKey()).update(body).digest());
  return `${body}.${sig}`;
}
export function verifyState(state: string): { userId: string; tenantId: string } {
  const [body, sig] = String(state || '').split('.');
  if (!body || !sig) throw new JobAdderError('Invalid state', 400, 'bad_state');
  const expected = b64url(crypto.createHmac('sha256', stateKey()).update(body).digest());
  if (!safeEqual(sig, expected)) throw new JobAdderError('Invalid state', 400, 'bad_state');
  const p = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  if (typeof p.e !== 'number' || Date.now() > p.e) throw new JobAdderError('State expired', 400, 'state_expired');
  return { userId: String(p.u), tenantId: String(p.t) };
}

export function buildAuthorizeUrl(userId: string, tenantId: string): string {
  const c = cfg();
  const q = new URLSearchParams({
    response_type: 'code', client_id: c.clientId, scope: SCOPES.join(' '),
    redirect_uri: c.redirectUri, state: createState(userId, tenantId),
  });
  return `${AUTHORIZE_URL}?${q.toString()}`;
}

// ---------- Tokens ----------
interface TokenResponse {
  access_token: string; refresh_token?: string; expires_in: number;
  api?: string; instance?: string; account?: number | string;
}
async function tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  const c = cfg();
  try {
    const r = await axios.post(TOKEN_URL,
      new URLSearchParams({ ...params, client_id: c.clientId, client_secret: c.clientSecret }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 });
    return r.data as TokenResponse;
  } catch (e) {
    const err = e as AxiosError<any>;
    const code = err.response?.data?.error;
    throw new JobAdderError(`JobAdder token request failed${code ? ': ' + code : ''}`,
      err.response?.status, code || 'token_error');
  }
}

export async function completeConnection(code: string, state: string): Promise<{ tenantId: string }> {
  const { userId, tenantId } = verifyState(state);
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: cfg().redirectUri });
  if (!t.refresh_token) throw new JobAdderError('No refresh token returned', 502, 'no_refresh_token');
  await saveTokens({
    provider: PROVIDER, tenantId, connectedByUserId: userId,
    accessToken: t.access_token, refreshToken: t.refresh_token, expiresInSeconds: t.expires_in,
    externalAccountId: t.account != null ? String(t.account) : null, scope: SCOPES.join(' '),
  });
  await prisma.integrationConnection.update({
    where: where(tenantId),
    data: { apiBaseUrl: t.api || null, externalInstanceId: t.instance || null, lastError: null },
  });
  return { tenantId };
}

const refreshing = new Map<string, Promise<string>>();
export function refreshAccessToken(tenantId: string): Promise<string> {
  const inFlight = refreshing.get(tenantId);
  if (inFlight) return inFlight; // never use the same refresh token twice concurrently
  const p = doRefresh(tenantId).finally(() => refreshing.delete(tenantId));
  refreshing.set(tenantId, p);
  return p;
}
async function doRefresh(tenantId: string): Promise<string> {
  const row = await prisma.integrationConnection.findUnique({ where: where(tenantId) });
  const tokens = await getTokens(PROVIDER, tenantId);
  if (!row || !tokens) throw new JobAdderError('JobAdder is not connected', 409, 'not_connected');
  try {
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken });
    await saveTokens({
      provider: PROVIDER, tenantId, connectedByUserId: row.connectedByUserId,
      accessToken: t.access_token, refreshToken: t.refresh_token || tokens.refreshToken,
      expiresInSeconds: t.expires_in,
      externalAccountId: t.account != null ? String(t.account) : row.externalAccountId, scope: row.scope,
    });
    await prisma.integrationConnection.update({
      where: where(tenantId), data: { apiBaseUrl: t.api || row.apiBaseUrl, lastError: null },
    });
    return t.access_token;
  } catch (e) {
    if (e instanceof JobAdderError && (e.code === 'invalid_grant' || e.code === 'invalid_request')) {
      // e.g. the JobAdder user who granted access was deleted: needs reconnecting
      await prisma.integrationConnection.update({ where: where(tenantId), data: { status: 'error', lastError: e.code } });
    }
    throw e;
  }
}
async function getAccessToken(tenantId: string): Promise<string> {
  const tokens = await getTokens(PROVIDER, tenantId);
  if (!tokens) throw new JobAdderError('JobAdder is not connected', 409, 'not_connected');
  if (tokens.accessExpiresAt.getTime() - Date.now() > REFRESH_SKEW_MS) return tokens.accessToken;
  return refreshAccessToken(tenantId);
}

// ---------- API client (429-aware) ----------
const pausedUntil = new Map<string, number>();
export async function apiRequest<T = any>(tenantId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string, body?: unknown, retried = false): Promise<T> {
  const until = pausedUntil.get(tenantId);
  if (until && Date.now() < until) throw new JobAdderRateLimitError(Math.ceil((until - Date.now()) / 1000));
  const row = await prisma.integrationConnection.findUnique({ where: where(tenantId), select: { apiBaseUrl: true } });
  const base = (row?.apiBaseUrl || DEFAULT_API_BASE).replace(/\/+$/, '');
  const token = await getAccessToken(tenantId);
  try {
    const r = await axios.request({
      method, url: base + (path.startsWith('/') ? path : '/' + path), data: body,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, timeout: 30000,
    });
    return r.data as T;
  } catch (e) {
    const err = e as AxiosError<any>;
    const status = err.response?.status;
    if (status === 429) {
      const ra = parseInt(String(err.response?.headers?.['retry-after'] ?? '60'), 10);
      const secs = Number.isFinite(ra) && ra > 0 ? ra : 60;
      pausedUntil.set(tenantId, Date.now() + secs * 1000);
      throw new JobAdderRateLimitError(secs);
    }
    if (status === 401 && !retried) {
      await refreshAccessToken(tenantId);
      return apiRequest<T>(tenantId, method, path, body, true);
    }
    throw new JobAdderError(`JobAdder API ${method} ${path.split('?')[0]} failed`, status, 'api_error');
  }
}

const enc = (v: string | number) => encodeURIComponent(String(v));
export const ja = {
  getJob: (t: string, jobId: string | number) => apiRequest(t, 'GET', `/jobs/${enc(jobId)}`),
  getApplication: (t: string, id: string | number) => apiRequest(t, 'GET', `/applications/${enc(id)}`),
  getCandidate: (t: string, id: string | number) => apiRequest(t, 'GET', `/candidates/${enc(id)}`),
  listApplicationAttachments: (t: string, id: string | number) =>
    apiRequest(t, 'GET', `/applications/${enc(id)}/attachments`),
  addApplicationNote: (t: string, id: string | number, text: string, reference?: string) =>
    apiRequest(t, 'POST', `/applications/${enc(id)}/notes`, { text: text.slice(0, 65535), reference }),
};

export async function getStatus(tenantId: string) {
  const row = await prisma.integrationConnection.findUnique({
    where: where(tenantId),
    select: { status: true, externalAccountId: true, lastError: true, createdAt: true, lastRefreshedAt: true },
  });
  return {
    configured: isConfigured(),
    connected: !!row && row.status === 'active',
    status: row?.status ?? null, account: row?.externalAccountId ?? null, lastError: row?.lastError ?? null,
    connectedAt: row?.createdAt ?? null, lastRefreshedAt: row?.lastRefreshedAt ?? null,
  };
}

// ---------- Keep-alive: refresh tokens before JobAdder's 2-week inactivity expiry ----------
export function startJobAdderKeepAlive(): void {
  const run = async () => {
    try {
      if (!isConfigured()) return;
      const cutoff = new Date(Date.now() - KEEPALIVE_AFTER_MS);
      const rows = await prisma.integrationConnection.findMany({
        where: { provider: PROVIDER, status: 'active', OR: [{ lastRefreshedAt: null }, { lastRefreshedAt: { lt: cutoff } }] },
        select: { tenantId: true },
      });
      for (const r of rows) {
        try { await refreshAccessToken(r.tenantId); }
        catch (e: any) { console.error(`[jobadder] keep-alive refresh failed for tenant ${r.tenantId}: ${e?.code || e?.message}`); }
      }
    } catch (e: any) { console.error('[jobadder] keep-alive run failed:', e?.message); }
  };
  setInterval(run, 6 * 3600 * 1000).unref();
  setTimeout(run, 60 * 1000).unref();
}

// ---------- Partner Action hashed URL (popup security) ----------
// Per JobAdder: SHA-256 over (URL incl. _exp with query keys sorted) + salt, base64 cut at first '=',
// '+'->'-', '/'->'_'. _exp is .NET ticks (UTC). UNVERIFIED until tested against a real sandbox click.
const DOTNET_EPOCH_TICKS = BigInt('621355968000000000');
export function generateActionSalt(): string { return b64url(crypto.randomBytes(15)); } // 20 chars = JobAdder max
export const sealSalt = (salt: string) => encryptField(salt);
export const openSalt = (sealed: string) => decryptField(sealed);

export function verifyHashedUrl(publicUrl: string, salt: string, maxAheadMs = 10 * 60 * 1000): { ok: boolean; reason?: string } {
  const qi = publicUrl.indexOf('?');
  if (qi < 0) return { ok: false, reason: 'no_query' };
  const base = publicUrl.slice(0, qi);
  const pairs = publicUrl.slice(qi + 1).split('&').filter(Boolean).map((kv) => {
    const i = kv.indexOf('='); return i < 0 ? [kv, ''] : [kv.slice(0, i), kv.slice(i + 1)];
  });
  const h = pairs.find(([k]) => k === '_h')?.[1];
  const exp = pairs.find(([k]) => k === '_exp')?.[1];
  if (!h || !exp || !/^\d+$/.test(exp)) return { ok: false, reason: 'missing_signature' };
  const expMs = Number((BigInt(exp) - DOTNET_EPOCH_TICKS) / BigInt(10000));
  const now = Date.now();
  if (now > expMs) return { ok: false, reason: 'expired' };
  if (expMs - now > maxAheadMs) return { ok: false, reason: 'expiry_too_far' };
  const signed = pairs.filter(([k]) => k !== '_h')
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const digest = crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from(`${base}?${signed}`, 'utf8'), Buffer.from(salt, 'utf8')]))
    .digest('base64');
  const expected = digest.split('=')[0].replace(/\+/g, '-').replace(/\//g, '_');
  return safeEqual(h, expected) ? { ok: true } : { ok: false, reason: 'bad_hash' };
}

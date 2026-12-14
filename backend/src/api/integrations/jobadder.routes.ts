import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { AuthService } from '../../services/auth.service';
import { tenantIdFor, deleteConnection } from '../../services/integration-token.service';
import * as JA from '../../services/jobadder.service';

// Mounted at /api/v1/integrations/jobadder
const prisma = new PrismaClient();
const router = Router();
const RETURN_URL = () => process.env.JOBADDER_RETURN_URL || 'https://qani.io/recruiter/settings';
const OWN_CODES = ['not_configured', 'not_connected', 'bad_state', 'state_expired', 'no_refresh_token'];

async function requireRecruiter(req: Request, res: Response, next: NextFunction) {
  try {
    const h = req.headers.authorization;
    if (!h || !h.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
    const decoded = AuthService.verifyToken(h.slice(7)) as any;
    if (!decoded || !decoded.userId) return res.status(401).json({ error: 'Unauthorized' });
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId }, select: { id: true, role: true, companyId: true, suspended: true },
    });
    if (!user || user.suspended) return res.status(401).json({ error: 'Unauthorized' });
    if (user.role !== 'recruiter') return res.status(403).json({ error: 'Recruiters only' });
    (req as any).ja = { userId: user.id, tenantId: tenantIdFor(user) };
    next();
  } catch {
    return res.status(401).json({ error: 'Unauthorized' });
  }
}

function sendError(res: Response, e: any) {
  if (e instanceof JA.JobAdderRateLimitError) {
    res.setHeader('Retry-After', String(e.retryAfterSeconds));
    return res.status(429).json({ error: 'rate_limited', retryAfterSeconds: e.retryAfterSeconds });
  }
  if (e instanceof JA.JobAdderError) {
    // Upstream JobAdder failures become 502 so they never look like a QANI 401 to the browser.
    const own = !!e.code && OWN_CODES.includes(e.code);
    if (!own) console.error('[jobadder] upstream error:', e.code, e.status);
    return res.status(own && e.status ? e.status : 502).json({ error: own ? e.code : 'jobadder_unavailable' });
  }
  console.error('[jobadder] unexpected error:', e && e.message);
  return res.status(500).json({ error: 'internal_error' });
}

router.get('/status', requireRecruiter, async (req: Request, res: Response) => {
  try { res.json(await JA.getStatus((req as any).ja.tenantId)); } catch (e) { sendError(res, e); }
});

router.post('/connect', requireRecruiter, (req: Request, res: Response) => {
  try {
    const { userId, tenantId } = (req as any).ja;
    res.json({ url: JA.buildAuthorizeUrl(userId, tenantId) });
  } catch (e) { sendError(res, e); }
});

// Public: JobAdder redirects the recruiter's browser here after they approve access.
router.get('/callback', async (req: Request, res: Response) => {
  const back = (result: string) => res.redirect(302, `${RETURN_URL()}?jobadder=${result}`);
  const q = req.query as any;
  if (q.error) return back(q.error === 'access_denied' ? 'denied' : 'error');
  if (typeof q.code !== 'string' || typeof q.state !== 'string') return back('error');
  try {
    await JA.completeConnection(q.code, q.state);
    return back('connected');
  } catch (e: any) {
    console.error('[jobadder] callback failed:', (e && (e.code || e.message)) || 'unknown');
    return back('error');
  }
});

router.delete('/connection', requireRecruiter, async (req: Request, res: Response) => {
  const { tenantId } = (req as any).ja;
  try {
    const row = await prisma.integrationConnection.findUnique({
      where: { provider_tenantId: { provider: JA.PROVIDER, tenantId } },
      select: { partnerActionId: true, webhookId: true, status: true },
    });
    if (!row) return res.json({ disconnected: true });
    if (row.status === 'active') {
      // JobAdder asks partners to remove their action buttons when a customer disconnects.
      if (row.partnerActionId) {
        try { await JA.apiRequest(tenantId, 'DELETE', `/partners/actions/${encodeURIComponent(row.partnerActionId)}`); }
        catch (e: any) { console.error('[jobadder] partner action removal failed:', e && e.code); }
      }
      if (row.webhookId) {
        try { await JA.apiRequest(tenantId, 'DELETE', `/webhooks/${encodeURIComponent(row.webhookId)}`); }
        catch (e: any) { console.error('[jobadder] webhook removal failed:', e && e.code); }
      }
    }
    await deleteConnection(JA.PROVIDER, tenantId);
    res.json({ disconnected: true });
  } catch (e) { sendError(res, e); }
});

export default router;

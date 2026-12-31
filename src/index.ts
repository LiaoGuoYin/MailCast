import { Hono } from 'hono';
import { handleEmail } from './email/handler';
import { authMiddleware, authRoutes } from './api/auth';
import { emailRoutes } from './api/emails';
import { ruleRoutes } from './api/rules';
import { settingsRoutes } from './api/settings';
import { logRoutes } from './api/logs';
import { destinationRoutes } from './api/destinations';
import { metaRoutes } from './api/meta';
import { setupRoutes } from './api/setup';
import { outboundRoutes } from './api/outbound';
import { mcpAdminRoutes } from './api/mcp-admin';
import { oauthConsentRoutes } from './api/oauth-consent';
import { mcpRoutes } from './mcp/handler';
import { oauthRoutes } from './oauth';
import { handleScheduled } from './scheduled';
import type { Env } from './types';

type AppBindings = { Bindings: Env };

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const app = new Hono<AppBindings>();

// MCP endpoint (outside /api/* so it uses its own stateless Agent Token auth and origin checks)
app.route('/mcp', mcpRoutes);
// OAuth protocol endpoints authenticate clients themselves and are called cross-origin.
app.route('/', oauthRoutes);

app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');

  const origin = c.req.header('Origin');
  if (origin) {
    const requestOrigin = new URL(c.req.url).origin;
    if (origin !== requestOrigin && !SAFE_METHODS.has(c.req.method.toUpperCase())) {
      return c.json({ error: '禁止跨站请求' }, 403);
    }
  }

  await next();
});
app.route('/api/auth', authRoutes);
app.route('/api/meta', metaRoutes);

// API routes (auth required)
const api = new Hono<AppBindings>();
api.use('*', authMiddleware);
api.route('/emails', emailRoutes);
api.route('/outbound', outboundRoutes);
api.route('/rules', ruleRoutes);
api.route('/settings/mcp/oauth', oauthConsentRoutes);
api.route('/settings/mcp', mcpAdminRoutes);
api.route('/settings', settingsRoutes);
api.route('/logs', logRoutes);
api.route('/destinations', destinationRoutes);
api.route('/setup', setupRoutes);
app.route('/api', api);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
  email: handleEmail,
  scheduled: handleScheduled,
};

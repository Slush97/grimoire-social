// Hono app entry (without Workers-runtime-only exports like Durable Objects so
// Node unit tests can import and test the full production middleware stack).
// All routes prefixed with /v1/ (see ADR-005). Never break v1; add /v2/
// alongside for breaking changes.

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Env, Variables } from './env';
import { optionalAuth } from './middleware/auth';
import { authRoutes } from './routes/auth';
import { meRoutes } from './routes/me';
import { profileRoutes } from './routes/profiles';
import { likeRoutes } from './routes/likes';
import { reportRoutes } from './routes/reports';
import { adminRoutes } from './routes/admin';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Permissive CORS for now: the only consumer is the Electron client (no
// Origin checks needed on desktop). Tighten if a web frontend ever appears.
app.use('*', cors({ origin: '*', maxAge: 86400 }));

// Default every /v1/* response to uncacheable so Workers Caching never stores
// auth, user-specific, admin, or error responses by accident. Public read
// routes explicitly opt in right before returning 200.
app.use('/v1/*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  await next();
});

// Hydrate c.var.user on every request that has a Bearer token.
app.use('/v1/*', optionalAuth);

app.get('/', (c) => c.text('grimoire-social ok'));
app.get('/v1/health', (c) => c.json({ ok: true }));

app.route('/v1/auth', authRoutes);
app.route('/v1/me', meRoutes);
app.route('/v1/profiles', profileRoutes);
app.route('/v1/profiles', likeRoutes);    // /:id/like lives here
app.route('/v1/profiles', reportRoutes);  // /:id/report lives here
app.route('/v1/admin', adminRoutes);

app.notFound((c) => c.json({ error: 'not found' }, 404));
app.onError((err, c) => {
  console.error('unhandled error', err);
  return c.json({ error: 'internal error' }, 500);
});

export default app;

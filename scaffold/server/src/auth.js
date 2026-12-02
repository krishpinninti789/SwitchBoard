import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import express from 'express';

const opaque = () => randomBytes(32).toString('base64url');
const allowed = /^[A-Za-z0-9_-]{43}$/;
const cookie = (header, name) => (header ?? '').split(';').map((part) => part.trim())
  .find((part) => part.startsWith(name + '='))?.slice(name.length + 1);
const route = (action) => (req, res, next) => action(req, res).catch(next);

export function createAuth(redis, config) {
  const router = express.Router();
  const { oidc, webOrigin } = config;
  const options = { httpOnly: true, sameSite: 'lax', secure: new URL(oidc.redirectUri).protocol === 'https:' };
  const sessionKey = (id) => 'switchboard:session:' + id;
  const flowKey = (id) => 'switchboard:oidc:' + id;
  async function request(path, init) {
    const response = await fetch(new URL(path, oidc.issuer), {
      ...init, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Identity provider request failed');
    return response.json();
  }

  async function readSession(header) {
    const id = cookie(header, 'sb_session');
    if (!allowed.test(id ?? '')) return null;
    const value = await redis.get(sessionKey(id));
    return value ? JSON.parse(value) : null;
  }

  router.get('/login', route(async (_req, res) => {
    const state = opaque();
    const verifier = opaque();
    const nonce = opaque();
    await redis.set(flowKey(state), JSON.stringify({ verifier, nonce }), 'EX', 300);
    res.cookie('sb_login', state, { ...options, path: '/auth/callback', maxAge: 300000 });
    const url = new URL('/authorize', oidc.issuer);
    url.search = new URLSearchParams({
      response_type: 'code', client_id: oidc.clientId, redirect_uri: oidc.redirectUri,
      scope: 'openid profile', state, nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    res.set('Cache-Control', 'no-store').redirect(url.href);
  }));

  router.get('/callback', route(async (req, res) => {
    const { code, state } = req.query;
    if (typeof code !== 'string' || typeof state !== 'string' || !allowed.test(state) ||
        cookie(req.headers.cookie, 'sb_login') !== state) return res.sendStatus(400);
    const value = await redis.getdel(flowKey(state));
    res.clearCookie('sb_login', { ...options, path: '/auth/callback' });
    if (!value) return res.sendStatus(400);
    const { verifier, nonce } = JSON.parse(value);
    let claims;
    try {
      const { id_token: token } = await request('/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code', code, redirect_uri: oidc.redirectUri,
          client_id: oidc.clientId, client_secret: oidc.clientSecret, code_verifier: verifier,
        }),
      });
      const parts = token.split('.');
      if (parts.length !== 3) throw new Error('Invalid ID token');
      const [header, payload, signature] = parts;
      const info = JSON.parse(Buffer.from(header, 'base64url'));
      const { keys } = await request('/jwks');
      const key = keys.find((item) => item.kid === info.kid && item.kty === 'RSA');
      if (info.alg !== 'RS256' || !key || !verify('RSA-SHA256', Buffer.from(header + '.' + payload),
        createPublicKey({ key, format: 'jwk' }), Buffer.from(signature, 'base64url'))) {
        throw new Error('Invalid ID token signature');
      }
      claims = JSON.parse(Buffer.from(payload, 'base64url'));
      if (claims.iss !== oidc.issuer || claims.aud !== oidc.clientId || claims.nonce !== nonce ||
          !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000 ||
          typeof claims.sub !== 'string' || !claims.sub || !Array.isArray(claims.workspaces)) {
        throw new Error('Invalid ID token claims');
      }
    } catch {
      return res.redirect(new URL('/?login=failed', webOrigin).href);
    }
    const workspaces = claims.workspaces.filter((w) => typeof w?.id === 'string' && ['agent', 'admin'].includes(w.role))
      .map(({ id, role }) => ({ id, role }));
    const id = opaque();
    const previous = cookie(req.headers.cookie, 'sb_session');
    if (allowed.test(previous ?? '')) await redis.del(sessionKey(previous));
    const ttl = Math.max(1, Math.min(3600, Math.floor(claims.exp - Date.now() / 1000)));
    await redis.set(sessionKey(id), JSON.stringify({ sub: claims.sub, workspaces }), 'EX', ttl);
    res.cookie('sb_session', id, { ...options, path: '/', maxAge: ttl * 1000 });
    return res.set('Cache-Control', 'no-store').redirect(new URL('/', webOrigin).href);
  }));

  router.post('/logout', route(async (req, res) => {
    if (req.get('origin') && req.get('origin') !== new URL(webOrigin).origin) return res.sendStatus(403);
    const id = cookie(req.headers.cookie, 'sb_session');
    if (allowed.test(id ?? '')) await redis.del(sessionKey(id));
    res.clearCookie('sb_session', { ...options, path: '/' }).sendStatus(204);
  }));

  return { router, readSession };
}

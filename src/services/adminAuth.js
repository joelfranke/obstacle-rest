'use strict';

const crypto = require('crypto');

const COOKIE_NAME = 'goliathon_admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const RATE_MAX_ATTEMPTS = 10;

// Fallback secret for local dev when SESSION_SECRET is unset.
const fallbackSecret = crypto.randomBytes(32).toString('hex');

function getSessionSecret() {
  return process.env.SESSION_SECRET || fallbackSecret;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  const parts = cookieHeader.split(';');
  for (let i = 0; i < parts.length; i++) {
    const idx = parts[i].indexOf('=');
    if (idx === -1) continue;
    const k = parts[i].slice(0, idx).trim();
    const v = parts[i].slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function signPayload(payloadB64) {
  return crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');
}

function createSessionToken(username) {
  const payload = JSON.stringify({
    u: username,
    exp: Date.now() + SESSION_TTL_MS,
  });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = signPayload(payloadB64);
  return payloadB64 + '.' + sig;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = signPayload(payloadB64);
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!data || typeof data.u !== 'string' || typeof data.exp !== 'number') return null;
    if (Date.now() > data.exp) return null;
    return data;
  } catch (e) {
    return null;
  }
}

function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = parts[1];
  const expectedHex = parts[2];
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (e) {
    return false;
  }
}

function safeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function buildCookieHeader(value, maxAgeSeconds, req) {
  const isHttps =
    process.env.NODE_ENV === 'production' ||
    (req && (req.secure || req.get('x-forwarded-proto') === 'https'));
  const parts = [
    COOKIE_NAME + '=' + encodeURIComponent(value),
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=' + String(maxAgeSeconds),
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

function isSameOrigin(req) {
  const host = req.get('host');
  if (!host) return false;
  const origin = req.get('origin');
  if (origin) {
    try {
      return new URL(origin).host === host;
    } catch (e) {
      return false;
    }
  }
  const referer = req.get('referer');
  if (referer) {
    try {
      return new URL(referer).host === host;
    } catch (e) {
      return false;
    }
  }
  return false;
}

module.exports = function createAdminAuth(deps) {
  const checkAuth = deps.checkAuth;
  const attemptsByIp = new Map();

  function getClientIp(req) {
    const fwd = req.get('x-forwarded-for');
    if (fwd) return fwd.split(',')[0].trim();
    return req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
  }

  function isRateLimited(ip) {
    const now = Date.now();
    const rec = attemptsByIp.get(ip);
    if (!rec) return false;
    if (now > rec.resetAt) {
      attemptsByIp.delete(ip);
      return false;
    }
    return rec.count >= RATE_MAX_ATTEMPTS;
  }

  function recordFailedAttempt(ip) {
    const now = Date.now();
    const rec = attemptsByIp.get(ip);
    if (!rec || now > rec.resetAt) {
      attemptsByIp.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    } else {
      rec.count += 1;
    }
  }

  function clearAttempts(ip) {
    attemptsByIp.delete(ip);
  }

  function getSession(req) {
    const cookies = parseCookies(req.headers && req.headers.cookie);
    return verifySessionToken(cookies[COOKIE_NAME]);
  }

  async function hasValidToken(req) {
    const token = req.get('k') || (req.query && req.query.k);
    if (!token || typeof token !== 'string') return false;
    return Boolean(await checkAuth(token));
  }

  async function isAdminRequest(req) {
    if (getSession(req)) return true;
    return hasValidToken(req);
  }

  function requireAdminPage(req, res, next) {
    const session = getSession(req);
    if (session) {
      req.adminUser = session.u;
      return next();
    }
    const nextUrl = encodeURIComponent(req.originalUrl || '/admin/');
    return res.redirect('/admin/login?next=' + nextUrl);
  }

  async function requireAdminApi(req, res, next) {
    try {
      const session = getSession(req);
      if (session) {
        const method = (req.method || 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          if (!isSameOrigin(req)) {
            return res.status(403).json({ message: 'Cross-origin request blocked.' });
          }
        }
        req.adminUser = session.u;
        return next();
      }
      if (await hasValidToken(req)) {
        req.adminUser = 'token';
        return next();
      }
      return res.status(401).json({ message: 'Authentication required.' });
    } catch (e) {
      console.log('Admin auth check failed:', e);
      return res.status(500).json({ message: 'Authentication error.' });
    }
  }

  function handleLogin(req, res) {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      return res.status(429).json({ message: 'Too many login attempts. Try again in 15 minutes.' });
    }

    const configuredUser = process.env.ADMIN_USERNAME;
    const configuredHash = process.env.ADMIN_PASSWORD_HASH;
    if (!configuredUser || !configuredHash) {
      return res.status(503).json({
        message: 'Admin login is not configured on the server. Set ADMIN_USERNAME and ADMIN_PASSWORD_HASH.',
      });
    }

    const body = req.body || {};
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    const userOk = safeStringEqual(username, configuredUser);
    const passOk = verifyPassword(password, configuredHash);

    if (!userOk || !passOk) {
      recordFailedAttempt(ip);
      return res.status(401).json({ message: 'Invalid username or password.' });
    }

    clearAttempts(ip);
    const token = createSessionToken(configuredUser);
    res.setHeader('Set-Cookie', buildCookieHeader(token, Math.floor(SESSION_TTL_MS / 1000), req));
    return res.status(200).json({ ok: true, username: configuredUser });
  }

  function handleLogout(req, res) {
    res.setHeader('Set-Cookie', buildCookieHeader('', 0, req));
    return res.status(200).json({ ok: true });
  }

  function handleSession(req, res) {
    const session = getSession(req);
    if (!session) {
      return res.status(401).json({ authenticated: false });
    }
    return res.status(200).json({ authenticated: true, username: session.u });
  }

  return {
    COOKIE_NAME,
    getSession,
    isAdminRequest,
    requireAdminPage,
    requireAdminApi,
    handleLogin,
    handleLogout,
    handleSession,
  };
};

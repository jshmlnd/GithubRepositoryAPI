/**
 * GithubProfileAPI – Cloudflare Worker
 * Mirrors server.js + scraper.js but for Workers runtime.
 * Uses Hono + native fetch + cheerio + in-memory cache.
 * Deploy: wrangler deploy
 */
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import * as cheerio from 'cheerio';
import configModule from '../api.config.js';

// Support both CJS (module.exports) and ESM default
const config = configModule.default || configModule;

const app = new Hono();

// ── Constants ────────────────────────────────────────────────────────
const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

// ── Cache (KV + in-memory per isolate, TTL) ──────────────────────────
const cacheEnabled = !!(config.cache && config.cache.enabled !== false);
const cacheTtl = (config.cache && config.cache.ttl) || 300; // seconds
// Map<key, { data, expiry: number }> – fast in-memory layer
const memCache = new Map();

function cacheKeyFor(endpoint, url, extra) {
  try {
    const sorted = extra && typeof extra === 'object' ? JSON.stringify(extra, Object.keys(extra).sort()) : JSON.stringify(extra || {});
    return `${endpoint.method}:${endpoint.path}:${url}::${sorted}`;
  } catch {
    return `${endpoint.method}:${endpoint.path}:${url}`;
  }
}

function isCacheEnabledFor(endpoint) {
  if (!cacheEnabled) return false;
  if (endpoint.cache === false) return false;
  if (endpoint.cache === true) return true;
  if (endpoint.cache && typeof endpoint.cache === 'object' && endpoint.cache.enabled === false) return false;
  return true;
}

function getTtlFor(endpoint) {
  if (endpoint.cache && typeof endpoint.cache === 'object' && endpoint.cache.ttl) return Number(endpoint.cache.ttl);
  return cacheTtl;
}

function getSourceUrl(env) {
  const raw = (env.SOURCE_URL || config.sourceUrl || '').trim();
  if (!raw) throw new Error('sourceUrl missing – set SOURCE_URL var or config.sourceUrl');
  return raw.replace(/\/$/, '');
}

async function getCache(env, key) {
  // Try KV first (durable), then in-memory
  if (env.CACHE) {
    try {
      const kvHit = await env.CACHE.get(key, 'json');
      if (kvHit !== null) return kvHit;
    } catch (e) {
      console.warn('KV get failed', e.message);
    }
  }
  const hit = memCache.get(key);
  if (hit && hit.expiry > Date.now()) return hit.data;
  if (hit) memCache.delete(key);
  return null;
}

async function setCache(env, key, data, ttl) {
  memCache.set(key, { data, expiry: Date.now() + ttl * 1000 });
  if (memCache.size > 500) {
    const firstKey = memCache.keys().next().value;
    memCache.delete(firstKey);
  }
  if (env.CACHE) {
    try {
      await env.CACHE.put(key, JSON.stringify(data), { expirationTtl: ttl });
    } catch (e) {
      console.warn('KV put failed', e.message);
    }
  }
}

async function getCacheStats(env) {
  // prune expired mem
  const now = Date.now();
  for (const [k, v] of memCache.entries()) {
    if (v.expiry <= now) memCache.delete(k);
  }
  if (env.CACHE) {
    try {
      const list = await env.CACHE.list();
      return { keys: list.keys.length, backend: 'KV+memory', memKeys: memCache.size, truncated: list.list_complete === false };
    } catch {
      return { keys: memCache.size, backend: 'memory' };
    }
  }
  return { keys: memCache.size, backend: 'memory' };
}

async function clearCache(env) {
  memCache.clear();
  if (env.CACHE) {
    try {
      const list = await env.CACHE.list();
      await Promise.all(list.keys.map((k) => env.CACHE.delete(k.name)));
      // handle pagination
      let cursor = list.cursor;
      while (cursor) {
        const next = await env.CACHE.list({ cursor });
        await Promise.all(next.keys.map((k) => env.CACHE.delete(k.name)));
        cursor = next.cursor;
        if (!next.list_complete && !cursor) break;
        if (!cursor) break;
      }
    } catch (e) {
      console.warn('KV clear failed', e.message);
    }
  }
}

// ── Rate limit (simple token bucket per IP, in-memory) ──────────────
const rateLimitWindowMs = 60 * 1000;
const rateLimitMax = 60;
const rateLimitMap = new Map(); // ip -> { count, reset }

function checkRateLimit(ip) {
  const now = Date.now();
  let entry = rateLimitMap.get(ip);
  if (!entry || entry.reset <= now) {
    entry = { count: 1, reset: now + rateLimitWindowMs };
    rateLimitMap.set(ip, entry);
    return { allowed: true, remaining: rateLimitMax - 1, reset: entry.reset };
  }
  if (entry.count >= rateLimitMax) {
    return { allowed: false, remaining: 0, reset: entry.reset };
  }
  entry.count += 1;
  return { allowed: true, remaining: rateLimitMax - entry.count, reset: entry.reset };
}

// ── Scraper helpers (Workers native fetch) ───────────────────────────
async function fetchHtmlWorker(url, fetchOpts = {}) {
  const headers = { ...DEFAULT_HEADERS, ...(fetchOpts.headers || {}) };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), fetchOpts.timeout || 15000);
  try {
    const res = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
    if (res.status >= 400) {
      const err = new Error(`HTTP ${res.status} for ${url}`);
      err.status = res.status;
      throw err;
    }
    return await res.text();
  } finally {
    clearTimeout(timeout);
  }
}

function extractField($, $root, def) {
  if (typeof def === 'function') {
    try {
      const v = def($root, $);
      return v == null ? null : v;
    } catch {
      return null;
    }
  }
  if (def && typeof def === 'object' && !Array.isArray(def)) {
    const sel = def.selector || def.sel || '';
    const $t = sel ? $root.find(sel).first() : $root;
    if ($t.length === 0) return def.default ?? null;
    if (def.attr || def.attribute) return $t.attr(def.attr || def.attribute)?.trim() ?? def.default ?? null;
    if (def.html) return $t.html()?.trim() ?? def.default ?? null;
    const txt = $t.text();
    return def.trim === false ? txt : txt.trim() || (def.default ?? null);
  }
  const str = String(def).trim();
  if (str === '@text') return $root.text().trim() || null;
  if (str === '@html') return $root.html()?.trim() || null;
  const parts = str.split('|').map((s) => s.trim());
  for (const part of parts) {
    if (!part) continue;
    if (part === '@text') {
      const txt = $root.text().trim();
      if (txt) return txt;
      continue;
    }
    if (part === '@html') {
      const h = $root.html()?.trim();
      if (h) return h;
      continue;
    }
    if (part.includes('@')) {
      const [sel, attr] = part.split('@').map((s) => s.trim());
      const $t = sel ? $root.find(sel).first() : $root;
      if ($t.length === 0) continue;
      const v = $t.attr(attr);
      if (v != null && String(v).trim() !== '') return String(v).trim();
    } else {
      const $t = $root.find(part).first();
      if ($t.length === 0) continue;
      const txt = $t.text().trim();
      if (txt) return txt;
    }
  }
  return null;
}

async function scrape(opts) {
  if (!opts?.url) throw new Error('scrape: opts.url required');
  if (!opts?.selector) throw new Error('scrape: opts.selector required');
  if (opts.renderJs) {
    throw new Error('renderJs not supported in Workers (Playwright requires Node). Deploy with renderJs:false or use Browser Rendering binding.');
  }
  const html = await fetchHtmlWorker(opts.url, opts.fetchOpts || {});
  const $ = cheerio.load(html);
  if (opts.single) {
    const $root = $(opts.selector).first();
    if ($root.length === 0) return null;
    const out = {};
    for (const [k, def] of Object.entries(opts.fields || {})) out[k] = extractField($, $root, def);
    return out;
  }
  const results = [];
  const limit = opts.limit != null ? Number(opts.limit) : Infinity;
  $(opts.selector).each((_, el) => {
    if (results.length >= limit) return false;
    const $el = $(el);
    const obj = {};
    const fields = opts.fields || {};
    if (Object.keys(fields).length === 0) {
      obj.text = $el.text().trim();
    } else {
      for (const [k, def] of Object.entries(fields)) obj[k] = extractField($, $el, def);
    }
    results.push(obj);
  });
  return results;
}

// ── Helpers ──────────────────────────────────────────────────────────
function resolveUrl(endpoint, base, c, body) {
  if (typeof endpoint.buildUrl === 'function') {
    // Construct Express-like req
    const url = new URL(c.req.url);
    const query = Object.fromEntries(url.searchParams.entries());
    // also include hono query helper if needed
    const req = {
      query,
      body: body || {},
      params: c.req.param ? c.req.param() : {},
      headers: Object.fromEntries(c.req.raw.headers.entries()),
    };
    const built = endpoint.buildUrl(base, req);
    if (typeof built !== 'string' || !built.trim()) throw new Error('buildUrl must return a string URL');
    return built.trim();
  }
  if (typeof endpoint.buildUrl === 'string') {
    let url = endpoint.buildUrl;
    const urlObj = new URL(c.req.url);
    const query = Object.fromEntries(urlObj.searchParams.entries());
    const params = { ...(c.req.param ? c.req.param() : {}), ...query, ...(body || {}) };
    for (const [k, v] of Object.entries(params)) {
      url = url.replaceAll(`:${k}`, encodeURIComponent(String(v)));
    }
    if (url.startsWith('/')) return base + url;
    return url;
  }
  if (endpoint.url) {
    return endpoint.url.startsWith('http') ? endpoint.url : base + endpoint.url;
  }
  return base + (endpoint.pathSuffix || '');
}

// ── Middleware ───────────────────────────────────────────────────────
// CORS – allow all or env.CORS_ORIGIN if set (comma-separated)
app.use('*', async (c, next) => {
  const origin = c.env.CORS_ORIGIN || '*';
  const corsMiddleware = cors({
    origin: origin === '*' ? '*' : origin.split(',').map((s) => s.trim()),
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  });
  return corsMiddleware(c, next);
});

// Security headers (helmet-like)
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('X-XSS-Protection', '0');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
});

// Simple logger – structured JSON
app.use('*', async (c, next) => {
  const start = Date.now();
  await next();
  const ms = Date.now() - start;
  console.log(JSON.stringify({ ts: new Date().toISOString(), method: c.req.method, path: c.req.path, status: c.res.status, ms, ip: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown' }));
});

// Rate limiting
app.use('*', async (c, next) => {
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  // Skip rate limit for health
  if (c.req.path === '/health') return next();
  const { allowed, remaining, reset } = checkRateLimit(ip);
  c.header('X-RateLimit-Remaining', String(remaining));
  c.header('X-RateLimit-Reset', String(Math.ceil(reset / 1000)));
  if (!allowed) {
    return c.json({ success: false, error: 'Too many requests, please try again later.' }, 429);
  }
  await next();
});

// ── Health/meta ──────────────────────────────────────────────────────
app.get('/', async (c) => {
  const stats = cacheEnabled ? await getCacheStats(c.env) : { keys: 0 };
  return c.json({
    name: config.name,
    sourceUrl: getSourceUrl(c.env),
    endpoints: config.endpoints.map((e) => ({
      method: e.method,
      path: e.path,
      selector: e.selector,
      description: e.description || '',
    })),
    cache: cacheEnabled ? { enabled: true, ttl: cacheTtl, ...stats } : { enabled: false },
    docs: 'Edit api.config.js to customize GET/POST endpoints. Redeploy after changes.',
    runtime: 'cloudflare-workers',
  });
});

app.get('/health', (c) => {
  return c.json({ status: 'ok', uptime: 0, runtime: 'cloudflare-workers', timestamp: new Date().toISOString() });
});

app.get('/cache/stats', async (c) => {
  if (!cacheEnabled) return c.json({ enabled: false });
  const stats = await getCacheStats(c.env);
  return c.json({ enabled: true, ttl: cacheTtl, ...stats });
});

app.delete('/cache', async (c) => {
  if (!cacheEnabled) return c.json({ enabled: false, message: 'Cache disabled' });
  await clearCache(c.env);
  return c.json({ success: true, message: 'Cache cleared' });
});

// ── Dynamic endpoints from config ────────────────────────────────────
for (const ep of config.endpoints) {
  const method = (ep.method || 'GET').toLowerCase();
  if (!['get', 'post'].includes(method)) {
    console.warn(`Skipping endpoint with unsupported method: ${ep.method} ${ep.path}`);
    continue;
  }

  // Wrap handler
  const handler = async (c) => {
    const start = Date.now();
    let targetUrl;
    let body = null;
    if (method === 'post') {
      try {
        body = await c.req.json().catch(() => ({}));
      } catch {
        body = {};
      }
      // also check query for fallback – already in resolveUrl
    }

    try {
      const base = getSourceUrl(c.env);
      targetUrl = resolveUrl(ep, base, c, body);
    } catch (e) {
      return c.json({ success: false, error: e.message }, 400);
    }

    const renderJs = ep.renderJs != null ? !!ep.renderJs : !!config.renderJs;
    if (renderJs) {
      return c.json({ success: false, error: 'renderJs not supported in Workers' }, 400);
    }

    const useCache = isCacheEnabledFor(ep);
    // For cache key, extra is body for POST, query for GET
    let extraForKey = {};
    if (method === 'post') extraForKey = body || {};
    else {
      const url = new URL(c.req.url);
      extraForKey = Object.fromEntries(url.searchParams.entries());
    }
    const cacheKey = useCache ? cacheKeyFor(ep, targetUrl, extraForKey) : null;

    if (useCache && cacheKey) {
      const hit = await getCache(c.env, cacheKey);
      if (hit) {
        return c.json(
          { success: true, cached: true, source: targetUrl, data: hit, tookMs: Date.now() - start },
          200,
          { 'X-Cache': 'HIT' }
        );
      }
    }

    try {
      const mergedHeaders = {
        ...(config.fetchOpts?.headers || {}),
        ...(ep.fetchOpts?.headers || {}),
        ...(ep.headers || {}),
      };
      const mergedFetchOpts = {
        ...(config.fetchOpts || {}),
        ...(ep.fetchOpts || {}),
        headers: Object.keys(mergedHeaders).length ? mergedHeaders : undefined,
      };

      const data = await scrape({
        url: targetUrl,
        selector: ep.selector,
        fields: ep.fields || {},
        renderJs,
        fetchOpts: mergedFetchOpts,
        single: !!ep.single,
        limit: ep.limit,
      });

      if (useCache && cacheKey) {
        const ttl = getTtlFor(ep);
        await setCache(c.env, cacheKey, data, ttl);
      }

      const count = Array.isArray(data) ? data.length : data ? 1 : 0;
      const headers = useCache ? { 'X-Cache': 'MISS' } : {};
      return c.json(
        { success: true, cached: false, source: targetUrl, count, data, tookMs: Date.now() - start },
        200,
        headers
      );
    } catch (err) {
      console.error(JSON.stringify({ endpoint: `${ep.method} ${ep.path}`, error: err.message, stack: err.stack, targetUrl }));
      const status = err.status && err.status < 500 ? err.status : 502;
      return c.json({ success: false, error: 'Scrape failed', details: err.message, source: targetUrl }, status);
    }
  };

  if (method === 'get') app.get(ep.path, handler);
  else app.post(ep.path, handler);

  console.log(`  ↳ ${method.toUpperCase().padEnd(4)} ${ep.path}  →  selector "${ep.selector}"`);
}

// 404
app.notFound((c) => {
  return c.json(
    {
      success: false,
      error: 'Not found',
      available: config.endpoints.map((e) => `${e.method} ${e.path}`).concat(['GET /', 'GET /health']),
    },
    404
  );
});

app.onError((err, c) => {
  console.error(JSON.stringify({ unhandled: err.message, stack: err.stack, path: c.req.path }));
  return c.json({ success: false, error: 'Internal error', details: err.message }, 500);
});

export default app;

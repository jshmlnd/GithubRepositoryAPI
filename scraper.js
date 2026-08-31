/**
 * Minimal scraper helper – standalone copy for generated project.
 * Uses axios + cheerio by default, optionally Playwright for JS-rendered.
 */
const axios = require('axios');
const cheerio = require('cheerio');

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const http = axios.create({
  timeout: 15000,
  headers: DEFAULT_HEADERS,
  validateStatus: () => true,
});

async function fetchStatic(url, headers = {}) {
  // Merge default headers explicitly (avoid spreading http.defaults.headers which nests .common)
  const merged = { ...DEFAULT_HEADERS, ...(headers || {}) };
  const res = await http.get(url, { headers: merged });
  if (res.status >= 400) {
    const err = new Error(`HTTP ${res.status} for ${url}`);
    err.status = res.status;
    throw err;
  }
  return typeof res.data === 'string' ? res.data : String(res.data);
}

async function fetchRendered(url, opts = {}) {
  let playwright;
  try {
    playwright = require('playwright');
  } catch {
    throw new Error('Playwright not installed. Run: npm i playwright && npx playwright install chromium');
  }
  const browser = await playwright.chromium.launch({ headless: true });
  let context;
  try {
    context = await browser.newContext({
      userAgent: DEFAULT_HEADERS['User-Agent'],
    });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: opts.waitUntil || 'domcontentloaded', timeout: opts.timeout || 15000 });
    if (opts.waitForSelector) await page.waitForSelector(opts.waitForSelector, { timeout: 8000 }).catch(() => {});
    if (opts.delayMs) await page.waitForTimeout(opts.delayMs);
    return await page.content();
  } finally {
    if (context) await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

async function fetchHtml(url, opts = {}) {
  if (opts.renderJs) return fetchRendered(url, opts);
  return fetchStatic(url, opts.headers);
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
  // Direct @text / @html without fallback – handle before split
  if (str === '@text') return $root.text().trim() || null;
  if (str === '@html') return $root.html()?.trim() || null;
  const parts = str.split('|').map((s) => s.trim());
  for (const part of parts) {
    if (!part) continue;
    // handle @text/@html as fallback parts (e.g. "a@href | @text")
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
  const html = await fetchHtml(opts.url, { renderJs: !!opts.renderJs, ...(opts.fetchOpts || {}) });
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

module.exports = { http, fetchStatic, fetchRendered, fetchHtml, scrape, extractField };

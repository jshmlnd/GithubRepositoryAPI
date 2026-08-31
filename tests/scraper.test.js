const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const { extractField, scrape, http } = require('../scraper');

describe('scraper.js – extractField', () => {
  function $rootFrom(html) {
    const $ = cheerio.load(html);
    return { $, $root: $('li').first() };
  }

  it('extracts text via simple selector', () => {
    const { $, $root } = $rootFrom('<li><h3>hello</h3></li>');
    assert.equal(extractField($, $root, 'h3'), 'hello');
  });

  it('extracts attribute via a@href', () => {
    const { $, $root } = $rootFrom('<li><a href="/foo">x</a></li>');
    assert.equal(extractField($, $root, 'a@href'), '/foo');
  });

  it('fallback with | : second selector wins', () => {
    const { $, $root } = $rootFrom('<li><span class="fallback">bar</span></li>');
    assert.equal(extractField($, $root, '.missing | .fallback'), 'bar');
    assert.equal(extractField($, $root, 'a@href | .fallback'), 'bar');
  });

  it('supports @text and @html directly', () => {
    const { $, $root } = $rootFrom('<li><b>bold</b> text</li>');
    assert.equal(extractField($, $root, '@text'), 'bold text');
    assert.ok(extractField($, $root, '@html').includes('<b>bold</b>'));
  });

  it('supports @text as fallback part (a@href | @text)', () => {
    const { $, $root } = $rootFrom('<li>fallback text</li>');
    assert.equal(extractField($, $root, 'a@href | @text'), 'fallback text');
  });

  it('handles object def with attr', () => {
    const { $, $root } = $rootFrom('<li><img src="/a.jpg"></li>');
    assert.equal(extractField($, $root, { selector: 'img', attr: 'src' }), '/a.jpg');
  });

  it('handles object def with html', () => {
    const { $, $root } = $rootFrom('<li><div class="desc"><b>x</b></div></li>');
    assert.ok(extractField($, $root, { selector: '.desc', html: true }).includes('<b>x</b>'));
  });

  it('handles function def', () => {
    const { $, $root } = $rootFrom('<li><a href="/x" data-id="123">a</a></li>');
    const fn = (el, $) => $(el).find('a').data('id') + '';
    assert.equal(extractField($, $root, fn), '123');
  });

  it('returns null when not found with default', () => {
    const { $, $root } = $rootFrom('<li></li>');
    assert.equal(extractField($, $root, '.missing'), null);
    assert.equal(extractField($, $root, { selector: '.missing', default: 'N/A' }), 'N/A');
  });

  it('function def error returns null', () => {
    const { $, $root } = $rootFrom('<li></li>');
    assert.equal(extractField($, $root, () => { throw new Error('boom'); }), null);
  });
});

describe('scraper.js – scrape', () => {
  const fixture = `
    <ul>
      <li itemprop="owns"><a itemprop="name codeRepository" href="/jshmlnd/repo1">repo1</a><p itemprop="description">desc1</p><span itemprop="programmingLanguage">JavaScript</span><relative-time datetime="2026-01-01T00:00:00Z"></relative-time></li>
      <li itemprop="owns"><a itemprop="name codeRepository" href="/jshmlnd/repo2">repo2</a><p itemprop="description">desc2</p><span itemprop="programmingLanguage">Python</span></li>
      <li itemprop="owns"><a itemprop="name codeRepository" href="/jshmlnd/repo3">repo3</a></li>
    </ul>
  `;

  it('scrapes array with fields', async () => {
    const originalGet = http.get;
    http.get = async () => ({ status: 200, data: fixture });
    const data = await scrape({
      url: 'https://github.com/jshmlnd?tab=repositories',
      selector: 'li[itemprop="owns"]',
      fields: {
        name: 'a[itemprop="name codeRepository"]',
        url: 'a[itemprop="name codeRepository"]@href',
        description: 'p[itemprop="description"]',
        language: '[itemprop="programmingLanguage"]',
        updated: 'relative-time@datetime',
      },
    });
    assert.equal(data.length, 3);
    assert.equal(data[0].name, 'repo1');
    assert.equal(data[0].url, '/jshmlnd/repo1');
    assert.equal(data[1].language, 'Python');
    assert.equal(data[2].description, null);
    http.get = originalGet;
  });

  it('single:true returns object', async () => {
    const originalGet = http.get;
    const html = '<body><h1 class="name">Joshua</h1><p class="bio">Student</p></body>';
    http.get = async () => ({ status: 200, data: html });
    const data = await scrape({
      url: 'https://github.com/jshmlnd',
      selector: 'body',
      single: true,
      fields: { username: '.name', bio: '.bio' },
    });
    assert.equal(data.username, 'Joshua');
    assert.equal(data.bio, 'Student');
    http.get = originalGet;
  });

  it('limit works', async () => {
    const originalGet = http.get;
    http.get = async () => ({ status: 200, data: fixture });
    const data = await scrape({
      url: 'https://example.com',
      selector: 'li[itemprop="owns"]',
      fields: { name: 'a' },
      limit: 2,
    });
    assert.equal(data.length, 2);
    http.get = originalGet;
  });

  it('throws on HTTP error status', async () => {
    const originalGet = http.get;
    http.get = async () => ({ status: 404, data: 'not found' });
    // bypass http.get mock inside fetchStatic by mocking directly? need to mock http.get to simulate error path inside fetchStatic
    // Our mock above won't trigger error because we replaced http.get in scrape path via fetchStatic's http.get.
    // fetchStatic uses http.get, so returning status 404 will cause fetchStatic to throw.
    // But scrape calls fetchHtml -> fetchStatic -> http.get, so we need http.get to return 404 and fetchStatic will throw.
    // However our http is axios instance; fetchStatic does await http.get, then checks status >=400 and throws.
    // So we simulate via making http.get return 404, then fetchStatic will throw.
    await assert.rejects(
      () => scrape({ url: 'https://example.com/404', selector: 'li', fields: {} }),
      /HTTP 404/
    );
    http.get = originalGet;
  });

  it('handles absoluteUrl function field', async () => {
    const originalGet = http.get;
    http.get = async () => ({ status: 200, data: fixture });
    const data = await scrape({
      url: 'https://github.com/jshmlnd?tab=repositories',
      selector: 'li[itemprop="owns"]',
      fields: {
        absoluteUrl: (el, $) => {
          const href = $(el).find('a[itemprop="name codeRepository"]').attr('href');
          return href ? `https://github.com${href}` : null;
        },
      },
    });
    assert.equal(data[0].absoluteUrl, 'https://github.com/jshmlnd/repo1');
    http.get = originalGet;
  });
});

describe('api.config.js – validates endpoints', () => {
  it('config has github-correct selectors', () => {
    const config = require('../api.config');
    const repos = config.endpoints.find((e) => e.path === '/repos');
    assert.ok(repos, 'should have /repos');
    assert.equal(repos.selector, 'li[itemprop="owns"]');
    assert.ok(repos.fields.name.includes('name codeRepository'));
    assert.ok(typeof repos.buildUrl === 'function');
    // test buildUrl pagination helper
    const base = 'https://github.com/jshmlnd?tab=repositories';
    const url = repos.buildUrl(base, { query: { q: 'test', page: '2' } });
    assert.ok(url.includes('q=test'));
    assert.ok(url.includes('page=2'));
    assert.ok(url.includes('&') || url.includes('?'));
  });
});

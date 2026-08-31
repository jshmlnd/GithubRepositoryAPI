const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

// Need to ensure we test SOURCE_URL override behavior
describe('GithubProfileAPI – server.js', () => {
  let app;

  before(() => {
    // clear cache env
    delete require.cache[require.resolve('../server')];
    delete require.cache[require.resolve('../api.config')];
    app = require('../server');
  });

  it('GET /health returns ok', async () => {
    const res = await request(app).get('/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.ok(typeof res.body.uptime === 'number');
  });

  it('GET / returns meta with endpoints', async () => {
    const res = await request(app).get('/');
    assert.equal(res.status, 200);
    assert.equal(res.body.name, 'GithubProfileAPI');
    assert.ok(Array.isArray(res.body.endpoints));
    const paths = res.body.endpoints.map((e) => e.path);
    assert.ok(paths.includes('/repos'), 'should include /repos');
    assert.ok(paths.includes('/profile'), 'should include /profile');
    assert.ok(paths.includes('/search'), 'should include /search');
    // sourceUrl should reflect env override if set, else config
    assert.ok(res.body.sourceUrl.startsWith('http'));
  });

  it('GET /cache/stats returns stats', async () => {
    const res = await request(app).get('/cache/stats');
    assert.equal(res.status, 200);
    assert.equal(res.body.enabled, true);
  });

  it('DELETE /cache clears cache', async () => {
    const res = await request(app).delete('/cache');
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
  });

  it('404 for unknown route', async () => {
    const res = await request(app).get('/unknown-route-xyz');
    assert.equal(res.status, 404);
    assert.equal(res.body.success, false);
    assert.ok(res.body.available.includes('GET /health'));
  });

  it('respects SOURCE_URL env override in meta', async () => {
    // reload with env set
    const original = process.env.SOURCE_URL;
    process.env.SOURCE_URL = 'https://github.com/jshmlnd?tab=repositories&test=1';
    // need to re-require to pick up env – server uses getSourceUrl() dynamically, so no reload needed
    const res = await request(app).get('/');
    assert.ok(res.body.sourceUrl.includes('test=1'), 'sourceUrl should include test=1 from env');
    // restore
    if (original === undefined) delete process.env.SOURCE_URL;
    else process.env.SOURCE_URL = original;
    // verify restored
    const res2 = await request(app).get('/');
    assert.ok(!res2.body.sourceUrl.includes('test=1'));
  });

  it('CORS and security headers present (helmet)', async () => {
    const res = await request(app).get('/health');
    // helmet adds X-DNS-Prefetch-Control, X-Frame-Options, etc.
    assert.ok(res.headers['x-dns-prefetch-control'] !== undefined || res.headers['x-frame-options'] !== undefined);
  });

  it('GET /repos with mocked scraper returns data (integration with cache)', async () => {
    // Mock scrape by intercepting scraper module – we replace http.get to return fixture
    const { http } = require('../scraper');
    const originalGet = http.get;
    const fixture = `
      <ul id="user-repositories-list">
        <li itemprop="owns" itemscope itemtype="http://schema.org/Code">
          <div class="col-10"><h3><a href="/jshmlnd/my-portfolio" itemprop="name codeRepository">my-portfolio</a></h3>
          <p itemprop="description">Test portfolio</p>
          <span itemprop="programmingLanguage">JavaScript</span>
          <relative-time datetime="2026-08-31T08:25:33Z">Aug 31</relative-time>
          </div>
        </li>
        <li itemprop="owns"><div class="col-10"><h3><a href="/jshmlnd/ani-mei" itemprop="name codeRepository">ani-mei</a></h3><p itemprop="description">Anime</p><span itemprop="programmingLanguage">JavaScript</span></div></li>
      </ul>`;
    http.get = async () => ({ status: 200, data: fixture });

    // Ensure cache is clear so we hit scrape
    await request(app).delete('/cache');

    const res = await request(app).get('/repos');
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.ok(Array.isArray(res.body.data));
    assert.equal(res.body.data.length, 2);
    assert.equal(res.body.data[0].name, 'my-portfolio');
    assert.equal(res.body.data[0].url, '/jshmlnd/my-portfolio');
    assert.ok(res.body.data[0].absoluteUrl === 'https://github.com/jshmlnd/my-portfolio');
    assert.equal(res.headers['x-cache'], 'MISS');

    // Second request should be cached HIT
    const res2 = await request(app).get('/repos');
    assert.equal(res2.headers['x-cache'], 'HIT');
    assert.deepEqual(res2.body.data, res.body.data);

    http.get = originalGet;
    await request(app).delete('/cache');
  });

  it('POST /search builds URL from body and caches per query', async () => {
    const { http } = require('../scraper');
    const originalGet = http.get;
    const fixture = `<ul><li itemprop="owns"><div><h3><a href="/jshmlnd/test" itemprop="name codeRepository">test</a></h3><p itemprop="description">desc</p></div></li></ul>`;
    http.get = async (url) => {
      // verify query param is encoded
      if (!url.includes('q=')) throw new Error('missing q param: ' + url);
      return { status: 200, data: fixture };
    };
    await request(app).delete('/cache');
    const res = await request(app).post('/search').send({ query: 'my-portfolio' });
    assert.equal(res.status, 200);
    assert.ok(res.body.source.includes('q=my-portfolio'));
    assert.equal(res.body.data[0].name, 'test');

    // different query should not be cache hit
    const res2 = await request(app).post('/search').send({ query: 'other' });
    assert.equal(res2.headers['x-cache'], 'MISS');

    http.get = originalGet;
    await request(app).delete('/cache');
  });
});

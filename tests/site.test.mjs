import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import worker from '../worker.mjs';
import { FILMS_FEED_URL, parseFeed, renderFilms } from '../films.mjs';
import { SONGS_FEED_URL, latestSong, renderTodaySong, renderTodaySongLink } from '../today-song.mjs';
import { calendarSongAtPoint, renderCalendar, songNumberFor, yearImageSize } from '../calendar.mjs';
import { songADayNumber } from '../song-day.mjs';

const root = new URL('../', import.meta.url);

function fetchPath(path, origin = 'https://songaday.studio') {
  const staticResponse = async () => new Response('asset', { headers: { 'Content-Type': 'image/png' } });
  const env = {
    ASSETS: { fetch: staticResponse },
    GALLERY: { fetch: staticResponse },
  };
  return worker.fetch(new Request(origin + path), env);
}

test('section URLs redirect temporarily and are never cached', async () => {
  const cases = {
    '/all': '/gallery/',
    '/songs': '/gallery/',
    '/songs/': '/gallery/',
    '/all?song=1&zoom=2': '/gallery/?song=1&zoom=2',
    '/songs/?date=2009-01-01': '/gallery/?date=2009-01-01',
    '/Gallery?song=1': '/gallery/?song=1',
    '/listen': 'https://songaday.fan/challenge',
    '/suggest': 'https://songaday.fan/suggestions',
    '/Jamuary': 'https://songaday.fan/jamuary',
    '/today': '/#today',
    '/Games': 'https://mann.cool/',
    '/wamp': 'https://wamp.land/',
    '/commissions': '/commission',
    '/commissions/': '/commission',
    '/custom': '/commission',
    '/Custom/': '/commission',
    '/albums': 'https://jonathanmann.bandcamp.com/music',
    '/discord': 'https://discord.gg/rGTQH7mFNS',
    '/me': 'https://www.jonathanmann.net/',
    '/motba': 'https://motba.art/',
    '/mini-docs': '/films/',
    '/donate': '/#donate',
    '/about': '/story/',
    '/About/': '/story/'
  };
  for (const [path, location] of Object.entries(cases)) {
    const response = await fetchPath(path);
    assert.equal(response.status, 302, path);
    assert.equal(response.headers.get('Location'), location, path);
    assert.equal(response.headers.get('Cache-Control'), 'no-store', path);
  }
});

test('the footer’s first row is the menu again: a group’s word, then its links', async () => {
  const hrefs = (block) => [...block.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
  for (const file of ['profile.html', 'films.html']) {
    const html = await readFile(new URL(file, root), 'utf8');
    const menu = html.match(/<nav class="site-sections"[\s\S]*?<\/nav>/)[0];
    const footer = html.match(/<footer>[\s\S]*?<\/footer>/)[0];
    const row = footer.match(/<nav class="footer-menu" aria-label="Footer sections">[\s\S]*?<\/nav>/)[0];
    assert.deepEqual(hrefs(row), hrefs(menu), file);
    assert.deepEqual([...row.matchAll(/<span class="footer-group"><span>([^<]+)<\/span>/g)].map((match) => match[1]), ['Songs', 'Software', 'Hire me'], file);
    // The pages the menu doesn't have follow in a row of their own, and the old names are gone.
    assert.deepEqual([...footer.match(/<nav aria-label="More pages">[\s\S]*?<\/nav>/)[0].matchAll(/>([^<]+)<\/a>/g)].map((match) => match[1]),
      ['Everything', 'Now', 'Press', 'Story', 'Patrons', 'Donate'], file);
    assert.doesNotMatch(footer, /All songs|Get a song/, file);
  }
});

test('gallery routing preserves the origin and query without sending Studio credentials', async () => {
  const env = { GALLERY: { fetch: async (request) => {
    assert.equal(request.url, 'https://songaday.studio/gallery/api/ens?addresses=0xabc');
    assert.equal(request.headers.get('Origin'), 'https://songaday.studio');
    assert.equal(request.headers.get('Sec-Fetch-Site'), 'same-origin');
    assert.equal(request.headers.get('Cookie'), null);
    assert.equal(request.headers.get('Authorization'), null);
    return Response.json({ names: {} });
  } } };
  const request = new Request('https://songaday.studio/gallery/api/ens?addresses=0xabc', {
    headers: { Origin: 'https://songaday.studio', 'Sec-Fetch-Site': 'same-origin', Cookie: 'test=value', Authorization: 'Bearer test' },
  });
  assert.deepEqual(await (await worker.fetch(request, env)).json(), { names: {} });
  assert.equal((await worker.fetch(new Request('https://songaday.studio/gallery/studio-header.txt'), env)).status, 404);
});

test('/commission is a page here once requests open, and the Bandcamp listings until then', async () => {
  for (const path of ['/commission', '/commission/']) {
    const before = await fetchPath(path);
    assert.equal(before.status, 302, path);
    assert.equal(before.headers.get('Location'), 'https://jonathanmann.bandcamp.com/merch', path);
    assert.equal(before.headers.get('Cache-Control'), 'no-store', path);
    const env = {
      COMMISSION_REQUESTS: 'open',
      ASSETS: { fetch: async () => new Response('asset', { headers: { 'Content-Type': 'image/png' } }) }
    };
    const open = await worker.fetch(new Request(`https://songaday.studio${path}`), env);
    assert.equal(open.status, 200, path);
    assert.match(await open.text(), /Get a custom song written for you/, path);
  }
});

test('dead songaday.world hostnames go somewhere useful, on any path and over http', async () => {
  const cases = [
    ['https://market.songaday.world', '/', 'https://songaday.studio/links/'],
    ['http://market.songaday.world', '/song/42?x=1', 'https://songaday.studio/links/'],
    ['https://enter.songaday.world', '/', 'https://discord.gg/rGTQH7mFNS'],
    ['https://enter.songaday.world', '/anything', 'https://discord.gg/rGTQH7mFNS'],
    ['https://jamuary.songaday.world', '/', 'https://songaday.studio/jamuary']
  ];
  for (const [origin, path, location] of cases) {
    const response = await fetchPath(path, origin);
    assert.equal(response.status, 302, origin + path);
    assert.equal(response.headers.get('Location'), location, origin + path);
    assert.equal(response.headers.get('Cache-Control'), 'no-store', origin + path);
  }
});

test('same-site redirects keep the query string', async () => {
  const response = await fetchPath('/donate?utm_source=newsletter');
  assert.equal(response.headers.get('Location'), '/?utm_source=newsletter#donate');
  const games = await fetchPath('/games?utm_source=newsletter');
  assert.equal(games.headers.get('Location'), 'https://mann.cool/');
});

test('HTML pages revalidate, and only the personalized home page is private and uncached', async () => {
  // Node has no HTMLRewriter; this stand-in returns a response with immutable headers,
  // like the real one does for HEAD requests.
  globalThis.HTMLRewriter = class {
    on() { return this; }
    transform(response) {
      const frozen = new Response(response.body, response);
      Object.defineProperty(frozen, 'headers', { value: new Proxy(frozen.headers, {
        get(target, key) {
          if (key === 'set' || key === 'delete') return () => { throw new TypeError("Can't modify immutable headers."); };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      }) });
      return frozen;
    }
  };
  try {
    for (const [path, cache] of [['/', 'private, no-store'], ['/index.html', 'private, no-store'], ['/plugins/', 'no-cache']]) {
      for (const method of ['GET', 'HEAD']) {
        const label = `${method} ${path}`;
        const env = { ASSETS: { fetch: async () => new Response(method === 'HEAD' ? null : '<p>hi</p>', {
          headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"abc"' }
        }) } };
        const response = await worker.fetch(new Request(`https://songaday.studio${path}`, { method }), env);
        assert.equal(response.status, 200, label);
        assert.equal(response.headers.get('Cache-Control'), cache, label);
        assert.equal(response.headers.get('ETag'), null, label);
      }
    }
  } finally {
    delete globalThis.HTMLRewriter;
  }
});

test('the home page shows only the crypto method for the visitor’s country', async () => {
  const realFetch = globalThis.fetch;
  let cryptoMethodHandler;
  globalThis.fetch = async () => new Response(null, { status: 503 });
  globalThis.HTMLRewriter = class {
    on(selector, handler) {
      if (selector === '[data-crypto-method]') cryptoMethodHandler = handler;
      return this;
    }
    transform(response) { return response; }
  };
  const env = { ASSETS: { fetch: async () => new Response('<main></main>', { headers: { 'Content-Type': 'text/html' } }) } };
  const cases = [
    ['/', 'US', 'endaoment'],
    ['/', 'CA', 'direct'],
    ['/index.html', 'GB', 'direct'],
    ['/', undefined, 'endaoment'],
    ['/', null, 'endaoment'],
    ['/', 'XX', 'endaoment'],
    ['/', 'T1', 'endaoment']
  ];
  try {
    for (const [path, country, expected] of cases) {
      cryptoMethodHandler = undefined;
      const request = new Request(`https://songaday.studio${path}`);
      if (country !== undefined) Object.defineProperty(request, 'cf', { value: { country } });
      await worker.fetch(request, env);
      assert.ok(cryptoMethodHandler, `${path} ${country}`);

      for (const method of ['endaoment', 'direct']) {
        const actions = [];
        cryptoMethodHandler.element({
          getAttribute(name) {
            assert.equal(name, 'data-crypto-method');
            return method;
          },
          removeAttribute(name) { actions.push(`remove ${name} attribute`); },
          remove() { actions.push('remove element'); }
        });
        assert.deepEqual(actions, [method === expected ? 'remove hidden attribute' : 'remove element'], `${country} ${method}`);
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.HTMLRewriter;
  }
});

test('the plugins, films and links pages and assets still come from static assets', async () => {
  for (const path of ['/plugins/', '/films/', '/links/', '/assets/icons/tunes.png', '/songs-about-cats']) {
    const response = await fetchPath(path);
    assert.equal(response.status, 200, path);
    assert.equal(await response.text(), 'asset', path);
  }
});

// songaday.studio/node: the NODE application video page. Nothing links to it, search engines are
// asked to skip it, and its video and pictures are the ones the build and R2 actually have.
test('the NODE page stays unlisted and points at its own video, poster and font', async () => {
  const html = await readFile(new URL('node/index.html', root), 'utf8');
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.match(html, /<source src="\/assets\/video\/node-whatif\.mp4" type="video\/mp4">/);
  assert.match(html, /poster="\/assets\/images\/node\/whatif-poster\.webp"/);
  assert.match(html, /url\("\/node\/press-start-2p\.woff2"\)/);
  for (const file of ['profile.html', 'films.html', 'plugins/index.html', 'projects.json', 'links/index.html']) {
    assert.doesNotMatch(await readFile(new URL(file, root), 'utf8'), /\/node\//, file);
  }
  // Every level starts where the video says it does.
  const levels = [...html.matchAll(/data-t="([\d.]+)"[^>]*><span class="time">(\d+):(\d\d)<\/span>/g)];
  assert.equal(levels.length, 7);
  for (const [, seconds, minutes, rest] of levels) {
    assert.equal(Math.floor(Number(seconds)), Number(minutes) * 60 + Number(rest), seconds);
  }
  const production = await readFile(new URL('build-production.mjs', root), 'utf8');
  assert.match(production, /cp\('node', 'dist\/node'/);
});

test('www and http go to https://songaday.studio, but local previews stay on http', async () => {
  const www = await fetchPath('/plugins/', 'https://www.songaday.studio');
  assert.equal(www.status, 301);
  assert.equal(www.headers.get('Location'), 'https://songaday.studio/plugins/');
  const http = await fetchPath('/', 'http://songaday.studio');
  assert.equal(http.headers.get('Location'), 'https://songaday.studio/');
  const local = await fetchPath('/songs', 'http://localhost:8787');
  assert.equal(local.status, 302);
});

test('every page header links to the same sections', async () => {
  const navLinks = (html) => {
    const nav = html.match(/<nav class="site-sections"[\s\S]*?<\/nav>/);
    assert.ok(nav, 'site-sections nav is present');
    return [...nav[0].matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
  };
  const home = await readFile(new URL('profile.html', root), 'utf8');
  const plugins = await readFile(new URL('plugins/index.html', root), 'utf8');
  const films = await readFile(new URL('films.html', root), 'utf8');
  // Songs (Listen, See) · Films · Games · Software (Apps, Plugins) · Hire me (Personal,
  // Business, Conference troubadour) · Store.
  assert.deepEqual(navLinks(home), ['/listen', '/gallery/', '/films/', '/games', '/everything/', '/plugins/',
    '/commission', '/business/', '/conference-troubadour/', '/store/']);
  // The groups are <details> sharing a name, so one opens at a time and none needs a script.
  assert.deepEqual([...home.matchAll(/<details class="nav-group" name="site-nav">\s*<summary>([^<]+)<\/summary>/g)].map((match) => match[1]), ['Songs', 'Software', 'Hire me']);
  assert.match(plugins, /<a href="\/plugins\/" aria-current="page">Plugins<\/a>/);
  assert.deepEqual(navLinks(plugins), navLinks(home));
  assert.deepEqual(navLinks(films), navLinks(home));
  assert.match(plugins, /class="nav-donate" href="\/#donate"/);
  assert.match(films, /class="nav-donate" href="\/#donate"/);
  assert.match(films, /href="\/films\/" aria-current="page"/);
  assert.match(home, /class="nav-donate" href="#donate"/);
  assert.match(home, /id="donate"/);
});

test('the films feed is read in playlist order and rendered safely', async () => {
  const xml = await readFile(new URL('tests/fixtures/films-feed.xml', root), 'utf8');
  const films = parseFeed(xml);
  assert.deepEqual(films.map((film) => film.id), ['dZkMLlZ_2oc', 'MLCDgQNnTB0', 'AAAAAAAAAAA']);
  assert.equal(films[1].title, 'Marriage & Feminism');
  assert.equal(films[2].title, "It's $& 🎵 &#x110000;");
  assert.equal(films[0].published, '2026-10-14');

  const html = renderFilms([...films, { id: 'abcdefghijk', title: '<script>"x"</script>', published: '2015-02-03' }]);
  assert.match(html, /class="film film-featured"[\s\S]*dZkMLlZ_2oc\/maxresdefault\.jpg/);
  assert.match(html, /Marriage &amp; Feminism/);
  assert.match(html, /It&#39;s \$&amp; 🎵 &amp;#x110000;/);
  assert.match(html, /<time datetime="2026-10-14">October 2026<\/time>/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;&quot;x&quot;&lt;\/script&gt;/);
});

test('any spelling of /films or /links lands on the page', async () => {
  for (const path of ['/films', '/Films', '/FILMS/', '/links', '/Links', '/LINKS/', '/data', '/Data', '/node', '/NODE']) {
    const response = await fetchPath(path + '?from=x');
    assert.equal(response.status, 302, path);
    assert.equal(response.headers.get('Location'), path.replace(/\/$/, '').toLowerCase() + '/?from=x', path);
  }
});

test('the Films page is filled from the live playlist, and only on GET /films/', async () => {
  const feed = await readFile(new URL('tests/fixtures/films-feed.xml', root), 'utf8');
  const realFetch = globalThis.fetch;
  const fetched = [];
  const handlers = [];
  globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response(feed); };
  globalThis.HTMLRewriter = class {
    on(selector, handler) { handlers.push({ selector, handler }); return this; }
    transform(response) { return response; }
  };
  const env = { ASSETS: { fetch: async () => new Response('<div id="films-list"></div>', { headers: { 'Content-Type': 'text/html' } }) } };
  const fill = async () => {
    const list = handlers.find((entry) => entry.selector === '#films-list');
    if (!list) return null;
    let html = null;
    await list.handler.element({ setInnerContent(content, options) { html = content; assert.deepEqual(options, { html: true }); } });
    return html;
  };
  try {
    await worker.fetch(new Request('https://songaday.studio/films/'), env);
    assert.match(await fill(), /data-film-id="dZkMLlZ_2oc"/);
    assert.equal(fetched.length, 1);

    handlers.length = 0;
    fetched.length = 0;
    await worker.fetch(new Request('https://songaday.studio/films/', { method: 'HEAD' }), env);
    await worker.fetch(new Request('https://songaday.studio/'), env);
    assert.deepEqual(fetched.filter((url) => url === FILMS_FEED_URL), []);
    assert.equal(await fill(), null);

    // A failing feed leaves the built-in snapshot alone.
    globalThis.fetch = async () => new Response('blocked', { status: 403 });
    handlers.length = 0;
    await worker.fetch(new Request('https://songaday.studio/films/'), env);
    assert.equal(await fill(), null);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.HTMLRewriter;
  }
});

test('/year/<year> goes to that year on the home page calendar', async () => {
  const response = await fetchPath('/year/2014?from=x');
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), '/?from=x#year-2014');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  for (const path of ['/year/2008', '/year/3000', '/year/14', '/year/']) {
    const other = await fetchPath(path);
    assert.notEqual(other.status, 302, path);
  }
});

test('the newest song is picked from the channel feed and rendered safely', async () => {
  const xml = await readFile(new URL('tests/fixtures/songs-feed.xml', root), 'utf8');
  const song = latestSong(xml);
  assert.deepEqual(song, { id: 'VNWfqsdMXl8', title: 'The Broken Keys & <The Internet>', number: 6503 });
  const today = renderTodaySong(song, 6503);
  assert.match(today, /data-video-id="VNWfqsdMXl8"/);
  assert.match(today, /Here is today’s song, #6,503/);
  assert.match(today, /The Broken Keys &amp; &lt;The Internet&gt;/);
  assert.doesNotMatch(today, /<The Internet>/);
  assert.match(today, /Oct 21, 2026/);
  assert.match(renderTodaySong(song, 6504), /Here is the latest song, #6,503/);
  assert.match(renderTodaySong(song), /Here is the latest song, #6,503/);
  assert.equal(latestSong('<feed></feed>'), null);
});

test('the home page gets the live song, and only on GET /', async () => {
  const feed = await readFile(new URL('tests/fixtures/songs-feed.xml', root), 'utf8');
  const realFetch = globalThis.fetch;
  const fetched = [];
  const handlers = [];
  globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response(feed); };
  globalThis.HTMLRewriter = class {
    on(selector, handler) { handlers.push({ selector, handler }); return this; }
    transform(response) { return response; }
  };
  const env = { ASSETS: { fetch: async () => new Response('<div id="today"></div>', { headers: { 'Content-Type': 'text/html' } }) } };
  const fill = async () => {
    const card = handlers.find((entry) => entry.selector === '#today');
    if (!card) return null;
    let html = null;
    await card.handler.element({ setInnerContent(content, options) { html = content; assert.deepEqual(options, { html: true }); } });
    return html;
  };
  try {
    await worker.fetch(new Request('https://songaday.studio/'), env);
    assert.match(await fill(), /data-video-id="VNWfqsdMXl8"/);
    assert.deepEqual(fetched, [SONGS_FEED_URL]);

    handlers.length = 0;
    fetched.length = 0;
    await worker.fetch(new Request('https://songaday.studio/', { method: 'HEAD' }), env);
    await worker.fetch(new Request('https://songaday.studio/films/'), env);
    assert.deepEqual(fetched.filter((url) => url === SONGS_FEED_URL), []);
    assert.equal(await fill(), null);

    // A failing feed leaves the built-in snapshot alone.
    globalThis.fetch = async () => new Response('blocked', { status: 403 });
    handlers.length = 0;
    await worker.fetch(new Request('https://songaday.studio/'), env);
    assert.equal(await fill(), null);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.HTMLRewriter;
  }
});

test('the calendar numbers days like Song A Day and renders every year', () => {
  assert.equal(songNumberFor(2009, 0, 1), 1);
  assert.equal(songNumberFor(2026, 9, 21), 6503);
  assert.equal(songNumberFor(2026, 1, 30), 0);
  assert.equal(songNumberFor(2024, 1, 29), songNumberFor(2024, 1, 28) + 1);
  assert.deepEqual(yearImageSize(1), { width: 526, height: 119 });
  assert.deepEqual(yearImageSize(2), { width: 1052, height: 238 });

  const html = renderCalendar({ through: 6502, years: [
    { year: 2009, songs: 365, home: 'Berkeley' },
    { year: 2026, songs: 293, home: 'Hartford' }
  ] });
  assert.match(html, /id="year-2009">\s*<button[^>]+>\s*<img src="assets\/calendar\/2009\.webp\?v=6502"/);
  assert.match(html, /srcset="assets\/calendar\/2026\.webp\?v=6502 526w, assets\/calendar\/2026-2x\.webp\?v=6502 1052w"/);
  // No "@" in image paths: Cloudflare redirects it to "%40", an extra round trip per image.
  assert.doesNotMatch(html, /@/);
  assert.match(html, /<strong>2009<\/strong> <span>Berkeley · 365 songs<\/span>/);
  assert.match(html, /<strong>2026<\/strong> <span>Hartford · 293 so far<\/span>/);
  assert.match(html, /Through #6,502, October 20, 2026\./);
});

test('calendar.json has every year from 2009 and no songs from the future', async () => {
  const calendar = JSON.parse(await readFile(new URL('calendar.json', root), 'utf8'));
  assert.deepEqual(calendar.years.map((entry) => entry.year), calendar.years.map((_, index) => 2009 + index));
  assert.ok(calendar.years.reduce((sum, entry) => sum + entry.songs, 0) <= calendar.through);
  assert.ok(calendar.through <= songADayNumber());
});

test('the links page gets today’s song as a YouTube link', async () => {
  const feed = await readFile(new URL('tests/fixtures/songs-feed.xml', root), 'utf8');
  const realFetch = globalThis.fetch;
  const handlers = [];
  globalThis.fetch = async () => new Response(feed);
  globalThis.HTMLRewriter = class {
    on(selector, handler) { handlers.push({ selector, handler }); return this; }
    transform(response) { return response; }
  };
  const env = { ASSETS: { fetch: async () => new Response('<div id="today"></div>', { headers: { 'Content-Type': 'text/html' } }) } };
  try {
    await worker.fetch(new Request('https://songaday.studio/links/'), env);
    let html = null;
    await handlers.find((entry) => entry.selector === '#today').handler.element({ setInnerContent(content) { html = content; } });
    assert.match(html, /<a class="song" href="https:\/\/www\.youtube\.com\/watch\?v=VNWfqsdMXl8">/);
    assert.doesNotMatch(html, /<button/);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.HTMLRewriter;
  }

  const song = { id: 'VNWfqsdMXl8', title: 'A & B', number: 6503 };
  assert.match(renderTodaySongLink(song, 6503), /Today’s song[\s\S]*A &amp; B[\s\S]*#6,503 · Oct 21, 2026/);
  assert.match(renderTodaySongLink(song, 6504), /Latest song/);
});

test('the links page embeds the mailing list form only while sign-ups are open', async () => {
  const handlers = new Map();
  globalThis.HTMLRewriter = class {
    on(selector, handler) { handlers.set(selector, handler); return this; }
    transform(response) { return response; }
  };
  const env = {
    ASSETS: { fetch: async () => new Response('<div id="mailing-list"></div>', { headers: { 'Content-Type': 'text/html' } }) },
    COMMISSIONS_DB: {}, TURNSTILE_SITE_KEY: 'site-key', TURNSTILE_SECRET_KEY: 'secret-key', NEWSLETTER_SIGNUPS: 'open'
  };
  async function slot(url, bindings) {
    handlers.clear();
    await worker.fetch(new Request(url, { method: 'HEAD' }), bindings);
    let html = null;
    handlers.get('#mailing-list')?.element({ setInnerContent(content) { html = content; } });
    return html;
  }
  try {
    const links = 'https://songaday.studio/links/';
    const form = await slot(links, env);
    assert.ok(form.includes('action="/newsletter/subscribe?from=links"'));
    assert.match(form, /data-sitekey="site-key" data-action="newsletter"/);
    assert.ok(form.includes('src="/links/newsletter-page.js"'));
    assert.doesNotMatch(form, /secret-key/);
    const sent = await slot(links + '?newsletter=sent', env);
    assert.match(sent, /Check your email to confirm/);
    assert.doesNotMatch(sent, /<form/);
    assert.equal(await slot(links, { ...env, NEWSLETTER_SIGNUPS: '' }), null);
  } finally {
    delete globalThis.HTMLRewriter;
  }
});

test('every link on the links page goes somewhere', async () => {
  const html = await readFile(new URL('links/index.html', root), 'utf8');
  const local = [...html.matchAll(/href="(\/[^"]*)"/g)].map((match) => match[1]).filter((href) => !href.startsWith('/assets/'));
  assert.ok(local.length >= 10);
  for (const href of local) {
    const response = await fetchPath(href);
    assert.ok([200, 302].includes(response.status), href);
    if (response.status === 302) assert.ok(response.headers.get('Location'), href);
  }
  assert.match(html, /id="today"/);
  assert.match(html, /data-song-day="today"/);
  // Song A Day's streaming pages (Spotify lists it as "Song a Day", Apple Music as Jonathan Mann).
  assert.match(html, /open\.spotify\.com\/artist\/4O4Rkb6K3ppeXyVvD6zBJA/);
  assert.match(html, /music\.apple\.com\/us\/artist\/jonathan-mann\/188742143/);
  assert.doesNotMatch(html, /patreon/i);
});


test('calendar pointer selection respects scaled cells, leap days, gaps and snapshot limits', () => {
  const at = (year, day, month, through = 6502) => calendarSongAtPoint(year, ((day - 1) * 17 + 8) / 2, (month * 10 + 4) / 2, 263, 59.5, through);
  assert.equal(at(2009, 1, 0), 1);
  assert.equal(at(2009, 31, 11), 365);
  assert.equal(at(2024, 29, 1), songNumberFor(2024, 1, 29));
  assert.equal(at(2025, 29, 1), 0);
  assert.equal(at(2026, 20, 9), 6502);
  assert.equal(at(2026, 21, 9), 0);
  assert.equal(calendarSongAtPoint(2009, 16.5, 4, 526, 119, 6502), 0);
  assert.equal(calendarSongAtPoint(2009, 8, 9.5, 526, 119, 6502), 0);
  assert.equal(calendarSongAtPoint(2009, -1, 4, 526, 119, 6502), 0);
  assert.equal(calendarSongAtPoint(2009, 526, 4, 526, 119, 6502), 0);
  assert.equal(calendarSongAtPoint(2009, 8, 119, 526, 119, 6502), 0);
});

test('in one column the hero reads in page order: introduction, film, form, then the link back', async () => {
  const [html, css] = await Promise.all([readFile(new URL('profile.html', root), 'utf8'), readFile(new URL('profile.css', root), 'utf8')]);
  const area = { 'hero-intro': 'intro', 'hero-video': 'video', 'hero-donate': 'donate', 'hero-ask-row': 'ask' };
  const stage = html.slice(html.indexOf('<div class="hero-stage">'), html.indexOf('id="every-song"'));
  const written = Object.keys(area).sort((a, b) => stage.indexOf(`class="${a}"`) - stage.indexOf(`class="${b}"`)).map((name) => area[name]);
  assert.deepEqual(written, ['intro', 'video', 'donate', 'ask']);
  // The film is the reason and the form is the ask, so a phone shows them in that order too.
  const oneColumn = css.match(/@media \(max-width: 960px\) \{\s*\.hero-stage \{[^}]*grid-template-areas: ([^;]+);/)[1];
  assert.deepEqual([...oneColumn.matchAll(/"(\w+)"/g)].map((match) => match[1]), written);
});

test('the calendar only tells a mouse to hover', async () => {
  const [html, css, preview] = await Promise.all(['profile.html', 'profile.css', 'calendar-preview.mjs'].map((file) => readFile(new URL(file, root), 'utf8')));
  const help = html.match(/<p class="calendar-help" id="calendar-help">([\s\S]*?)<\/p>/)[1];
  assert.match(help, /^Each square is one day’s song\. <span class="calendar-help-mouse">Hover to preview; click to watch\.<\/span><span class="calendar-help-touch">Tap one to watch\.<\/span>/);
  // The page hides the hover wording under the same condition the preview script uses to skip hovering.
  const condition = preview.match(/matchMedia\('([^']+)'\)/)[1];
  assert.equal(condition, '(hover: hover) and (pointer: fine)');
  assert.match(css, /\.calendar-help-mouse \{ display: none; \}/);
  assert.ok(css.includes(`@media ${condition} {\n  .calendar-help-mouse { display: inline; }\n  .calendar-help-touch { display: none; }\n}`));
});

test('link preview bots get the page itself where people get a redirect', async () => {
  const asked = [];
  const env = {
    ASSETS: { fetch: async (request) => { asked.push(new URL(request.url).pathname); return new Response('page', { headers: { 'Content-Type': 'image/png' } }); } },
    GALLERY: { fetch: async () => new Response('gallery', { headers: { 'Content-Type': 'image/png' } }) },
  };
  const get = (path, agent) => worker.fetch(new Request('https://songaday.studio' + path, { headers: { 'User-Agent': agent } }), env);
  for (const agent of ['Twitterbot/1.0', 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)']) {
    for (const [path, page] of [['/now', '/now/'], ['/store', '/store/'], ['/Films', '/films/'], ['/themes', '/business/']]) {
      asked.length = 0;
      const response = await get(path, agent);
      assert.equal(response.status, 200, agent + ' ' + path);
      assert.deepEqual(asked, [page], agent + ' ' + path);
    }
    // Other sites still redirect.
    assert.equal((await get('/wamp', agent)).status, 302);
  }
  const person = await get('/now', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36');
  assert.equal(person.status, 302);
  assert.equal(person.headers.get('Location'), '/now/');
});

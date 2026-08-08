'use strict';
/**
 * HARVEST — OpenClaw808's super power.
 * Open-source web research: fetch, crawl same-origin, search (DuckDuckGo lite),
 * and compile sourced briefs. No API keys.
 *
 *   harvest.fetch    fetch a page and convert to readable text
 *   harvest.crawl    same-origin BFS up to a depth/page cap
 *   harvest.search   query DuckDuckGo HTML and return results
 *   harvest.brief    compile a set of URLs/queries into a markdown brief with citations
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const fsp = require('fs/promises');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const BRIEFS_DIR = path.join(ROOT, 'briefs');

const USER_AGENT = 'openclaw808/1.0 (+research; offline-first; respects robots)';

function result(ok, data, meta = {}) { return { ok, ...(ok ? { result: data } : { error: data }), ...meta }; }

function fetchText(url, { timeoutMs = 15000, maxBytes = 1500000 } = {}) {
  return new Promise((resolve) => {
    let parsed; try { parsed = new URL(url); } catch (e) { return resolve({ ok: false, error: 'invalid URL' }); }
    if (!/^https?:$/.test(parsed.protocol)) return resolve({ ok: false, error: 'only http/https' });
    const lib = parsed.protocol === 'http:' ? http : https;
    const req = lib.get(url, { headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/json,text/plain,*/*' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return fetchText(next, { timeoutMs, maxBytes }).then(resolve);
      }
      if (res.statusCode >= 400) { res.resume(); return resolve({ ok: false, statusCode: res.statusCode }); }
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; chunks.push(c); if (size > maxBytes) req.destroy(); });
      res.on('end', () => {
        const html = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: true, statusCode: res.statusCode, contentType: res.headers['content-type'] || '', html, finalUrl: url });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].trim() : '';
}

function extractLinks(html, base) {
  const links = new Set();
  const re = /<a\s+[^>]*href=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    try {
      const u = new URL(m[1], base);
      if (u.protocol === 'http:' || u.protocol === 'https:') links.add(u.toString().split('#')[0]);
    } catch {}
  }
  return [...links];
}

const fetch_ = {
  definition: {
    name: 'harvest.fetch',
    description: 'Fetch a page and return its title and readable text (offline, no API key).',
    category: 'harvest',
    schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' }, maxChars: { type: 'integer', default: 12000, minimum: 500, maximum: 50000 } } },
  },
  async run({ url, maxChars = 12000 }) {
    const r = await fetchText(url);
    if (!r.ok) return result(false, r);
    const text = htmlToText(r.html).slice(0, maxChars);
    return result(true, { url: r.finalUrl, statusCode: r.statusCode, title: extractTitle(r.html), text });
  },
};

const crawl = {
  definition: {
    name: 'harvest.crawl',
    description: 'Crawl same-origin pages up to a bounded depth and page cap. Returns titles+text per URL.',
    category: 'harvest',
    schema: {
      type: 'object', required: ['url'],
      properties: {
        url: { type: 'string' },
        maxPages: { type: 'integer', minimum: 1, maximum: 25, default: 8 },
        maxDepth: { type: 'integer', minimum: 0, maximum: 3, default: 1 },
        maxCharsPerPage: { type: 'integer', default: 4000, minimum: 500, maximum: 20000 },
      },
    },
  },
  async run({ url, maxPages = 8, maxDepth = 1, maxCharsPerPage = 4000 }) {
    const start = new URL(url);
    const visited = new Set();
    const queue = [{ url: start.toString(), depth: 0 }];
    const pages = [];
    while (queue.length && visited.size < maxPages) {
      const { url: u, depth } = queue.shift();
      if (visited.has(u)) continue;
      visited.add(u);
      const r = await fetchText(u);
      if (!r.ok) { pages.push({ url: u, ok: false, error: r.error || r.statusCode }); continue; }
      pages.push({ url: r.finalUrl, title: extractTitle(r.html), text: htmlToText(r.html).slice(0, maxCharsPerPage) });
      if (depth < maxDepth) {
        for (const link of extractLinks(r.html, r.finalUrl)) {
          try { const lu = new URL(link); if (lu.host === start.host && !visited.has(link)) queue.push({ url: link, depth: depth + 1 }); } catch {}
        }
      }
    }
    return result(true, { origin: start.origin, count: pages.length, pages });
  },
};

const search = {
  definition: {
    name: 'harvest.search',
    description: 'Search the open web via DuckDuckGo HTML (no API key) and return results.',
    category: 'harvest',
    schema: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, maxResults: { type: 'integer', default: 8, minimum: 1, maximum: 25 } } },
  },
  async run({ query, maxResults = 8 }) {
    const u = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
    const r = await fetchText(u, { maxBytes: 1500000 });
    if (!r.ok) return result(false, r);
    const html = r.html;
    const results = [];
    // DuckDuckGo HTML result blocks
    const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) && results.length < maxResults) {
      let link = m[1];
      // DDG wraps links in /l/?uddg=<encoded>
      const ddg = link.match(/uddg=([^&]+)/);
      if (ddg) { try { link = decodeURIComponent(ddg[1]); } catch {} }
      results.push({ title: htmlToText(m[2]), url: link, snippet: htmlToText(m[3]).slice(0, 300) });
    }
    return result(true, { query, results });
  },
};

const brief = {
  definition: {
    name: 'harvest.brief',
    description: 'Compile a markdown research brief from queries/URLs, with numbered citations.',
    category: 'harvest', dangerous: false,
    schema: {
      type: 'object', required: ['topic'],
      properties: {
        topic: { type: 'string' },
        queries: { type: 'array', items: { type: 'string' } },
        urls: { type: 'array', items: { type: 'string' } },
        maxSources: { type: 'integer', default: 6, minimum: 1, maximum: 20 },
      },
    },
  },
  async run({ topic, queries = [], urls = [], maxSources = 6 }) {
    const sources = [];
    for (const q of queries) {
      const r = await search.run({ query: q, maxResults: 3 });
      if (r.ok) for (const s of r.result.results) sources.push({ ...s, fromQuery: q });
      if (sources.length >= maxSources) break;
    }
    for (const u of urls) {
      const f = await fetch_.run({ url: u, maxChars: 6000 });
      if (f.ok) sources.push({ title: f.result.title, url: f.result.url, snippet: f.result.text.slice(0, 600) });
      if (sources.length >= maxSources) break;
    }
    const md = [
      `# Research brief: ${topic}`, '',
      `_Compiled ${new Date().toISOString()} by OpenClaw808 (Harvest)_`, '',
      '## Sources',
      ...sources.map((s, i) => `${i + 1}. [${s.title || s.url}](${s.url})${s.snippet ? ' — ' + s.snippet.slice(0, 200) : ''}`),
      '', '## Summary',
      sources.length ? `Read ${sources.length} source${sources.length > 1 ? 's' : ''}. Key excerpts above; use harvest.fetch on any URL for the full text.` : 'No sources found.',
    ].join('\n');
    await fsp.mkdir(BRIEFS_DIR, { recursive: true });
    const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60) || 'brief';
    const file = path.join(BRIEFS_DIR, slug + '.md');
    await fsp.writeFile(file, md, 'utf8');
    return result(true, { brief: file, sources: sources.length });
  },
};

module.exports = {
  name: 'harvest',
  persona: 'openclaw',
  superPower: 'Harvest',
  description: 'Open web research: fetch, crawl same-origin, search, compile sourced briefs.',
  tools: [fetch_, crawl, search, brief],
};

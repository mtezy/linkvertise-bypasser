const express = require('express');
const { chromium } = require('playwright');
const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
const app = express();

app.use(express.json());
app.use(express.static('public'));

const PORT = process.env.PORT || 3456;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ─── Shared browser (pre-warmed) ──────────────────────────────────────
let browser = null;
let context = null;

async function warmBrowser() {
  if (browser) return;
  console.log('[browser] Warming up...');
  browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
  });
  context = await browser.newContext({
    userAgent: UA,
    viewport: { width: 1280, height: 720 }
  });
  // Pre-warm with a quick cloudflare pass
  try {
    const page = await context.newPage();
    await page.goto('https://linkvertise.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.close();
    console.log('[browser] Pre-warmed');
  } catch(e) {
    console.log('[browser] Pre-warm skipped:', e.message);
  }
}
warmBrowser(); // Start warming immediately

async function getCtx() {
  if (!context) await warmBrowser();
  return context;
}

// ─── Linkvertise Bypass (Playwright - needs CF bypass) ─────────────────

async function bypassLinkvertise(page, url) {
  const parsed = new URL(url);
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) throw new Error('Invalid Linkvertise URL');
  
  const userId = parts[0];
  const linkId = parts[1];
  const lvUrl = `https://linkvertise.com/${userId}/${linkId}?o=sharing`;
  
  console.log(`[bypass] ${lvUrl}`);
  
  await page.goto(lvUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
  
  const gql = async (query) => page.evaluate(async (q) => {
    const r = await fetch('https://publisher.linkvertise.com/graphql', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://linkvertise.com',
        'Referer': window.location.href,
        'Accept': 'application/json',
      },
      body: JSON.stringify({ query: q })
    });
    return r.json();
  }, query);
  
  const contentQ = `{ getContent(input: { userIdAndUrl: { user_id: ${userId}, url: "${linkId}" } }) { __typename ... on ContentAccessTaskSet { tasks { __typename ... on WaitTask { id } ... on AdTask { id } ... on SocialTask { id } ... on PremiumTask { id } } } ... on DetailPageTargetData { type url paste } } }`;
  
  for (let round = 0; round < 15; round++) {
    const result = await gql(contentQ);
    const data = result?.data?.getContent;
    if (!data) throw new Error('API returned no data');
    
    console.log(`[bypass] R${round+1}: ${data.__typename}`);
    
    if (data.__typename === 'DetailPageTargetData') {
      const dest = data.url || data.paste;
      if (dest) { console.log(`[bypass] -> ${dest}`); return dest; }
      throw new Error('Unlocked but no URL');
    }
    
    const tasks = (data.tasks || []).filter(t => t.__typename !== 'PremiumTask');
    if (tasks.length === 0) throw new Error('Premium required');
    
    // Fire all completeTask mutations in parallel (startTask is unnecessary)
    const taskIds = tasks.map(t => t.id);
    await Promise.allSettled(taskIds.map(tid =>
      gql(`mutation { completeTask(input: { userIdAndUrl: { user_id: ${userId}, url: "${linkId}" } }, task_id: "${tid}") { __typename } }`).catch(() => {})
    ));
    // Minimal delay for server-side processing
    await page.waitForTimeout(50);
  }
  throw new Error('Max rounds exceeded');
}

// ─── Content Scraper (HTTP - fast, no browser needed) ──────────────────

async function scrapeHttp(url) {
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^www\./, '');
  const headers = { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml,application/json,*/*' };

  try {
    // rentry.co
    if (host === 'rentry.co' || host === 'rentry.org') {
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
      const html = await resp.text();
      const m = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
      if (m) return stripHtml(m[1]);
      const m2 = html.match(/<div[^>]*class="[^"]*entry-text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      if (m2) return stripHtml(m2[1]);
      return stripHtml(html);
    }

    // pastebin.com
    if (host === 'pastebin.com') {
      const id = parsed.pathname.split('/').filter(Boolean).pop();
      if (id) {
        const resp = await fetch(`https://pastebin.com/raw/${id}`, { headers, signal: AbortSignal.timeout(10000) });
        return await resp.text();
      }
    }

    // justpaste.it
    if (host === 'justpaste.it' || host === 'jpst.it') {
      let slug;
      if (host === 'jpst.it') {
        const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(10000) });
        slug = new URL(r.url).pathname.split('/').filter(Boolean).pop();
      } else {
        slug = parsed.pathname.split('/').filter(Boolean).pop();
      }
      if (slug) {
        const resp = await fetch(`https://justpaste.it/raw/${slug}`, { headers, signal: AbortSignal.timeout(10000) });
        const html = await resp.text();
        if (!html.trim().startsWith('<!DOCTYPE') && !html.trim().startsWith('<html')) return html;
        return stripHtml(html);
      }
    }

    // pastelink.net
    if (host === 'pastelink.net') {
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
      const html = await resp.text();
      const m = html.match(/<div[^>]+id="body-display"[^>]*>([\s\S]*?)<\/div>/i);
      return m ? stripHtml(m[1]) : stripHtml(html);
    }

    // pastescript.com
    if (host === 'pastescript.com') {
      const id = parsed.pathname.split('/').filter(Boolean).pop();
      if (id) {
        const resp = await fetch(`https://pastescript.com/api/pastes?id=${id}`, { 
          headers: { ...headers, 'Accept': 'application/json' },
          signal: AbortSignal.timeout(10000)
        });
        const text = await resp.text();
        try {
          const d = JSON.parse(text);
          if (d?.success && d.data) {
            const paste = Array.isArray(d.data) ? d.data[0] : d.data;
            return paste?.content || text;
          }
        } catch {}
        return text;
      }
    }

    // Generic
    const resp = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    const html = await resp.text();
    return stripHtml(html);
  } catch (e) {
    console.log(`[scrape] HTTP error for ${url}: ${e.message}`);
    return null;
  }
}

function stripHtml(html) {
  if (!html) return '';
  const text = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

function extractLinks(text) {
  if (!text) return [];
  const links = text.match(/https?:\/\/[^\s<>"')\]]+/g) || [];
  return [...new Set(links.map(l => l.replace(/[.,;:!?]+$/, '').replace(/\)$/, '')))];
}

function categorize(links) {
  const cats = {
    mega: [], bunkr: [], mediafire: [], gofile: [],
    dropbox: [], gdrive: [], pixeldrain: [], cyberdrop: [], other: []
  };
  const rules = {
    mega: h => h.includes('mega.nz') || h.includes('mega.co.nz'),
    bunkr: h => h.includes('bunkr'),
    mediafire: h => h.includes('mediafire.com'),
    gofile: h => h.includes('gofile.io'),
    dropbox: h => h.includes('dropbox.com'),
    gdrive: h => h.includes('drive.google.com'),
    pixeldrain: h => h.includes('pixeldrain.com'),
    cyberdrop: h => h.includes('cyberdrop'),
  };
  for (const link of links) {
    let matched = false;
    try {
      const h = new URL(link).hostname.replace(/^www\./, '');
      for (const [cat, fn] of Object.entries(rules)) {
        if (fn(h)) { cats[cat].push(link); matched = true; break; }
      }
    } catch {}
    if (!matched) cats.other.push(link);
  }
  return cats;
}

// ─── Routes ───────────────────────────────────────────────────────────

// Main bypass + auto-extract
app.get('/api/bypass', async (req, res) => {
  const t0 = Date.now();
  const url = req.query.url;
  
  if (!url) return res.status(400).json({ status: 'error', error: 'Missing url' });
  try { new URL(url); } catch { return res.status(400).json({ status: 'error', error: 'Invalid URL' }); }

  console.log(`[api] bypass ${url}`);

  let page = null;
  try {
    const ctx = await getCtx();
    page = await ctx.newPage();
    
    // Phase 1: Bypass linkvertise (browser - needed for CF)
    const destUrl = await bypassLinkvertise(page, url);
    
    const response = {
      status: 'success',
      destination: destUrl,
      duration: `${((Date.now() - t0) / 1000).toFixed(1)}s`
    };

    // Phase 2: Scrape destination (HTTP - fast, parallel-friendly)
    if (!req.query.noextract) {
      const content = await scrapeHttp(destUrl);
      if (content) {
        const links = extractLinks(content);
        response.extracted = { total_links: links.length, links: categorize(links) };
      }
    }
    
    return res.json(response);
  } catch (e) {
    console.error(`[api] error: ${e.message}`);
    return res.json({ status: 'error', error: e.message, duration: `${((Date.now()-t0)/1000).toFixed(1)}s` });
  } finally {
    if (page) await page.close().catch(() => {});
  }
});

// Direct scrape (HTTP only, no browser)
app.get('/api/scrape', async (req, res) => {
  const t0 = Date.now();
  const url = req.query.url;
  if (!url) return res.status(400).json({ status: 'error', error: 'Missing url' });

  console.log(`[scrape] ${url}`);
  try {
    const content = await scrapeHttp(url);
    if (!content) return res.json({ status: 'error', error: 'No content extracted' });
    const links = extractLinks(content);
    return res.json({
      status: 'success',
      url, total_links: links.length,
      links: categorize(links),
      duration: `${((Date.now()-t0)/1000).toFixed(1)}s`
    });
  } catch (e) {
    return res.json({ status: 'error', error: e.message });
  }
});

// Health
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', browser: !!browser, prewarmed: !!context });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Bypasser ready on http://0.0.0.0:${PORT}`);
});

process.on('SIGTERM', async () => {
  if (browser) await browser.close();
  process.exit(0);
});

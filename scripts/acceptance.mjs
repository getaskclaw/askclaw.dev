import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { chromium } from 'playwright';
import astroConfig from '../astro.config.mjs';
import { verifyLanguage } from './verify-language.mjs';
import { I18N } from '../src/utils/picker-i18n.js';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const distRoot = resolve(projectRoot, 'dist');

function normalizeBasePath(value) {
  let base = value || '/';
  if (!base.startsWith('/')) base = `/${base}`;
  if (!base.endsWith('/')) base += '/';
  return base === '//' ? '/' : base;
}

async function detectDistBasePath() {
  try {
    const indexHtml = await readFile(resolve(distRoot, 'index.html'), 'utf8');
    const canonicalPath = indexHtml.match(/<link rel="canonical" href="https:\/\/askclaw\.dev([^\"]*)"/)?.[1];
    if (canonicalPath) return normalizeBasePath(canonicalPath);
  } catch {
    // A missing or incomplete dist falls back to the Astro config; the gate will report the real
    // missing-artifact failure below instead of masking it here.
  }
  return normalizeBasePath(astroConfig.base ?? '/');
}

// The base is explicit from SITE_BASE when the gate receives it; otherwise infer the already-built
// artifact's canonical URL so `SITE_BASE=... npm run build && <gate>` checks the same build.
const previewPrefix = normalizeBasePath(process.env.SITE_BASE ?? await detectDistBasePath());
const basePrefix = previewPrefix === '/' ? '' : previewPrefix.replace(/\/$/, '');
const redirectManifest = JSON.parse(await readFile(resolve(distRoot, '_zh-first-redirects.json'), 'utf8'));
// The hand-written English page is the mirror contract: the Astro English / page must still carry every
// repo card, heading, rule and figure from it. That page is repo-owned (public/en.html, folded into
// public/ as the single source of truth); the older ~/2609/askclaw.dev checkout is a historical
// archive and keeps the superseded W38 copy, so it is no longer the mirror source.
// Facts the page copy must agree with come from the published data, not from typed-in values
// (scripts/check-claims.py is the strict gate; these browser-side checks read the same files).
const axesLanes = JSON.parse(await readFile(resolve(projectRoot, 'src/data/axes.json'), 'utf8'));
const claimsRegistry = JSON.parse(await readFile(resolve(projectRoot, 'scripts/figures.json'), 'utf8'));
const currentWeek = axesLanes.map((lane) => lane.wk).sort().at(-1);
const mirrorSource = resolve(process.env.MIRROR_EN_SOURCE ?? resolve(projectRoot, 'public', 'en.html'));
if (!existsSync(mirrorSource)) {
  throw new Error(
    `Hand-written English page not found: ${mirrorSource}\n`
    + 'The English / mirror check compares the built page against the hand-written page in this repo\n'
    + '(public/en.html, the single source of truth for the English mirror).\n'
    + 'Set MIRROR_EN_SOURCE to its path when the checkout layout differs, e.g.\n'
    + '  MIRROR_EN_SOURCE=<checkout>/public/en.html npm run acceptance',
  );
}
// The resolved base is explicit from SITE_BASE or inferred from the built canonical URL; the
// production root and any prefixed preview build are checked without editing this script.
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

function distPath(urlPath) {
  const withoutPrefix = urlPath.startsWith(previewPrefix)
    ? urlPath.slice(previewPrefix.length) || '/'
    : urlPath;
  const cleanPath = withoutPrefix.endsWith('/')
    ? `${withoutPrefix}index.html`
    : withoutPrefix;
  const candidate = resolve(distRoot, cleanPath.replace(/^\/+/, ''));
  if (candidate !== distRoot && !candidate.startsWith(`${distRoot}/`)) return null;
  return candidate;
}

const configuredBaseUrl = (process.env.ACCEPTANCE_BASE_URL
  ?? (process.argv.includes('--live') ? new URL(astroConfig.base, astroConfig.site).href : undefined))?.replace(/\/+$/, '');
let server = null;

const handleRequest = async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const pathname = decodeURIComponent(url.pathname);
  const relative = pathname.slice(basePrefix.length);
  const to = redirectManifest.redirects[relative.endsWith('/') ? relative : relative + '/'];
  if (to) {
    const [path, hash] = to.split('#');
    response.writeHead(301, { Location: `${basePrefix}${path}${url.search}${hash ? '#' + hash : ''}` });
    response.end();
    return;
  }
  const path = distPath(pathname);
  if (!path) {
    response.writeHead(400);
    response.end('Bad path');
    return;
  }
  try {
    const body = await readFile(path);
    response.writeHead(200, {
      'Content-Type': mimeTypes[extname(path)] ?? 'application/octet-stream',
      'Content-Length': body.byteLength,
      'Cache-Control': 'no-store',
    });
    if (request.method !== 'HEAD') response.end(body);
    else response.end();
  } catch {
    response.writeHead(404);
    response.end('Not found');
  }
};

let baseUrl = configuredBaseUrl;
if (!baseUrl) {
  server = createServer(handleRequest);
  await new Promise((resolveServer) => server.listen(0, '127.0.0.1', resolveServer));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}${basePrefix}`;
}

const routes = process.env.ACCEPTANCE_ROUTES?.split(',') ?? ['/', '/method/', '/claim/', '/rank/', '/en/', '/en/claim/', '/en/rank/', '/claude-opus-5-5/', '/en/claude-opus-5-5/', '/gpt-5.6-sol-900k/', '/deepseek/', '/en/deepseek/', '/claude/', '/en/gpt/'];

// NA channel semantics (owner r2): p = effective passes, n = case slots (NA included), na =
// held/void cases that count as neither a win nor a loss. An all-held axis (n > 0, na === n)
// shows NA; a lane with any all-held selected axis is unranked ('—', sorted last), because a
// hold must not outrank a real pass. n === 0 means the lane never sat that axis.
const heldOf = (cell) => cell.na ?? 0;
const usableOf = (cell) => (cell.n > 0 ? cell.n - heldOf(cell) : 0);
const expectedRankRows = (lanes, active) => lanes
  .filter((lane) => active.every((axis) => lane.axis[axis].n > 0))
  .map((lane) => {
    if (active.some((axis) => usableOf(lane.axis[axis]) === 0)) return { lane, min: null, sum: null };
    const values = active.map((axis) => lane.axis[axis].p);
    return {
      lane,
      min: Math.min(...values),
      sum: values.reduce((total, value) => total + value, 0),
    };
  })
  .sort((a, b) => {
    if (a.min === null || b.min === null) return (a.min === null) - (b.min === null);
    return b.min - a.min || b.sum - a.sum;
  });

const browser = await chromium.launch({ headless: true });
const results = [];
let failed = false;

try {
  // EN-only outreach window regression check (replaces bidirectional verifyLanguage)
  {
    const ctx = await browser.newContext();
    try {
      await ctx.addInitScript(() => localStorage.setItem('askclaw-lang', 'zh-CN'));
      const enPage = await ctx.newPage();
      await enPage.goto(`${baseUrl}/en/`, { waitUntil: 'networkidle' });
      if (new URL(enPage.url()).pathname !== `${basePrefix}/en/`) throw new Error(`Expected /en/ without redirect loop, got ${enPage.url()}`);
      if (!await enPage.locator('#cost-cut').isVisible()) throw new Error('#cost-cut banner not visible on /en/');
      if (await enPage.locator('a[href^="mailto:chase@askclaw.dev"]').count() < 1) throw new Error('Missing mailto:chase@askclaw.dev on /en/');
      const probeHref = await enPage.locator('a[href$="/probe/inference_waste_probe.py"]').getAttribute('href');
      if (!probeHref) throw new Error('Missing probe source link on /en/');
      const probeRes = await enPage.request.get(new URL(probeHref, baseUrl).href);
      if (probeRes.status() !== 200) throw new Error(`Probe script HTTP ${probeRes.status()}`);
      if (await enPage.locator('.chat-widget').count() !== 0) throw new Error('.chat-widget must be hidden on /en/');
      if (await enPage.locator('.language-toggle').count() !== 0) throw new Error('.language-toggle must be hidden on /en/');
      results.push({ enOnlyOutreachCheck: true });
    } finally {
      await ctx.close();
    }
  }
  for (const route of routes) {
    const isRankRoute = route === '/rank/' || route === '/en/rank/';
    // The home pages (zh and en) are the model picker.
    const isPickRoute = route === '/' || route === '/en/';
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const consoleErrors = [];
    const consoleMessages = [];
    const pageErrors = [];
    const requestFailed = [];
    const requests = [];
    const httpErrors = [];
    page.on('console', (message) => {
      consoleMessages.push({ type: message.type(), text: message.text() });
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('request', (request) => requests.push({ url: request.url(), type: request.resourceType() }));
    page.on('response', (response) => {
      if (response.status() >= 400) httpErrors.push({ url: response.url(), status: response.status() });
    });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('requestfailed', (request) => {
      requestFailed.push(`${request.method()} ${request.url()} :: ${request.failure()?.errorText ?? 'unknown'}`);
    });

    // Observer is test instrumentation only, not a script shipped by the site.
    await page.addInitScript(() => {
      window.__acceptanceLcp = null;
      new PerformanceObserver((list) => {
        window.__acceptanceLcp = list.getEntries().at(-1)?.startTime ?? null;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    });
    const response = await page.goto(`${baseUrl}${route}`, { waitUntil: 'networkidle' });
    const mainText = await page.locator('main').innerText();
    const mainHtml = await page.locator('main').innerHTML();
    const initialTransfer = await page.evaluate(() => {
      const documentBytes = performance.getEntriesByType('navigation').reduce((sum, entry) => sum + entry.transferSize, 0);
      const resourceBytes = performance.getEntriesByType('resource').reduce((sum, entry) => sum + entry.transferSize, 0);
      return { documentBytes, resourceBytes, totalBytes: documentBytes + resourceBytes };
    });
    const lcpMs = await page.evaluate(() => window.__acceptanceLcp);
    const result = {
      route,
      status: response?.status() ?? null,
      contentChars: mainText.trim().length,
      domChars: mainHtml.length,
      contentText: mainText,
      consoleErrors,
      consoleMessages,
      pageErrors,
      requestFailed,
      httpErrors,
      requests,
      initialTransfer,
      lcpMs,
    };

    if (!response || response.status() !== 200 || result.contentChars === 0 || consoleErrors.length || pageErrors.length || requestFailed.length) {
      failed = true;
    }

    if (isRankRoute) {
      const english = route === '/en/rank/';
      const englishLabels = {
        kimi: { vendor: 'Kimi official coding' },
        'kimi-k31-pro-high': { vendor: 'Kimi official coding endpoint' },
        'gpt-luna': { name: 'gpt-5.6-luna-900k (high band)' },
        ds: { vendor: 'DeepSeek official' },
        doubao: { vendor: 'Volcengine Ark Agent Plan' },
        'gpt-sol': { name: 'gpt-5.6-sol-900k (high band)' },
        gp: { vendor: 'Community self-hosted 3×V100' },
        stepfun: { vendor: 'stepfun plan endpoint' },
        claude: { vendor: 'Anthropic subscription lane' },
        'claude-sonnet': { vendor: 'Anthropic subscription lane' },
        'claude-fable': { vendor: 'Anthropic subscription lane' },
        'wb2-hy4': { name: 'hy4-preview-f (WorkBuddy direct)', vendor: 'WorkBuddy direct' },
        'wb2-d41f': { name: 'deepseek-v4.1-flash (WorkBuddy direct)', vendor: 'WorkBuddy direct' },
        'wb2-g53f': { name: 'glm-5.3-flash (WorkBuddy direct)', vendor: 'WorkBuddy direct' },
        'wb2-m3': { name: 'minimax-m3 (WorkBuddy direct)', vendor: 'WorkBuddy direct' },
      };
      result.chipCount = await page.locator('.chip').count();
      await page.locator('[data-preset="build,ops,ui-build"]').click();
      result.presetRowCount = await page.locator('#rank-body tr').count();
      const sourceLanes = JSON.parse(await readFile(resolve(projectRoot, 'src/data/axes.json'), 'utf8'));
      // Counts come from the published data, not from constants: one chip per axis (amber.db axes.sql),
      // one row per lane that sat every selected axis.
      const siteAxes = JSON.parse(await readFile(resolve(projectRoot, 'src/data/site-data.json'), 'utf8')).axes;
      // English axis names come from the published data too (amber.db axes.sql).
      const axisName = (id) => siteAxes.find((a) => a.id === id).name_en;
      if (result.chipCount !== siteAxes.length
        || result.presetRowCount !== expectedRankRows(sourceLanes, ['build', 'ops', 'ui-build']).length) failed = true;
      const shippedLanes = JSON.parse(await page.locator('#rank-app').getAttribute('data-lanes'));
      // Display names come from the same dictionary the pages read (picker-i18n card titles); the DB name stays in `record`.
      const expectedLanes = sourceLanes.map((lane) => ({
        ...lane,
        ...(english ? englishLabels[lane.id] : { vendor: lane.id === 'kimi' ? 'Kimi 官方 coding' : lane.vendor }),
        ...(I18N[english ? 'en' : 'zh'].laneLabels[lane.id]?.card ? { name: I18N[english ? 'en' : 'zh'].laneLabels[lane.id].card } : {}),
      }));
      result.laneDataPreserved = isDeepStrictEqual(shippedLanes, expectedLanes);
      result.kimiVendor = await page.locator('#rank-body tr').filter({ has: page.locator('a').filter({ hasText: /^k3$/ }) }).locator('small').innerText();
      result.presetContent = await page.locator('#rank-body').innerText();
      if (!result.laneDataPreserved || result.kimiVendor !== (english ? 'Kimi official coding' : 'Kimi 官方 coding')) failed = true;
      const axes = ['build', 'ops', 'ui-build'];
      // The DOM keeps every lane that has case slots on the selected axes, in the same order the
      // board sorts them: ranked lanes first, then wholly held lanes showing '—'.
      const expectedOrder = expectedRankRows(expectedLanes, axes).map((row) => row.lane.name);
      result.rankOrderPreserved = isDeepStrictEqual(await page.locator('#rank-body .lane a').allTextContents(), expectedOrder);
      await page.locator('#clear-rank').click();
      const cleared = await page.locator('.chip[aria-pressed="true"]').count() === 0;
      await page.locator('[data-face="build"]').focus();
      await page.keyboard.press('Space');
      const toggled = await page.locator('[data-face="build"]').getAttribute('aria-pressed') === 'true';
      await page.locator('[data-preset="build,ops,ui-build"]').click();
      result.chipInteractionPassed = cleared && toggled && await page.locator('.chip[aria-pressed="true"]').count() === 3;
      if (!result.rankOrderPreserved || !result.chipInteractionPassed) failed = true;

      if (english) {
        await page.getByRole('button', { name: 'Everyday engineering', exact: true }).click();
        result.everydayRows = await page.locator('#rank-body tr').count();
        result.englishVerdict = await page.locator('#rank-verdict').innerText();
        result.englishHeadings = await page.locator('#rank-head th').allTextContents();
        // W40: claude-sonnet-5-5 is the first lane at 6/6 on both coding and ops, so the
        // everyday preset's leading lowest-pass count moved from 5 to 6.
        if (result.everydayRows !== expectedLanes.length
          || !result.englishVerdict.startsWith(`Selected: ${axisName('build')} + ${axisName('ops')}. Lowest pass count: 6.`)
          || !isDeepStrictEqual(result.englishHeadings, ['#', 'Lane (model × endpoint)', 'Total score', axisName('build'), axisName('ops'), 'Weakest axis', 'Combined', 'Week / cases'])) failed = true;
        result.englishPresets = [];
        for (const button of await page.locator('[data-preset]').all()) {
          const preset = await button.getAttribute('data-preset');
          const active = preset.split(',');
          // NA-aware: a lane with a wholly held selected axis leaves the ordering, shows '—' and
          // sorts to the end of the board; every other lane keeps the lowest-pass order.
          const expected = expectedRankRows(expectedLanes, active).map((row) => row.lane.name);
          await button.click();
          const passed = isDeepStrictEqual(await page.locator('#rank-body .lane a').allTextContents(), expected)
            && !/[\u3400-\u9fff]/u.test(await page.locator('main').innerText());
          result.englishPresets.push({ preset, passed });
          if (!passed) failed = true;
        }
        await page.locator('#clear-rank').click();
        await page.locator('[data-face="text"]').click();
        result.englishSaturation = await page.locator('#rank-saturation').innerText();
        // gpt-6-astra-900k and space-bunny-alpha (text 2/3, W39) break Text saturation: the note must stay hidden. (step-5-preview, which did so until W38, scored 3/3 in W41.)
        if (await page.locator('#rank-saturation').isVisible()) failed = true;
        await page.locator('#clear-rank').click();
        if (await page.locator('#rank-verdict').innerText() !== 'Nothing selected yet. Choose a work type to start.'
          || await page.locator('#rank-body').innerText() !== 'Choose a work type to display the lanes.') failed = true;
      } else {
        result.englishRankLink = await page.getByRole('link', { name: 'English version → /en/rank/', exact: true }).getAttribute('href');
        if (result.englishRankLink !== `${basePrefix}/en/rank/`) failed = true;
      }

      await page.locator('#clear-rank').click();
      const convergenceChip = page.locator('[data-face="convergence"]');
      result.convergenceChip = await convergenceChip.innerText();
      await convergenceChip.click();
      result.convergenceRows = await page.locator('#rank-body .lane a').allTextContents();
      result.convergenceScores = await page.locator('#rank-body .cell').allTextContents();
      const convergenceIds = ['devin', 'kimi', 'wb', 'gpt-luna', 'ds', 'ocgo', 'doubao', 'claude', 'stepfun', 'gpt-sol', 'ollama', 'gp', 'astra', 'gpt6-sol', 'gpt6-luna', 'cc-m26p', 'claude-sonnet', 'claude-fable', 'gpt61-sol', 'wb2-hy4', 'wb2-d41f', 'wb2-g53f', 'luna56', 'luna56k', 'luna6', 'claude-haiku', 'laguna-np', 'laguna-cc', 'swe2-http-max', 'swe2-http-medium', 'swe2-http-high', 'gpt56-sol', 'gpt56-terra', 'gpt6-astra', 'gpt6-sol-std', 'kimi-k31-pro-high', 'workbuddy-hy4free-high', 'cc-sb', 'wb2-m3'];  // 2026-10-08: claude-haiku (Nous Portal) passed the convergence case; 2026-10-09: laguna-np / laguna-cc (owner record #4)
      // space-bunny-alpha sat the convergence case and lost it: 0/1 is a real negative, not a hold.
      const convergenceScoresExpected = convergenceIds.map((id) => (id === 'cc-sb' || id === 'wb2-m3' ? '0/1' : '1/1'));
      result.convergencePassed = result.convergenceChip === (english ? 'Convergence37/39 full marks' : '收敛37/39 满分')
        && await convergenceChip.getAttribute('aria-pressed') === 'true'
        && isDeepStrictEqual(result.convergenceRows, convergenceIds.map((id) => expectedLanes.find((lane) => lane.id === id).name))
        && isDeepStrictEqual(result.convergenceScores, convergenceScoresExpected);
      if (!result.convergencePassed) failed = true;
      await page.locator('#clear-rank').click();
    }

    if (route === '/method/') {
      result.scorePeriods = [];
      // Ollama shows its current lane score; CrofAI is frozen and keeps its sealed record (an owner-pinned value in the registry).
      for (const repo of ['amber-ollama', 'amber-crof']) {
        const repoLanes = axesLanes.filter((lane) => lane.repo === repo);
        const pinned = claimsRegistry.cards?.[repo] ?? {};
        const scores = [...repoLanes.map((lane) => `${lane.total}/${lane.n}`), ...(pinned.frozen_scores ?? [])];
        const weeks = [...repoLanes.map((lane) => lane.wk), ...(pinned.historical_weeks ?? [])];
        const text = await page.locator(`.repo-card[href="https://github.com/getaskclaw/${repo}"]`).innerText();
        const plain = text.replace(/['\u2019]/g, '');
        const passed = scores.some((score) => plain.includes(score)) && weeks.some((week) => text.includes(week));
        result.scorePeriods.push({ repo, text, passed });
        if (!passed) failed = true;
      }
      // The historical /21 composite origin is fact and must remain visible.
      result.compositeExplanation = mainText.includes('15/21') && mainText.includes('14/21');
      if (!result.compositeExplanation) failed = true;
    }

    if (route === '/en/claim/' || route === '/claim/') {
      const english = route === '/en/claim/';
      result.claimRows = await page.locator('.claim-table tbody tr').count();
      result.claimExample = mainText.includes('A-87c472cb')
        && mainText.includes(english ? '20 failures' : '20 个 failure');
      result.claimLinks = {
        method: await page.locator(`a[href="${basePrefix}/method/"]`).count() > 0,
        rank: await page.locator(`a[href="${basePrefix}${english ? '/en/rank/' : '/rank/'}"]`).count() > 0,
      };
      result.claimCopy = english
        ? ['Completion claims', 'Weak verification (82)', 'Missing discipline (53)', 'W38 by public result repo'].every((text) => mainText.includes(text))
        : ['完成声明', '验证弱（82）', '纪律缺失（53）', 'W38 分仓数字'].every((text) => mainText.includes(text));
      if (result.claimRows !== 11 || !result.claimExample || !Object.values(result.claimLinks).every(Boolean) || !result.claimCopy) failed = true;
    }

    if (route === '/en/') {
      const legacyHtml = await readFile(mirrorSource, 'utf8');
      const legacy = await page.evaluate((html) => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return {
          cards: [...doc.querySelectorAll('.repo')].map((card) => ({
            repo: card.querySelector('b').textContent,
            score: card.querySelector('.score').textContent,
            description: card.querySelector('p').textContent,
            href: card.getAttribute('href'),
          })),
          headings: [...doc.querySelectorAll('h2')].map((heading) => heading.textContent),
          lead: doc.querySelector('.lead').textContent.replace(/\s+/g, ' ').trim(),
          rules: [...doc.querySelectorAll('.rule')].map((rule) => rule.textContent),
          images: [...doc.querySelectorAll('figure img')].map((image) => ({
            file: image.getAttribute('src').split('/').at(-1),
            width: image.getAttribute('width'),
            height: image.getAttribute('height'),
            alt: image.getAttribute('alt'),
          })),
        };
      }, legacyHtml);
      result.englishCards = [];
      result.englishLeadPreserved = (await page.locator('.lead').innerText()).replace(/\s+/g, ' ').trim() === legacy.lead;
      for (const card of legacy.cards) {
        const locator = page.locator(`.repo-card[href="${card.href}"]`);
        const text = await locator.count() === 1 ? await locator.innerText() : '';
        const passed = [card.repo, card.score, card.description].every((value) => text.includes(value));
        result.englishCards.push({ ...card, passed });
      }
      result.resultRepoCount = await page.locator('.repo-card[href^="https://github.com/getaskclaw/amber-"]').count();
      result.englishCopy = [...legacy.headings, ...legacy.rules,
        'real history,', 'sealed in amber, replayed', '24 cases / 27 papers', '14 result repos',
        `Snapshot 2026-${currentWeek}`, 'swe-2-max was scored in W37',
        'three lanes now sit at 18/24', '2026-10-02 correction', 'Think longer ≠ score better', 'output-token bills span 17×',
        'hard ones slow the token stream down', 'Correction 2026-09-18',
      ].map((text) => ({ text, passed: mainText.includes(text) }));
      result.englishImages = [];
      for (const image of legacy.images) {
        // The legacy English charts were migrated from PNG to WebP and capped at 1400px wide,
        // so match the migrated file and assert the declared size matches the decoded size
        // (no layout shift) instead of the retired PNG name and pixel dimensions.
        const migratedFile = image.file.replace(/\.png$/, '.webp');
        const locator = page.locator(`main img[src$="/${migratedFile}"]`);
        let passed = false;
        if (await locator.count() === 1) {
          await locator.scrollIntoViewIfNeeded();
          await locator.evaluate((img) => img.decode());
          passed = await locator.evaluate((img, expected) => {
            // Same chart as the legacy PNG, resized to at most 1400px wide with both
            // dimensions scaled together; allow 1px rounding on the height.
            const expectedWidth = Math.min(Number(expected.width), 1400);
            const expectedHeight = Number(expected.height) * expectedWidth / Number(expected.width);
            return img.naturalWidth === expectedWidth
              && Math.abs(img.naturalHeight - expectedHeight) <= 1
              && img.getAttribute('width') === String(img.naturalWidth)
              && img.getAttribute('height') === String(img.naturalHeight)
              && img.loading === 'lazy' && img.alt === expected.alt;
          }, image);
        }
        result.englishImages.push({ ...image, migratedFile, passed });
      }
      result.englishLinks = [];
      for (const href of [
        'https://github.com/getaskclaw/amber/blob/main/AMBER-Core-Specification.md',
        'https://github.com/getaskclaw/amber/blob/main/hash-index/v2026-09.md',
        'https://github.com/getaskclaw/amber/blob/main/PLAN.md',
        'https://github.com/getaskclaw/amber/blob/main/docs/corrections-2026-09-18.en.md',
        `${basePrefix}/en/rank/`,
      ]) result.englishLinks.push({ href, passed: await page.locator(`a[href="${href}"]`).count() > 0 });
      result.englishMirrorPassed = result.resultRepoCount === 14
        && result.englishLeadPreserved
        && result.englishCards.every((check) => check.passed)
        && result.englishCopy.every((check) => check.passed)
        && result.englishImages.every((check) => check.passed)
        && result.englishLinks.every((check) => check.passed)
        && !mainText.includes('placeholder');
      if (!result.englishMirrorPassed) failed = true;
      result.englishRankEntries = {
        card: await page.locator('.question-entry-cobalt').getAttribute('href'),
        textLink: await page.getByRole('link', { name: 'Rank by work', exact: true }).getAttribute('href'),
        navigation: await page.getByRole('link', { name: 'Rank by axis', exact: true }).getAttribute('href'),
      };
      if (Object.values(result.englishRankEntries).some((href) => href !== `${basePrefix}/en/rank/`)) failed = true;
    }

    if (route.startsWith('/en/')) {
      result.accidentalChinese = await page.evaluate(() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        const matches = [];
        while (walker.nextNode()) {
          const node = walker.currentNode;
          const parent = node.parentElement;
          if (!parent || parent.closest('script, style, .language-toggle') || !parent.checkVisibility()) continue;
          const text = parent.closest('.header-nav') ? node.textContent.replaceAll('(中文)', '') : node.textContent;
          if (/[\u3400-\u9fff]/u.test(text)) matches.push(text.trim());
        }
        return matches;
      });
      if (result.accidentalChinese.length) failed = true;
      if (route === '/en/rank/') {
        const schema = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent());
        result.englishRankSeo = await page.locator('html').getAttribute('lang') === 'en'
          && schema['@type'] === 'WebPage' && schema.inLanguage === 'en'
          && schema.url === new URL(`${basePrefix}/en/rank/`, astroConfig.site).href
          && await page.locator('meta[property="og:url"]').getAttribute('content') === schema.url
          && await page.locator('meta[property="og:title"]').getAttribute('content') === schema.name
          && await page.locator('meta[property="og:description"]').getAttribute('content') === schema.description
          && !/[\u3400-\u9fff]/u.test(JSON.stringify(schema));
        if (!result.englishRankSeo) failed = true;
      }
    }

    if (route === '/' || route === '/en/') {
      await page.setViewportSize({ width: 375, height: 844 });
      // Both home pages are the picker now (one card per lane); the legacy hand-typed board is gone.
      result.mobileLanes = isPickRoute ? null : await page.locator('.lane-name').evaluateAll((elements) => elements.map((element) => ({
        text: element.textContent, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth,
        whiteSpace: getComputedStyle(element).whiteSpace, textOverflow: getComputedStyle(element).textOverflow,
      })));
      result.fourCardsIntact = await page.locator('.question-entry').count() === 4;
      result.homeMobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      if (isPickRoute) result.mobileLanes = [];
      result.homeCardsFit = await page.locator('#grid .card').evaluateAll((cards) => cards.every((card) => card.scrollWidth <= card.clientWidth + 1));
      if ((isPickRoute && !result.homeCardsFit) || result.mobileLanes.some((lane) => lane.scrollWidth > lane.clientWidth
        || lane.whiteSpace !== 'normal' || lane.textOverflow === 'ellipsis')
        || !result.fourCardsIntact || result.homeMobileOverflow) failed = true;
      await page.setViewportSize({ width: 1440, height: 900 });
    }

    if (isPickRoute) {
      // Data shipped on the page must be the generated files, byte-for-byte as parsed JSON.
      const axesFile = JSON.parse(await readFile(resolve(projectRoot, 'src/data/axes.json'), 'utf8'));
      const siteFile = JSON.parse(await readFile(resolve(projectRoot, 'src/data/site-data.json'), 'utf8'));
      result.pickDataPreserved = isDeepStrictEqual(JSON.parse(await page.locator('#pick-app').getAttribute('data-axes')), axesFile)
        && isDeepStrictEqual(JSON.parse(await page.locator('#pick-app').getAttribute('data-site')), siteFile);
      result.pickCards = await page.locator('#grid .card').count();
      // Held-axis rule, computed here independently of the page: with build + ops + ui-build selected,
      // exactly the lanes with a wholly held selected axis sit in the unranked group, and every tier
      // holds lanes with identical (weakest, sum) scores.
      const sel = ['build', 'ops', 'ui-build'];
      const heldOut = (lane) => sel.some((axis) => lane.axis[axis].n > 0 && lane.axis[axis].n - (lane.axis[axis].na ?? 0) === 0);
      const expectedHeld = axesFile.filter((lane) => sel.every((axis) => lane.axis[axis].n > 0) && heldOut(lane)).map((lane) => lane.id).sort();
      await page.locator('[data-preset="build,ops,ui-build"]').click();
      await page.waitForTimeout(900);
      const groups = await page.locator('#grid').evaluate((grid) => {
        const out = []; let cur = null;
        for (const el of grid.children) {
          if (el.classList.contains('tier')) { cur = { tier: el.dataset.tier, ids: [] }; out.push(cur); } else if (cur) cur.ids.push(el.dataset.id);
        }
        return out;
      });
      const byId = Object.fromEntries(axesFile.map((lane) => [lane.id, lane]));
      const keyOf = (id) => { const v = sel.map((axis) => byId[id].axis[axis].p); return `${Math.min(...v)}/${v.reduce((a, b) => a + b, 0)}`; };
      result.pickHeldGroup = (groups.find((g) => g.tier === 'held')?.ids ?? []).sort();
      result.pickTiersUniform = groups.filter((g) => g.tier !== 'held').every((g) => new Set(g.ids.map(keyOf)).size === 1);
      result.pickTiersOrdered = groups.filter((g) => g.tier !== 'held').map((g) => keyOf(g.ids[0]))
        .every((k, i, all) => i === 0 || k.split('/').map(Number).join() !== all[i - 1].split('/').map(Number).join());
      await page.locator('#grid .card').first().click();
      await page.waitForFunction(() => document.getElementById('sheet').open, null, { timeout: 3000 }).catch(() => {});
      result.pickDetailOpens = await page.locator('#sheet').evaluate((d) => d.open);
      await page.waitForTimeout(500);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      result.pickDetailCloses = !(await page.locator('#sheet').evaluate((d) => d.open));
      await page.locator('#grid .card .cmp-toggle').nth(0).click();
      await page.locator('#grid .card .cmp-toggle').nth(1).click();
      await page.locator('#open-cmp').click();
      await page.waitForFunction(() => document.getElementById('sheet').open, null, { timeout: 3000 }).catch(() => {});
      result.pickCompareColumns = await page.locator('#sheet .cmp-table thead th').count();
      await page.waitForTimeout(500);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await page.setViewportSize({ width: 320, height: 640 });
      result.pickNarrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      await page.setViewportSize({ width: 1440, height: 900 });
      // Back to the top so the refresh check below compares the page, not the floating context bar
      // that appears once the question panel has scrolled away (browsers restore scroll on reload).
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(300);
      if (!result.pickDataPreserved || result.pickCards !== axesFile.length || !isDeepStrictEqual(result.pickHeldGroup, expectedHeld)
        || !result.pickTiersUniform || !result.pickTiersOrdered || !result.pickDetailOpens || !result.pickDetailCloses || result.pickCompareColumns !== 3
        || result.pickNarrowOverflow) failed = true;
    }

    result.scriptTags = await page.locator('script:not([type="application/ld+json"]):not(#lang-memory)').count();
    result.structuredDataTags = await page.locator('script[type="application/ld+json"]').count();
    result.fontRequests = requests.filter((request) => request.type === 'font');
    result.scriptRequests = requests.filter((request) => request.type === 'script');
    result.forbiddenTerms = (await page.content()).match(/点线面|图结构|节点|出边|点→跳转/g) ?? [];
    result.canonical = await page.locator('link[rel="canonical"]').getAttribute('href');
    result.expectedCanonical = new URL(`${basePrefix}${route}`, astroConfig.site).href;
    if (result.scriptTags !== (isRankRoute || isPickRoute ? 1 : 0) || result.fontRequests.length
      || result.scriptRequests.length || result.forbiddenTerms.length || result.canonical !== result.expectedCanonical) failed = true;
    // Owner 2026-10-07 B3: English-first structural growth authorizes 230000 -> 250000 bytes.
    // Owner 2026-10-08 B3: 30-lane structural growth authorizes 250000 -> 300000 bytes（同场批准开压缩，①②同批）
    // Same uncompressed navigation + resource transferSize contract; not the old 260KB relaxation.
    // Owner 2026-10-13 (via Vesper): homepage budget raised 300_000 -> 1_000_000 bytes (uncompressed transfer).
    if (isPickRoute && initialTransfer.totalBytes >= 1_000_000) failed = true;

    // Direct load, refresh, ordinary navigation and back must remain real MPA paths.
    // The picker keeps its search, selected axes and tie-break in the address (?q=&axes=&sort=), so on the home pages the
    // checks above have left state in the address: start the reload check from the plain address again.
    if (isPickRoute) await page.goto(`${baseUrl}${route}`, { waitUntil: 'networkidle' });
    const refreshed = await page.reload({ waitUntil: 'networkidle' });
    result.refreshStatus = refreshed?.status();
    result.refreshContentPreserved = (await page.locator('main').innerText()) === mainText;
    if (route !== '/method/' && !route.startsWith('/en/')) {
      await page.locator(`.header-nav a[href^="${basePrefix}/method/"]`).first().click();
      await page.waitForURL((url) => url.pathname === `${basePrefix}/method/`, { waitUntil: 'load' });
      await page.goBack({ waitUntil: 'networkidle' });
      result.backUrl = page.url();
    }
    if (result.refreshStatus !== 200 || !result.refreshContentPreserved
      || (result.backUrl && result.backUrl !== `${baseUrl}${route}`)) failed = true;

    if (isPickRoute) {
      // The address is the state: a link with ?q= opens the filtered, sorted view; typing writes it back; an unknown axis is ignored.
      const linked = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await linked.goto(`${baseUrl}${route}?q=GPT&axes=build,nope&sort=tok`, { waitUntil: 'networkidle' });
      const names = await linked.locator('#grid .card .who').allInnerTexts();
      result.addressRestores = (await linked.locator('#q').inputValue()) === 'GPT'
        && (await linked.locator('.seg button[aria-pressed="true"]').first().getAttribute('data-tb')) === 'tok'
        && (await linked.locator('.pk-chip[aria-pressed="true"]').evaluateAll((chips) => chips.map((chip) => chip.dataset.face).join())) === 'build'
        && names.length > 0 && names.every((text) => text.toLowerCase().includes('gpt'));
      await linked.locator('#q').fill('claude');
      const typed = new URL(await linked.evaluate(() => location.href));   // page.url() lags behind history.replaceState
      result.addressWritesBack = typed.searchParams.get('q') === 'claude' && typed.searchParams.get('axes') === 'build' && typed.searchParams.get('sort') === 'tok';
      await linked.locator('#q').fill('');
      result.addressClears = !new URL(await linked.evaluate(() => location.href)).searchParams.has('q');
      await linked.close();
      if (!result.addressRestores || !result.addressWritesBack || !result.addressClears) failed = true;
    }

    if (process.env.ACCEPTANCE_SCREENSHOT_DIR) {
      const directory = resolve(process.env.ACCEPTANCE_SCREENSHOT_DIR);
      await mkdir(directory, { recursive: true });
      const label = route === '/' ? 'home' : route.replaceAll('/', '');
      if (isRankRoute) await page.locator('[data-preset="build,ops,ui-build"]').click();
      for (const image of await page.locator('main img').all()) {
        await image.scrollIntoViewIfNeeded();
        await image.evaluate((img) => img.decode());
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: resolve(directory, `${label}-desktop.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      result.mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      await page.screenshot({ path: resolve(directory, `${label}-mobile.png`), fullPage: true });
      if (result.mobileOverflow) failed = true;
    }
    if (consoleErrors.length || pageErrors.length || requestFailed.length || httpErrors.length) failed = true;

    results.push(result);
    await page.close();
  }
} finally {
  await browser.close();
  if (server) await new Promise((resolveServer) => server.close(resolveServer));
}

for (const result of results) console.log(JSON.stringify(result));
if (failed) process.exitCode = 1;

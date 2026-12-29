'use strict';

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const BASE_URL = (process.env.CLEAN_PLAYER_URL || 'https://clean-player.enzonic.dev').replace(/\/+$/, '');
const TOKEN = process.env.CLEAN_PLAYER_BOT_TOKEN;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const STREAMS_FILE = path.join(__dirname, '..', 'data', 'streams.json');

function saveLocalStream(matchUrl, streamUrl) {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(STREAMS_FILE, 'utf8')); } catch {}
  saved[matchUrl] = { streamUrl, at: Date.now() };
  fs.mkdirSync(path.dirname(STREAMS_FILE), { recursive: true });
  fs.writeFileSync(STREAMS_FILE, JSON.stringify(saved, null, 2) + '\n');
}

function isPlayerUrl(value) {
  try {
    const u = new URL(value);
    const host = u.hostname.toLowerCase();
    // Keep this allowlist in sync with server.js validatePlayerUrl().
    const allowed = [
      'tvsiir.co', 'tvsiiir.co', 'siiiir.kora-live.app',
      'siiir.online', 'sirtv.info', 'sirtv.top'
    ].some(root => host === root || host.endsWith('.' + root));
    return u.protocol === 'https:' && allowed &&
      /^\/(?:playerv?\w*|player\w*)\.php$/i.test(u.pathname) &&
      /^\d+$/.test(u.searchParams.get('match') || '') &&
      Boolean(u.searchParams.get('key'));
  } catch {
    return false;
  }
}

function isHardUrl(value, base) {
  try {
    const u = new URL(value, base);
    const host = u.hostname.toLowerCase();
    const allowed = ['tvsiir.co', 'tvsiiir.co', 'sirtv.info', 'siiir.online', 'sirtv.top', 'siiiir.kora-live.app']
      .some(root => host === root || host.endsWith('.' + root));
    return u.protocol === 'https:' && allowed && /^\/hard\/[a-z0-9_-]+\.html$/i.test(u.pathname);
  } catch {
    return false;
  }
}

async function api(path, options = {}) {
  const response = await fetch(BASE_URL + path, {
    ...options,
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(45000)
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); }
  catch { throw new Error('API returned non-JSON (' + response.status + '): ' + raw.slice(0, 250)); }
  if (!response.ok) throw new Error('API ' + response.status + ': ' + (data.error || data.message || 'unknown error'));
  return data;
}

async function inspectCurrentPage(page) {
  return page.evaluate(() => {
    const playerCandidates = [];
    if (typeof window.__playerSrc === 'string') playerCandidates.push(window.__playerSrc);
    for (const frame of document.querySelectorAll('iframe')) {
      const value = frame.src || frame.getAttribute('src') || frame.getAttribute('data-src');
      if (value) playerCandidates.push(value);
    }

    const hardCandidates = [];
    for (const el of document.querySelectorAll('a[href],iframe[src],iframe[data-src]')) {
      for (const attr of ['href', 'src', 'data-src']) {
        const value = el.getAttribute(attr);
        if (value) hardCandidates.push(value);
      }
    }
    const allText = [
      document.documentElement?.innerHTML || '',
      ...[...document.scripts].map(s => s.textContent || '')
    ].join('\n');
    const hardPattern = /(?:https?:)?\/\/[^"'\\\s<>]+\/hard\/[a-z0-9_-]+\.html(?:\?[^"'\\\s<>]*)?|\/hard\/[a-z0-9_-]+\.html(?:\?[^"'\\\s<>]*)?/gi;
    for (const m of allText.matchAll(hardPattern)) hardCandidates.push(m[0].replace(/\\\//g, '/').replace(/&amp;/g, '&'));

    return {
      playerCandidates,
      hardCandidates: [...new Set(hardCandidates)],
      pageUrl: location.href
    };
  });
}

async function findPlayerUrl(browser, matchUrl) {
  const page = await browser.newPage();
  page.setUserAgent(UA);
  page.setDefaultNavigationTimeout(30000);

  let capturedPlayer = null;
  const capturedHard = new Set();

  page.on('request', request => {
    const value = request.url();
    if (isPlayerUrl(value)) capturedPlayer = value;
    if (isHardUrl(value, page.url())) capturedHard.add(value);
  });
  page.on('response', response => {
    const value = response.url();
    if (isPlayerUrl(value)) capturedPlayer = value;
    if (isHardUrl(value, page.url())) capturedHard.add(value);
  });

  try {
    await page.goto(matchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await new Promise(resolve => setTimeout(resolve, 2500));

    for (let pass = 0; pass < 3; pass++) {
      const info = await inspectCurrentPage(page).catch(() => null);
      const playerValues = [
        ...(info?.playerCandidates || []),
        ...page.frames().map(frame => frame.url()),
        capturedPlayer
      ].filter(Boolean);

      for (const value of playerValues) {
        if (isPlayerUrl(value)) return new URL(value, page.url()).href;
      }

      const hardValues = [
        ...(info?.hardCandidates || []),
        ...capturedHard
      ].filter(value => isHardUrl(value, page.url()));

      if (isHardUrl(page.url(), page.url())) hardValues.unshift(page.url());

      const nextHard = [...new Set(hardValues)][0];
      if (!nextHard || nextHard === page.url()) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        continue;
      }

      await page.goto(new URL(nextHard, page.url()).href, {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      });
      await new Promise(resolve => setTimeout(resolve, 3500));
    }

    const finalInfo = await inspectCurrentPage(page).catch(() => null);
    for (const value of [
      ...(finalInfo?.playerCandidates || []),
      ...page.frames().map(frame => frame.url()),
      capturedPlayer
    ]) {
      if (value && isPlayerUrl(value)) return new URL(value, page.url()).href;
    }

    return null;
  } finally {
    await page.close().catch(() => {});
  }
}

async function main() {
  if (!TOKEN) throw new Error('Missing CLEAN_PLAYER_BOT_TOKEN secret.');
  console.log('Clean Player SirTV stream bot started:', BASE_URL);

  const WATCH_MINUTES = Math.max(5, Number(process.env.STREAM_WATCH_MINUTES) || 40);
  const POLL_MS = 60 * 1000;
  const deadline = Date.now() + WATCH_MINUTES * 60 * 1000;
  let browser = null;
  let cycle = 0;

  try {
    while (Date.now() < deadline) {
      cycle++;
      let matches = [];
      try {
        const result = await api('/api/bot/stream-candidates');
        matches = (result.matches || []).filter(match => {
          const kickoff = Date.parse(match.startsAt || '');
          if (!Number.isFinite(kickoff)) return false;
          const now = Date.now();
          // Inspect from 30 minutes before kickoff through four hours after it.
          return kickoff <= now + 30 * 60 * 1000 && kickoff >= now - 4 * 60 * 60 * 1000;
        });
        console.log('Poll', cycle, '- candidates in 30-minute/live window:', matches.length);
      } catch (error) {
        console.error('Could not load stream candidates; will retry in 60 seconds:', error.message);
      }

      if (matches.length) {
        if (!browser) {
          browser = await puppeteer.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
          });
        }

        for (const match of matches) {
          const label = match.home + ' vs ' + match.away;
          console.log('\nInspecting:', label, '|', match.matchUrl);

          try {
            const playerUrl = await findPlayerUrl(browser, match.matchUrl);
            if (!playerUrl) {
              console.log('No player iframe available yet; will retry in the next 60-second poll.');
              continue;
            }

            const playerMatch = new URL(playerUrl).searchParams.get('match');
            const fixtureMatch = new URL(match.matchUrl).searchParams.get('match')
              || new URL(match.matchUrl).searchParams.get('m')
              || new URL(match.matchUrl).searchParams.get('fixture');

            if (fixtureMatch && /^\d+$/.test(fixtureMatch) && fixtureMatch !== playerMatch) {
              console.log('Rejected player URL: match ID mismatch.');
              continue;
            }

            const saved = await api('/api/bot/save-stream', {
              method: 'POST',
              body: JSON.stringify({ matchUrl: match.matchUrl, streamUrl: playerUrl })
            });

            saveLocalStream(match.matchUrl, playerUrl);
            console.log('Saved:', label, '| status:', saved.status, '|', playerUrl);
          } catch (error) {
            console.error('Failed:', label, '-', error.message);
          }
        }
      }

      const remaining = deadline - Date.now();
      if (remaining > 0) {
        console.log('Next stream check in 60 seconds.');
        await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, remaining)));
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
  }

  console.log('Minute-by-minute stream discovery finished after', WATCH_MINUTES, 'minutes.');
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});

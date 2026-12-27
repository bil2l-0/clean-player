import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const here = path.dirname(fileURLToPath(import.meta.url));
const streamsPath = path.join(here, '..', 'data', 'streams.json');
const baseUrl = (process.env.CLEAN_PLAYER_URL || 'https://clean-player.enzonic.dev').replace(/\/+$/, '');
const matchEntry = Object.entries(JSON.parse(fs.readFileSync(streamsPath, 'utf8')))
  .find(([matchUrl, item]) => {
    try {
      const host = new URL(item?.streamUrl || '').hostname.toLowerCase();
      return host === 'cdn.live.easybroadcast.io' ||
        (host === 'snrt.player.easybroadcast.io' && /^\\/events\\/73_arryadia_/i.test(new URL(item.streamUrl).pathname));
    } catch { return false; }
  });
const fixtureId = matchEntry
  ? (new URL(matchEntry[0]).searchParams.get('m') || new URL(matchEntry[0]).searchParams.get('match') || 'unknown')
  : null;

function safeUrl(value) {
  try {
    const u = new URL(value);
    return u.origin + u.pathname; // Never log signed query parameters.
  } catch {
    return '[invalid URL]';
  }
}

function redactMetadata(text) {
  return text.split(/\r?\n/)
    .filter(line => /^#EXT-X-(STREAM-INF|MEDIA|KEY|MAP|PART|SERVER-CONTROL)/.test(line))
    .slice(0, 12)
    .map(line => line.replace(/URI="[^"]*"/g, 'URI="[redacted]"'))
    .join(' | ');
}

async function getText(label, url, headers = {}) {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      headers,
      signal: AbortSignal.timeout(25000)
    });
    const body = await response.text();
    const isPlaylist = body.trimStart().startsWith('#EXTM3U');
    console.log(label + ': status=' + response.status +
      ' type=' + (response.headers.get('content-type') || 'unknown') +
      ' bytes=' + body.length +
      ' final=' + safeUrl(response.url) +
      ' m3u8=' + isPlaylist);
    const metadata = redactMetadata(body);
    if (metadata) console.log(label + ' metadata: ' + metadata);
    if (!response.ok) console.log(label + ' body: ' + body.slice(0, 180).replace(/\s+/g, ' '));
    return { response, body, isPlaylist };
  } catch (error) {
    console.log(label + ': request failed: ' + error.message);
    return null;
  }
}

function firstPlaylistUri(body) {
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const streamIndex = lines.findIndex(line => line.startsWith('#EXT-X-STREAM-INF'));
  if (streamIndex >= 0) {
    return lines.slice(streamIndex + 1).find(line => !line.startsWith('#')) || null;
  }
  const map = body.match(/#EXT-X-MAP:[^\r\n]*URI="([^"]+)"/);
  if (map) return map[1];
  return lines.find(line => !line.startsWith('#')) || null;
}

if (!matchEntry) {
  console.log('No saved Arryadia source exists yet; skipping playback diagnostics until a Botola/Arryadia fixture is discovered.');
  process.exit(0);
}

const [matchUrl, item] = matchEntry;
const sourceUrl = item.streamUrl;

async function inspectBrowserRequestContext() {
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    const seen = new Set();
    const monitoredHosts = new Set([
      'cdn.live.easybroadcast.io',
      'token.easybroadcast.io',
      'libs.easybroadcast.io'
    ]);
    page.on('request', request => {
      try {
        const u = new URL(request.url());
        if (!monitoredHosts.has(u.hostname)) return;
        const h = request.headers();
        const key = u.hostname + u.pathname + '|' + (h.referer || '') + '|' + (h.origin || '');
        if (seen.has(key)) return;
        seen.add(key);
        console.log('BROWSER_REQUEST host=' + u.hostname + ' path=' + u.pathname +
          ' referer=' + (h.referer ? safeUrl(h.referer) : 'none') +
          ' origin=' + (h.origin || 'none'));
      } catch {}
    });
    page.on('response', response => {
      try {
        const u = new URL(response.url());
        if (!monitoredHosts.has(u.hostname)) return;
        console.log('BROWSER_RESPONSE status=' + response.status() +
          ' type=' + (response.headers()['content-type'] || 'unknown') +
          ' host=' + u.hostname + ' path=' + u.pathname);
      } catch {}
    });
    try {
      await page.goto(matchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      console.log('SIRTV_PAGE opened=' + safeUrl(page.url()));
      await new Promise(resolve => setTimeout(resolve, 10000));
    } catch (error) {
      console.log('SIRTV_PAGE navigation=' + error.message);
    }
    try {
      const eventResponse = await page.goto('https://snrt.player.easybroadcast.io/events/73_arryadia_k2tgcj0', {
        waitUntil: 'domcontentloaded', timeout: 30000
      });
      const eventHeaders = eventResponse?.headers() || {};
      console.log('OFFICIAL_ARRYADIA_EVENT opened=' + safeUrl(page.url()) +
        ' status=' + (eventResponse?.status() || 'unknown') +
        ' xFrameOptions=' + (eventHeaders['x-frame-options'] || 'none') +
        ' frameAncestors=' + ((eventHeaders['content-security-policy'] || '').match(/frame-ancestors[^;]*/i)?.[0] || 'none'));
      await new Promise(resolve => setTimeout(resolve, 10000));
    } catch (error) {
      console.log('OFFICIAL_ARRYADIA_EVENT navigation=' + error.message);
    }
    try {
      await page.goto('https://snrtnews.com/ar/live/bth-mbashr-athad-aml-tznyt-dd-alrja-alryady-164776', {
        waitUntil: 'domcontentloaded', timeout: 30000
      });
      console.log('SNRTNEWS_MATCH_PAGE opened=' + safeUrl(page.url()));
      const pageInfo = await page.evaluate(() => ({
        title: document.title,
        frames: [...document.querySelectorAll('iframe')].map(x => x.src || x.getAttribute('data-src')).filter(Boolean),
        videos: [...document.querySelectorAll('video')].map(x => ({
          src: x.currentSrc || x.src || '',
          sources: [...x.querySelectorAll('source')].map(s => s.src || s.getAttribute('src'))
        }))
      }));
      console.log('SNRTNEWS_PAGE_INFO ' + JSON.stringify({
        title: pageInfo.title,
        frames: pageInfo.frames.map(safe => { try { const u = new URL(safe); return u.origin + u.pathname; } catch { return '[invalid]'; }}),
        videoCount: pageInfo.videos.length,
        videoSources: pageInfo.videos.map(v => [v.src, ...v.sources].filter(Boolean).map(safe => { try { const u = new URL(safe); return u.origin + u.pathname; } catch { return '[invalid]'; }}))
      }));
      await new Promise(resolve => setTimeout(resolve, 10000));
    } catch (error) {
      console.log('SNRTNEWS_MATCH_PAGE navigation=' + error.message);
    }
  } catch (error) {
    console.log('BROWSER_INSPECTION failed: ' + error.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}
const sourceHost = new URL(sourceUrl).hostname.toLowerCase();
console.log('Fixture=' + fixtureId + ' savedAt=' + new Date(item.at).toISOString() +
  ' source=' + safeUrl(sourceUrl));

try {
  const homeResponse = await fetch(baseUrl + '/', {
    headers: { 'Accept': 'text/html' },
    signal: AbortSignal.timeout(20000)
  });
  const homeHtml = await homeResponse.text();
  console.log('CLEAN_PLAYER_HOME status=' + homeResponse.status +
    ' hasOfficialArryadiaIframe=' + homeHtml.includes('id="officialFrame"') +
    ' hasOfficialEventResolver=' + homeHtml.includes('function officialEventUrl'));
} catch (error) {
  console.log('CLEAN_PLAYER_HOME request failed: ' + error.message);
}

try {
  const apiResponse = await fetch(baseUrl + '/api/stream?url=' + encodeURIComponent(matchUrl), {
    headers: { 'Accept': 'application/json' },
    signal: AbortSignal.timeout(20000)
  });
  const apiData = await apiResponse.json();
  const apiUrl = apiData.streamUrl || '';
  console.log('CLEAN_PLAYER_MATCH_API status=' + apiResponse.status +
    ' ok=' + Boolean(apiData.ok) +
    ' usesOfficialArryadiaPage=' + apiUrl.startsWith('https://snrt.player.easybroadcast.io/events/73_arryadia_') +
    ' returned=' + safeUrl(apiUrl));
} catch (error) {
  console.log('CLEAN_PLAYER_MATCH_API request failed: ' + error.message);
}

if (sourceHost === 'snrt.player.easybroadcast.io') {
  const official = await getText('OFFICIAL_SNRT_EVENT_PAGE', sourceUrl, {
    'User-Agent': 'Mozilla/5.0',
    'Accept': 'text/html,application/xhtml+xml'
  });
  await inspectBrowserRequestContext();
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><body><iframe id="player" style="width:100%;height:100vh;border:0" src="' + sourceUrl + '"></iframe></body></html>');
    await new Promise(resolve => setTimeout(resolve, 8000));
    const embedded = page.frames().some(frame => frame.url().startsWith(sourceUrl));
    console.log('OFFICIAL_PLAYER_IFRAME loaded=' + embedded);
  } catch (error) {
    console.log('OFFICIAL_PLAYER_IFRAME failed: ' + error.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  if (official?.response.ok) {
    console.log('DIAGNOSIS: Clean Player can use the stable official Arryadia event page; actual CDN delivery still depends on the viewer network.');
  } else {
    console.log('DIAGNOSIS: the official Arryadia event page did not return successfully in this runner.');
  }
} else {
  const expires = Number(new URL(sourceUrl).searchParams.get('expires'));
  console.log('HLS expiresAt=' + (expires ? new Date(expires * 1000).toISOString() : 'unknown') +
    ' secondsLeft=' + (expires ? Math.floor(expires - Date.now() / 1000) : 'unknown'));
  const upstream = await getText('SIRTV_ACTUAL_REFERER', sourceUrl, {
    'User-Agent': 'Mozilla/5.0',
    'Referer': 'https://snrt.player.easybroadcast.io/',
    'Accept': '*/*'
  });
  const proxyUrl = baseUrl + '/api/live.m3u8?u=' + encodeURIComponent(sourceUrl);
  const proxied = await getText('CLEAN_PLAYER_PROXY', proxyUrl, {
    'User-Agent': 'Mozilla/5.0',
    'Accept': 'application/vnd.apple.mpegurl,*/*'
  });
  if (upstream?.isPlaylist && proxied?.isPlaylist) {
    console.log('DIAGNOSIS: both the SirTV source manifest and Clean Player proxy returned HLS playlists.');
  } else {
    console.log('DIAGNOSIS: inspect the source and proxy statuses above.');
  }
}

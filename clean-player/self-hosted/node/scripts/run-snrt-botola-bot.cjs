'use strict';

const fs = require('node:fs');
const path = require('node:path');

const BASE_URL = (process.env.CLEAN_PLAYER_URL || 'https://clean-player.enzonic.dev').replace(/\\/+$/, '');
const TOKEN = process.env.CLEAN_PLAYER_BOT_TOKEN;
const SOURCE_PAGE_URL = 'https://snrtlive.ma/fr/arryadia';
const STREAMS_FILE = path.join(__dirname, '..', 'data', 'streams.json');

const BOTOLA_CLUB_GROUPS = [
  ['asfar','as far','far rabat','far','association sportive des forces armees royales','الجيش الملكي'],
  ['codm','cod meknes','club omnisports de meknes','النادي المكناسي','النادي الرياضي المكناسي'],
  ['dhj','difaa el jadida','difaa hassani el jadidi','difaâ hassani el jadidi','defaa el jadida','الدفاع الحسني الجديدي','الدفاع الجديدي'],
  ['fus','fus rabat','fath union sport','fath union sportive','الفتح الرياضي','الفتح الرباطي'],
  ['husa','hassania agadir','hassania union sport agadir','حسنية اكادير','حسنية أكادير'],
  ['irt','ir tanger','ittihad tanger','ittihad riadi de tanger','اتحاد طنجة','الاتحاد الرياضي لطنجة'],
  ['kacm','kawkab marrakech','kawkab athletic club de marrakech','الكوكب المراكشي'],
  ['mas','maghreb fes','maghreb de fes','maghreb association sportive','المغرب الفاسي','المغرب الرياضي الفاسي'],
  ['mat','moghre b tetouan','moghreb athletic tetouan','moghreb tetouan','المغرب التطواني','المغرب أتلتيك تطوان'],
  ['rca','raja','raja casablanca','raja club athletic','الرجاء','الرجاء الرياضي'],
  ['rcaz','renaissance zemamra','renaissance club athletic zemamra','نهضة الزمامرة','نهضة أتلتيك الزمامرة'],
  ['rsb','rs berkane','renaissance berkane','renaissance sportive de berkane','نهضة بركان','النهضة الرياضية البركانية'],
  ['usat','us amal tiznit','union sportif amal tiznit','امل تزنيت','أمل تزنيت'],
  ['uts','union touarga','union touarga sport','اتحاد تواركة','الاتحاد التوركي'],
  ['wac','wydad','wydad casablanca','wydad athletic club','الوداد','الوداد الرياضي'],
  ['wst','wydad temara','wydad sportif temara','وداد تمارة']
];

function normalize(value) {
  return String(value || '').toLowerCase().normalize('NFD')
    .replace(/[\\u0300-\\u036f]/g, '')
    .replace(/[\\u064B-\\u065F\\u0670\\u0640]/g, '')
    .replace(/[^\\p{L}\\p{N}]/gu, '');
}
function isBotolaMatch(match) {
  const names = [normalize(match.home), normalize(match.away)].filter(Boolean);
  return BOTOLA_CLUB_GROUPS.some(group => {
    const known = group.map(normalize);
    return names.some(name => known.some(alias => alias && (name === alias || name.includes(alias) || alias.includes(name))));
  });
}
function decodeHtml(value) {
  return String(value || '').replace(/&amp;/gi, '&').replace(/&#x2F;/gi, '/').replace(/&#47;/g, '/');
}
function officialEventUrl(value, base = SOURCE_PAGE_URL) {
  try {
    const u = new URL(decodeHtml(value), base);
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'snrt.player.easybroadcast.io') return null;
    return /^\\/events\\/73_arryadia_[a-z0-9_-]+\\/?$/i.test(u.pathname)
      ? u.origin + u.pathname.replace(/\\/$/, '') : null;
  } catch { return null; }
}

async function fetchWithTimeout(url, options = {}, timeout = 45000) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
}
async function findOfficialPlayerUrl() {
  const response = await fetchWithTimeout(SOURCE_PAGE_URL, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; CleanPlayerArryadiaBot/1.0)',
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'ar,en;q=0.9'
    }
  });
  if (!response.ok) throw new Error('SNRT Live Arryadia returned HTTP ' + response.status);
  const html = await response.text();
  const candidates = [];
  const tagPattern = /<(?:iframe|embed|a)\\b[^>]*>/gi;
  for (const tagMatch of html.matchAll(tagPattern)) {
    const tag = tagMatch[0];
    for (const attr of ['src', 'data-src', 'data-lazy-src', 'href']) {
      const re = new RegExp('\\\\b' + attr + '\\\\s*=\\\\s*(?:"([^"]*)"|\\'([^\\']*)\\'|([^\\\\s>]+))', 'i');
      const m = re.exec(tag);
      const value = m && (m[1] || m[2] || m[3]);
      const event = value && officialEventUrl(value);
      if (event) candidates.push(event);
    }
  }
  // Also inspect escaped iframe URLs embedded in page scripts/JSON.
  for (const m of html.matchAll(/https?:\\?\\?\\/\\?\\/snrt\\.player\\.easybroadcast\\.io\\?\\/events\\?\\/73_arryadia_[a-z0-9_-]+/gi)) {
    const event = officialEventUrl(m[0].replace(/\\\\\\//g, '/'));
    if (event) candidates.push(event);
  }
  const unique = [...new Set(candidates)];
  if (!unique.length) throw new Error('Official SNRT EasyBroadcast Arryadia event iframe was not found; no YouTube or SirTV fallback will be used for Botola.');
  return unique[0];
}
async function getMatches(day) {
  const response = await fetchWithTimeout(BASE_URL + '/api/matches?day=' + encodeURIComponent(day), {
    headers: { Accept: 'application/json' }
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('Clean Player matches API returned invalid JSON (HTTP ' + response.status + ')'); }
  if (!response.ok || !Array.isArray(data.matches)) {
    throw new Error('Clean Player matches API failed (HTTP ' + response.status + '): ' + (data.error || data.message || 'invalid response'));
  }
  return data.matches;
}
async function saveOfficialStream(match, streamUrl) {
  if (!match.matchUrl) throw new Error('fixture has no SirTV matchUrl');
  const response = await fetchWithTimeout(BASE_URL + '/api/bot/save-stream', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ matchUrl: match.matchUrl, streamUrl })
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('save-stream returned non-JSON (HTTP ' + response.status + ')'); }
  if (!response.ok || !data.ok) throw new Error('save-stream HTTP ' + response.status + ': ' + (data.error || data.message || 'unknown error'));
  return data;
}
function persistLocal(matchUrl, streamUrl) {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(STREAMS_FILE, 'utf8')); } catch {}
  saved[matchUrl] = { streamUrl, at: Date.now() };
  fs.mkdirSync(path.dirname(STREAMS_FILE), { recursive: true });
  fs.writeFileSync(STREAMS_FILE, JSON.stringify(saved, null, 2) + '\\n');
}

async function main() {
  if (!TOKEN) throw new Error('Missing CLEAN_PLAYER_BOT_TOKEN secret.');
  console.log('Clean Player official SNRT Arryadia bot started.');
  const streamUrl = await findOfficialPlayerUrl();
  console.log('Official SNRT Arryadia player:', streamUrl);

  const schedules = await Promise.all([
    getMatches('today'),
    getMatches('tomorrow')
  ]);
  const unique = new Map();
  for (const match of schedules.flat()) {
    if (!match || !match.matchUrl || match.status === 'finished' || !isBotolaMatch(match)) continue;
    unique.set(match.matchUrl, match);
  }
  const matches = [...unique.values()];
  console.log('Botola fixtures found in Clean Player schedule:', matches.length);

  let saved = 0, failed = 0;
  for (const match of matches) {
    const label = String(match.home || '?') + ' vs ' + String(match.away || '?');
    try {
      const result = await saveOfficialStream(match, streamUrl);
      persistLocal(match.matchUrl, streamUrl);
      saved++;
      console.log('Saved official Arryadia player:', label, '|', result.status || 'ok');
    } catch (error) {
      failed++;
      console.error('Could not save Arryadia player for', label, '-', error.message);
    }
  }
  console.log('Arryadia Botola sync complete:', saved, 'saved;', failed, 'failed.');
}
main().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});

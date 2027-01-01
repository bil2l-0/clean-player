'use strict';

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const BASE_URL = (process.env.CLEAN_PLAYER_URL || 'https://clean-player.enzonic.dev').replace(/\/+$/, '');
const STREAMS_FILE = path.join(__dirname, '..', 'data', 'streams.json');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const LISTS = [
  'https://tv-siir.live/today-matches/',
  'https://tv-siir.live/tomorrow-matches/',
  'https://tvsiiir.co/today-matches/',
  'https://tvsiir.co/today-matches/',
  'https://tvsiiir.co/tomorrow-matches/',
  'https://tvsiir.co/tomorrow-matches/'
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function normalize(value) {
  return String(value || '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}
// Team aliases are shared by the Botola detector and SirTV fixture matcher.
// Keep names in Arabic, French, English and common abbreviations so the bot
// recognizes the same club regardless of the source's language.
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
function aliases(values) {
  const groups = [
    ['usmalger','usmdalger','usmalgiers','اتحادالجزائر','اتحادالعاصمة','اتحادالجزائرالعاصمة','اتحادالعاصمه'],
    ['mcalger','mouloudiaclubdalger','mouloudiaalger','مولوديةالجزائر','مولوديةالعاصمة','مولوديةالجزائرالعاصمة'],
    ...BOTOLA_CLUB_GROUPS
  ];
  const out = new Set((values || []).map(normalize).filter(Boolean));
  for (const group of groups) if (group.some(x => out.has(normalize(x)))) {
    for (const x of group) out.add(normalize(x));
  }
  return [...out];
}
function isBotolaMatch(match) {
  const names = new Set(aliases([match && match.home, match && match.away]));
  return BOTOLA_CLUB_GROUPS.some(group => group.some(name => names.has(normalize(name))));
}
function sameLogo(a, b) {
  try {
    const key = value => {
      const u = new URL(value);
      const file = decodeURIComponent(u.pathname.split('/').pop() || '');
      const clean = file.replace(/\.[^.]+$/, '').replace(/-\d+$/, '').toLowerCase();
      const decoded = clean.split('-').filter(x => /^[0-9a-f]+$/i.test(x) && x.length >= 4 && x.length % 2 === 0)
        .map(x => { try { return decodeURIComponent(x.match(/../g).map(y => '%' + y).join('')); } catch { return ''; } })
        .filter(x => /[\u0600-\u06FF]/.test(x)).join(' ');
      return { clean, decoded: normalize(decoded) };
    };
    const x = key(a), y = key(b);
    return Boolean((x.clean && x.clean === y.clean) || (x.decoded && x.decoded === y.decoded));
  } catch { return false; }
}
function allowedMatchUrl(value, base) {
  try {
    const u = new URL(value, base);
    const host = u.hostname.toLowerCase();
    const allowed = ['tv-siir.live','tvsiir.live','tvsiir.co','tvsiiir.co','siiiir.kora-live.app','sirtv.info','n2.sirtv.info']
      .some(root => host === root || host.endsWith('.' + root));
    const id = u.searchParams.get('m') || u.searchParams.get('match') || u.searchParams.get('fixture');
    const pathOk = /\/(?:match|matches|game|fixture)(?:\/|$)/i.test(u.pathname);
    return u.protocol === 'https:' && allowed && (pathOk || /^\d+$/.test(id || '')) ? u.href : null;
  } catch { return null; }
}
function isPlayer(value, base) {
  try {
    const u = new URL(value, base), h = u.hostname.toLowerCase();
    const allowed = ['siiir.online','sirtv.info','sirtv.top'].some(x => h === x || h.endsWith('.' + x));
    return u.protocol === 'https:' && allowed && /^\/playerv5\.php$/i.test(u.pathname) &&
      /^\d+$/.test(u.searchParams.get('match') || '') && Boolean(u.searchParams.get('key'));
  } catch { return false; }
}
function arryadiaEventIdFromHls(value, base) {
  try {
    const u = new URL(value, base);
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'cdn.live.easybroadcast.io' ||
        !/\.m3u8$/i.test(u.pathname)) return null;

    // EasyBroadcast may put the event ID in the path or in the encoded token_path.
    const candidates = [u.pathname, u.searchParams.get('token_path') || ''];
    for (const candidate of candidates) {
      let decoded = candidate;
      try { decoded = decodeURIComponent(candidate); } catch {}
      const match = decoded.match(/(?:^|\/)(73_arryadia_[a-z0-9_-]+)(?=\/|$)/i);
      if (match) return match[1];
    }
    return null;
  } catch { return null; }
}

function isDirectHls(value, base) {
  return Boolean(arryadiaEventIdFromHls(value, base));
}

function isOfficialArryadiaEvent(value, base) {
  try {
    const u = new URL(value, base);
    return u.protocol === 'https:' &&
      u.hostname.toLowerCase() === 'snrt.player.easybroadcast.io' &&
      /^\/events\/73_arryadia_[a-z0-9_-]+\/?$/i.test(u.pathname);
  } catch { return false; }
}

function officialArryadiaEventFromApi(value, base) {
  try {
    const u = new URL(value, base);
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'snrt.player.easybroadcast.io') return null;
    const match = u.pathname.match(/^\/api\/events\/(73_arryadia_[a-z0-9_-]+)\/?$/i);
    return match ? 'https://snrt.player.easybroadcast.io/events/' + match[1] : null;
  } catch { return null; }
}
function officialArryadiaEventFromHls(value, base) {
  if (isOfficialArryadiaEvent(value, base)) {
    const u = new URL(value, base);
    return u.origin + u.pathname.replace(/\/$/, '');
  }
  const eventId = arryadiaEventIdFromHls(value, base);
  return eventId ? 'https://snrt.player.easybroadcast.io/events/' + eventId : null;
}
function isHard(value, base) {
  try {
    const u = new URL(value, base), h = u.hostname.toLowerCase();
    const allowed = ['tv-siir.live','tvsiir.live','tvsiir.co','tvsiiir.co','siiiir.kora-live.app','sirtv.info','siiir.online','sirtv.top','livekooravip.com']
      .some(x => h === x || h.endsWith('.' + x));
    return u.protocol === 'https:' && allowed && /^\/hard\/[a-z0-9_-]+\.html$/i.test(u.pathname);
  } catch { return false; }
}
async function getPublicMatches(day) {
  const r = await fetch(BASE_URL + '/api/matches?day=' + encodeURIComponent(day), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(45000)
  });
  const raw = await r.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('Matches API non-JSON response (' + r.status + ')'); }
  if (!r.ok || !Array.isArray(data.matches)) throw new Error('Matches API ' + r.status + ': ' + (data.error || 'invalid response'));
  return data.matches;
}
function loadSavedStreams() {
  try { return JSON.parse(fs.readFileSync(STREAMS_FILE, 'utf8')); } catch { return {}; }
}
function saveLocalStream(matchUrl, streamUrl) {
  const saved = loadSavedStreams();
  saved[matchUrl] = { streamUrl, at: Date.now() };
  fs.mkdirSync(path.dirname(STREAMS_FILE), { recursive: true });
  fs.writeFileSync(STREAMS_FILE, JSON.stringify(saved, null, 2) + '\n');
}
function removeLocalStream(matchUrl) {
  const saved = loadSavedStreams();
  if (!Object.prototype.hasOwnProperty.call(saved, matchUrl)) return false;
  delete saved[matchUrl];
  fs.mkdirSync(path.dirname(STREAMS_FILE), { recursive: true });
  fs.writeFileSync(STREAMS_FILE, JSON.stringify(saved, null, 2) + '\n');
  return true;
}

// Old SirTV matching: compare both team badges first, then normalized team names.
async function findFixture(page, match) {
  const home = aliases([match.home]);
  const away = aliases([match.away]);
  return page.evaluate(({ home, away, homeLogo, awayLogo }) => {
    const norm = value => String(value || '').toLowerCase().normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '').replace(/[\u064B-\u065F\u0670\u0640]/g, '')
      .replace(/[^\p{L}\p{N}]/gu, '');
    const logoKey = value => {
      try {
        const u = new URL(value, location.href);
        const f = decodeURIComponent(u.pathname.split('/').pop() || '');
        const clean = f.replace(/\.[^.]+$/, '').replace(/-\d+$/, '').toLowerCase();
        const decoded = clean.split('-').filter(x => /^[0-9a-f]+$/i.test(x) && x.length >= 4 && x.length % 2 === 0)
          .map(x => { try { return decodeURIComponent(x.match(/../g).map(y => '%' + y).join('')); } catch { return ''; } })
          .filter(x => /[\u0600-\u06FF]/.test(x)).join(' ');
        return { clean, decoded: norm(decoded) };
      } catch { return null; }
    };
    const same = (a,b) => {
      const x=logoKey(a), y=logoKey(b);
      return Boolean(x && y && ((x.clean && x.clean===y.clean) || (x.decoded && x.decoded===y.decoded)));
    };
    const cards = [...document.querySelectorAll('.AY_Match')];
    const hrefOf = card => {
      for (const a of card.querySelectorAll('a[href]')) {
        const u = new URL(a.href, location.href), h=u.hostname.toLowerCase();
        const ok = ['tv-siir.live','tvsiir.live','tvsiir.co','tvsiiir.co','siiiir.kora-live.app','sirtv.info','n2.sirtv.info']
          .some(x => h===x || h.endsWith('.'+x));
        const id = u.searchParams.get('m') || u.searchParams.get('match') || u.searchParams.get('fixture');
        if (u.protocol==='https:' && ok && (/\/(?:match|matches|game|fixture)(?:\/|$)/i.test(u.pathname) || /^\d+$/.test(id||''))) return u.href;
      }
      return null;
    };
    if (homeLogo && awayLogo) {
      const card = cards.find(c => {
        const imgs=[...c.querySelectorAll('.TM_Logo img')];
        if(imgs.length<2) return false;
        const urls=imgs.slice(0,2).map(i=>i.currentSrc||i.src||i.getAttribute('data-src')||'');
        return (same(homeLogo,urls[0])&&same(awayLogo,urls[1])) ||
               (same(homeLogo,urls[1])&&same(awayLogo,urls[0]));
      });
      if(card) return {href:hrefOf(card),method:'logo'};
    }
    const matches=(names, values)=>names.some(n=>n.length>=3&&values.some(v=>v.length>=3&&(n===v||n.includes(v)||v.includes(n))));
    const card=cards.find(c=>{
      const els=[...c.querySelectorAll('.TM_Name')].slice(0,2);
      if(els.length<2) return false;
      const vals=els.map(el=>{
        const arr=[norm(el.innerText||'')];
        const img=el.closest('.TM')?.querySelector('.TM_Logo img');
        if(img){arr.push(norm(img.alt||'')); const src=img.currentSrc||img.src||img.getAttribute('data-src')||''; const k=logoKey(src); if(k?.decoded)arr.push(k.decoded);}
        return [...new Set(arr.filter(Boolean))];
      });
      return (matches(home,vals[0])&&matches(away,vals[1]))||(matches(home,vals[1])&&matches(away,vals[0]));
    });
    return card ? {href:hrefOf(card),method:'name'} : null;
  }, { home, away, homeLogo: match.homeLogo || '', awayLogo: match.awayLogo || '' });
}
async function inspectLive(page) {
  for (const frame of page.frames()) {
    try {
      const values = await frame.evaluate(() => {
        const out=[];
        for(const el of document.querySelectorAll('*')) for(const a of ['href','src','data-src','data-href','data-url','data-link','data-iframe']){
          const v=el.getAttribute(a); if(v) out.push(v);
        }
        for(const s of document.scripts){if(s.textContent)out.push(s.textContent);if(s.src)out.push(s.src);}
        out.push(document.documentElement?.innerHTML||'');
        return out;
      });
      for(const item of values){
        const found=item.match(/(?:https?:)?\/\/[^"'\\\s<>]+\/hard\/[^"'\\\s<>]+?\.html(?:\?[^"'\\\s<>]*)?|\/hard\/[^"'\\\s<>]+?\.html(?:\?[^"'\\\s<>]*)?/gi)||[];
        for(const v of found){const url=new URL(v.replace(/&amp;/g,'&'),frame.url()).href;if(isHard(url,frame.url()))return url;}
      }
    } catch {}
  }
  return null;
}
async function findPlayer(page) {
  await sleep(7000);
  const frames = await page.evaluate(() => [...document.querySelectorAll('iframe')]
    .map(x=>x.getAttribute('src')||x.getAttribute('data-src')||'').filter(Boolean));
  for(const v of frames) if(isPlayer(v,page.url())) return new URL(v,page.url()).href;
  for(const f of page.frames()) if(isPlayer(f.url(),page.url())) return f.url();
  return null;
}
async function scrapeKnownHardPage(browser, hardUrl) {
  const page = await browser.newPage();
  await page.setUserAgent(UA);
  page.setDefaultNavigationTimeout(30000);
  let detectedHls = null;
  let detectedOfficialEvent = null;
  const pendingApiResponses = new Set();
  const capture = value => {
    const apiEvent = officialArryadiaEventFromApi(value, hardUrl);
    if (apiEvent) detectedOfficialEvent = apiEvent;
    if (isOfficialArryadiaEvent(value, hardUrl)) detectedOfficialEvent = officialArryadiaEventFromHls(value, hardUrl);
    if (isDirectHls(value, hardUrl)) detectedHls = value;
  };
  page.on('request', r => capture(r.url()));
  page.on('response', r => {
    capture(r.url());
    if (!officialArryadiaEventFromApi(r.url(), hardUrl)) return;
    const pending = (async () => {
      try {
        const body = await r.text();
        const match = body.match(/73_arryadia_[a-z0-9_-]+/i);
        if (match) detectedOfficialEvent = 'https://snrt.player.easybroadcast.io/events/' + match[0];
        const json = JSON.parse(body);
        const stream = json && (json.stream || json.url || json.src);
        const event = stream && officialArryadiaEventFromHls(stream, hardUrl);
        if (event) detectedOfficialEvent = event;
      } catch {}
    })();
    pendingApiResponses.add(pending);
    pending.finally(() => pendingApiResponses.delete(pending));
  });
  try {
    await page.goto(hardUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    for (let i = 0; i < 12 && !detectedHls && !detectedOfficialEvent; i++) await sleep(1000);
    return detectedOfficialEvent || officialArryadiaEventFromHls(detectedHls, hardUrl);
  } finally { await page.close().catch(() => {}); }
}
async function scrapeOne(browser, match) {
  const page=await browser.newPage();
  await page.setUserAgent(UA);
  page.setDefaultNavigationTimeout(30000);
  let detected=null;
  let detectedHls=null;
  let detectedOfficialEvent=null;
  const pendingApiResponses=new Set();
  const captureStreamUrl=value=>{
    if(isHard(value,page.url()))detected=value;
    const apiEvent = officialArryadiaEventFromApi(value, page.url());
    if(apiEvent)detectedOfficialEvent=apiEvent;
    if(isOfficialArryadiaEvent(value,page.url()))detectedOfficialEvent=officialArryadiaEventFromHls(value,page.url());
    if(isDirectHls(value,page.url()))detectedHls=value;
  };
  page.on('request',r=>captureStreamUrl(r.url()));
  page.on('response',r=>{
    captureStreamUrl(r.url());
    if(!officialArryadiaEventFromApi(r.url(),page.url()))return;
    const pending=(async()=>{
      try{
        const body=await r.text();
        const match=body.match(/73_arryadia_[a-z0-9_-]+/i);
        if(match)detectedOfficialEvent='https://snrt.player.easybroadcast.io/events/'+match[0];
        const json=JSON.parse(body);
        const stream=json&&(json.stream||json.url||json.src);
        const event=stream&&officialArryadiaEventFromHls(stream,page.url());
        if(event)detectedOfficialEvent=event;
      }catch{}
    })();
    pendingApiResponses.add(pending);
    pending.finally(()=>pendingApiResponses.delete(pending));
  });
  try {
    for(const listUrl of LISTS){
      try {
        await page.goto(listUrl,{waitUntil:'domcontentloaded',timeout:30000});
        await sleep(1800);
        const fixture=await findFixture(page,match);
        if(!fixture?.href) continue;
        console.log('Legacy match found by',fixture.method,'on',new URL(listUrl).hostname);
        await page.goto(fixture.href,{waitUntil:'domcontentloaded',timeout:30000});
        await sleep(2200);
        if(pendingApiResponses.size) await Promise.allSettled([...pendingApiResponses]);
        let hard=await inspectLive(page)||detected;
        if(!hard || !isHard(hard,page.url())) continue;
        await page.goto(new URL(hard,page.url()).href,{waitUntil:'domcontentloaded',timeout:30000});
        const player=await findPlayer(page);
        // Arryadia's event API may finish after the iframe/player has loaded.
        // Wait for every captured API response before falling back to a legacy SirTV URL.
        if(pendingApiResponses.size) {
          await Promise.race([
            Promise.allSettled([...pendingApiResponses]),
            sleep(5000)
          ]);
        }
        if(detectedOfficialEvent) return detectedOfficialEvent;
        if(detectedHls) {
          const officialEvent = officialArryadiaEventFromHls(detectedHls, page.url());
          if (officialEvent) return officialEvent;
        }
        if(player) return player;
      } catch(e) { console.log('Legacy source attempt failed:',e.message); }
    }
    return null;
  } finally { await page.close().catch(()=>{}); }
}
function fixtureIdFromMatchUrl(value) {
  try {
    const u = new URL(value);
    for (const key of ['m', 'match', 'fixture', 'id']) {
      const id = u.searchParams.get(key);
      if (id && /^\d+$/.test(id)) return 'm-' + id;
    }
    const pathMatch = u.pathname.match(/(?:^|\/)m-(\d+)(?:\/|$)/i);
    return pathMatch ? 'm-' + pathMatch[1] : null;
  } catch { return null; }
}

async function main() {
  // Arryadia normalization is generic: never bind the official player fix to one fixture ID.
  let today = [], tomorrow = [];
  let todayVerified = false, tomorrowVerified = false;
  try { today = await getPublicMatches('today'); todayVerified = true; } catch (e) { console.log('Today matches API unavailable:', e.message); }
  try { tomorrow = await getPublicMatches('tomorrow'); tomorrowVerified = true; } catch (e) { console.log('Tomorrow matches API unavailable:', e.message); }
  let savedStreams = loadSavedStreams();

  // SirTV is the source of truth for Clean Player's today/tomorrow match table.
  // Only prune cached stream records after BOTH source schedules were fetched
  // successfully; never interpret an outage or malformed response as deletions.
  if (todayVerified && tomorrowVerified) {
    const activeMatches = [...today, ...tomorrow];
    const activeUrls = new Set(activeMatches.map(match => match.matchUrl).filter(Boolean));
    // The server cleanup endpoint compares these IDs with the numeric fixture ID
    // embedded in each SirTV match URL (for example ?m=4922887), not the site's
    // internal card ID (for example m-29013). Always derive the cleanup IDs from
    // matchUrl so a valid active fixture is never deleted by an ID mismatch.
    const activeIds = new Set(activeMatches
      .map(match => fixtureIdFromMatchUrl(match.matchUrl))
      .filter(Boolean));
    let removed = 0;
    for (const matchUrl of Object.keys(savedStreams)) {
      const fixtureId = fixtureIdFromMatchUrl(matchUrl);
      if (activeUrls.has(matchUrl) || (fixtureId && activeIds.has(fixtureId.toLowerCase()))) continue;
      delete savedStreams[matchUrl];
      removed++;
    }
    if (removed) {
      fs.mkdirSync(path.dirname(STREAMS_FILE), { recursive: true });
      fs.writeFileSync(STREAMS_FILE, JSON.stringify(savedStreams, null, 2) + '\n');
      console.log('Removed SirTV-deleted fixtures from Clean Player saved stream table:', removed);
    }

    // Reconcile the live service on EVERY verified cycle. This also repairs
    // stale server-side files/caches left behind by an earlier bot run.
    const token = process.env.CLEAN_PLAYER_BOT_TOKEN || '';
    if (token && activeIds.size) {
      // Cloudflare occasionally returns a transient 502 while the origin is
      // restarting/overloaded. Retry once after the provider's 60s backoff,
      // but never abort stream discovery: reconciliation is housekeeping and
      // must not prevent the Arryadia/SNRT fallback from finding a player.
      let reconciled = false;
      // Cloudflare 502s can persist across a single retry while the app origin
      // is recovering. Give the API up to three attempts without blocking the
      // separate stream-discovery work for the rest of this workflow.
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const response = await fetch(BASE_URL + '/api/bot/remove-matches', {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + token,
              'Content-Type': 'application/json',
              Accept: 'application/json'
            },
            body: JSON.stringify({ activeMatchIds: [...activeIds] }),
            signal: AbortSignal.timeout(30000)
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok || !result.ok) {
            const error = new Error('HTTP ' + response.status + ': ' + JSON.stringify(result));
            error.status = response.status;
            throw error;
          }
          console.log('Clean Player live server synchronized with SirTV:', result.activeMatchCount,
            'active fixtures; removed saved streams:', result.removed);
          reconciled = true;
          break;
        } catch (error) {
          console.warn('Clean Player schedule reconciliation attempt ' + attempt + '/3 failed:', error.message);
          if (attempt < 3 && (error.status === 502 || /502|503|504|timeout|fetch failed/i.test(error.message))) {
            console.log('Waiting 60 seconds before retry; stream discovery will continue even if retry fails.');
            await sleep(60000);
          } else if (attempt < 3) {
            break;
          }
        }
      }
      if (!reconciled) {
        console.warn('Live schedule cleanup was skipped this cycle; continuing with stream discovery.');
      }
    } else if (!activeIds.size) {
      console.log('Skipped live cleanup because the verified SirTV schedules contained no identifiable fixtures.');
    } else {
      console.log('CLEAN_PLAYER_BOT_TOKEN is missing; live server reconciliation will be retried next cycle.');
    }
  } else {
    console.log('Skipped Clean Player stream cleanup because at least one SirTV schedule could not be verified.');
  }
  // Convert every cached signed Arryadia HLS URL to its stable official SNRT event page.
  // This applies to every fixture and does not depend on a hard-coded match ID.
  for (const [matchUrl, item] of Object.entries(savedStreams)) {
    const officialEvent = officialArryadiaEventFromHls(item && item.streamUrl);
    if (officialEvent && officialEvent !== item.streamUrl) {
      saveLocalStream(matchUrl, officialEvent);
      console.log('Normalized cached Arryadia source to official SNRT player:', matchUrl);
    }
  }
  savedStreams = loadSavedStreams();
  const matches = [...today, ...tomorrow].filter(match => {
    if (!match.matchUrl || match.status === 'finished') return false;
    const saved = savedStreams[match.matchUrl];
    const savedUrl = saved && saved.streamUrl || '';
    let refreshExpiringHls = false;
    try {
      const u = new URL(savedUrl);
      const expires = Number(u.searchParams.get('expires')) * 1000;
      refreshExpiringHls = isDirectHls(savedUrl) && Number.isFinite(expires) && expires > 0 && expires < Date.now() + 15 * 60 * 1000;
    } catch {}
    // Re-check every currently live SirTV player URL. Some Arryadia fixtures
    // expose a short-lived EasyBroadcast HLS playlist behind the legacy player.
    // This keeps working player URLs unchanged unless a direct HLS source is found.
    const activePlayerUrl = savedUrl || match.streamUrl || '';
    const scheduleHasArryadiaHls = isDirectHls(match.streamUrl, match.matchUrl);
    const inspectLivePlayerForDirectHls =
      match.status === 'live' && isPlayer(activePlayerUrl, match.matchUrl);
    // Every Botola fixture is rechecked on every scheduled bot cycle, even
    // when SirTV already supplied a player URL. The Botola source frequently
    // rotates between a temporary player and the stable SNRT Arryadia event.
    // Other competitions keep the existing lightweight candidate rules.
    return isBotolaMatch(match) || (!match.streamUrl && !saved) || scheduleHasArryadiaHls ||
      refreshExpiringHls || inspectLivePlayerForDirectHls;
  });
  console.log('Legacy fallback candidates:',matches.length);
  if(!matches.length) return;
  const fallbackBrowser=await puppeteer.launch({headless:true,args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage']});
  try {
    for(const match of matches){
      console.log('Legacy fallback:',match.home,'vs',match.away);
      try{
        const scheduleEvent = officialArryadiaEventFromHls(match.streamUrl, match.matchUrl);
        const streamUrl = scheduleEvent || await scrapeOne(fallbackBrowser,match);
        if(!streamUrl){console.log('No legacy player found; next cycle will retry.');continue;}
        const savedStreamUrl = officialArryadiaEventFromHls(streamUrl, match.matchUrl) || streamUrl;
        // Moroccan Botola fixtures must use the official SNRT Arryadia player only.
        // Never fall back to a SirTV player for these clubs when SNRT is unavailable.
        if (isBotolaMatch(match) && !isOfficialArryadiaEvent(savedStreamUrl, match.matchUrl)) {
          const removed = removeLocalStream(match.matchUrl);
          console.log('Skipped non-Arryadia Botola source:', match.home, 'vs', match.away,
            removed ? '- removed old SirTV cache' : '- no legacy cache to remove');
          continue;
        }
        if (!isOfficialArryadiaEvent(savedStreamUrl) && !isDirectHls(streamUrl, match.matchUrl)) {
          const playerId=new URL(streamUrl).searchParams.get('match');
          const fixtureId=new URL(match.matchUrl).searchParams.get('match')||new URL(match.matchUrl).searchParams.get('m')||new URL(match.matchUrl).searchParams.get('fixture');
          if(fixtureId && playerId!==fixtureId){console.log('Rejected: fixture/player ID mismatch.');continue;}
        }
        if (!savedStreamUrl) {
          console.log('Rejected direct HLS URL: no official Arryadia event page could be derived.');
          continue;
        }
        const existingStream = (savedStreams[match.matchUrl] && savedStreams[match.matchUrl].streamUrl) || match.streamUrl || '';
        if (isOfficialArryadiaEvent(savedStreamUrl, match.matchUrl)) {
          // Official SNRT event pages are stable and take priority for Botola.
          saveLocalStream(match.matchUrl, savedStreamUrl);
          console.log('Saved stable official SNRT Arryadia player for:', match.home, 'vs', match.away, '|', match.id);
        } else if (!existingStream) {
          saveLocalStream(match.matchUrl, savedStreamUrl);
          console.log('Legacy fallback saved locally:',match.id,'(SirTV player)');
        } else {
          console.log('Kept existing working stream for:', match.home, 'vs', match.away,
            '- no official SNRT event was detected in this cycle.');
        }
      }catch(e){console.error('Legacy fallback failed for',match.id,':',e.message);}
    }
  } finally { await fallbackBrowser.close(); }
  console.log('Legacy fallback cycle completed.');
}
main().catch(e=>{console.error(e.stack||e.message);process.exit(1);});

/**
 * 懂片帝 (dongpian.ai) → TVBox / 影视仓 兼容接口
 * ------------------------------------------------------------------
 * 同一份代码，两种跑法：
 *   1) Node 本机：  node server.mjs        （默认 http://127.0.0.1:9978）
 *   2) Cloudflare Worker：wrangler deploy  （得到 https://xxx.workers.dev）
 *
 * 只使用 Web 标准 API（fetch / crypto.subtle），不依赖任何 node 模块。
 */

const DEFAULT_BASE = 'https://www.dongpian.ai';
const DEFAULT_SECRET =
  '8b9a908a05eac640e1ee06f52acaa741bfe4ba9e004eeffdbeb635e532e06666';
const SITE_HOST = 'www.dongpian.ai';
const COOKIE_NAME = 'ai_movie_session';
const PROTOCOL = '2026-07-05.library-v2.playback-v1';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PAGE_LIMIT = 24;
const EPISODE_BATCH = 48;
const MAX_EPISODES = 400; // 详情页最多带出的集数，防止 play_url 过长
const MAX_LINES = 3; // 详情页最多生成的线路数
const MIN_INTERVAL_MS = 250; // 出站请求最小间隔，缓解 429
const TTL_DETAIL = 10 * 60 * 1000;
const TTL_PLAY = 5 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const enc = (s) => new TextEncoder().encode(s);
const hex = (buf) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const s = (v) => (typeof v === 'string' ? v.trim() : '');

function randomHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return hex(b);
}

const hmacKeys = new Map();
async function hmacSHA256(secret, message) {
  let key = hmacKeys.get(secret);
  if (!key) {
    key = await crypto.subtle.importKey(
      'raw',
      enc(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    hmacKeys.set(secret, key);
  }
  return hex(await crypto.subtle.sign('HMAC', key, enc(message)));
}

/* ------------------------------------------------------------------ */
/* 运行期状态（每个 Worker 实例 / Node 进程各自一份）                   */
/* ------------------------------------------------------------------ */

const state = {
  secret: DEFAULT_SECRET,
  cookie: '',
  sessionAt: 0,
};

const cache = new Map(); // key -> { at, ttl, val }
function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > hit.ttl) {
    cache.delete(key);
    return null;
  }
  return hit.val;
}
function cacheSet(key, val, ttl) {
  if (cache.size > 500) cache.clear();
  cache.set(key, { at: Date.now(), val, ttl });
}

/* 出站请求串行队列，避免并发触发限流 */
let chain = Promise.resolve();
let lastAt = 0;
function enqueue(fn) {
  const run = chain.then(async () => {
    const wait = MIN_INTERVAL_MS - (Date.now() - lastAt);
    if (wait > 0) await sleep(wait);
    try {
      return await fn();
    } finally {
      lastAt = Date.now();
    }
  });
  chain = run.then(
    () => {},
    () => {},
  );
  return run;
}

/* ------------------------------------------------------------------ */
/* 签名请求                                                            */
/* ------------------------------------------------------------------ */

function signedHeaders(method, fullURL, secret, hasBody) {
  const u = new URL(fullURL);
  const ts = String(Date.now());
  const nonce = randomHex(16);
  const canonical = `${method.toUpperCase()}\n${u.pathname}${u.search}\n${ts}\n${nonce}`;
  return hmacSHA256(secret, canonical).then((sig) => {
    const h = {
      'User-Agent': UA,
      Accept: 'application/json',
      'X-AI-Movie-Site-Host': SITE_HOST,
      'x-ai-movie-timestamp': ts,
      'x-ai-movie-nonce': nonce,
      'x-ai-movie-signature': sig,
      'x-ai-movie-client-name': 'movie-search-frontend',
      'x-ai-movie-client-version': '1.0.0',
      'x-ai-movie-protocol-version': PROTOCOL,
    };
    if (hasBody) h['Content-Type'] = 'application/json';
    if (state.cookie) h.Cookie = state.cookie;
    return h;
  });
}

async function rawSigned(method, pathQuery, body) {
  const full = DEFAULT_BASE + pathQuery;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = await signedHeaders(method, full, state.secret, payload !== undefined);
  const resp = await fetch(full, { method, headers, body: payload });
  const setCookies =
    typeof resp.headers.getSetCookie === 'function'
      ? resp.headers.getSetCookie()
      : [resp.headers.get('set-cookie') || ''].filter(Boolean);
  let best = '';
  for (const c of setCookies) {
    const m = /ai_movie_session=([^;,\s]+)/g;
    let r;
    while ((r = m.exec(c)) !== null) {
      if (r[1] && r[1].length > best.length) best = r[1];
    }
  }
  if (best) {
    state.cookie = `${COOKIE_NAME}=${best}`;
    state.sessionAt = Date.now();
  }
  return { status: resp.status, text: await resp.text() };
}

/** 带重试的签名请求：429/5xx 退避重试，401 签名失效时自动刷新密钥 */
async function apiRequest(method, pathQuery, body) {
  return enqueue(async () => {
    let signatureRetry = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      let res;
      try {
        res = await rawSigned(method, pathQuery, body);
      } catch (e) {
        if (attempt === 3) throw e;
        await sleep(800 * (attempt + 1));
        continue;
      }
      if (res.status === 401 && !signatureRetry && res.text.includes('invalid_request_signature')) {
        signatureRetry = true;
        const rotated = await refreshSecret();
        if (rotated) continue;
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt < 2) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
      }
      return res;
    }
    return { status: 502, text: '{"error":"upstream_unavailable"}' };
  });
}

async function apiJSON(method, pathQuery, body) {
  const res = await apiRequest(method, pathQuery, body);
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`dongpian ${res.status}: ${res.text.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const t = res.text.trim();
  return t ? JSON.parse(t) : {};
}

/** 从站点运行时 bundle 里重新抽取 HMAC 密钥 */
async function refreshSecret() {
  try {
    const root = await fetch(DEFAULT_BASE + '/', { headers: { 'User-Agent': UA } });
    if (!root.ok) return '';
    const html = await root.text();
    const urls = [];
    const re = /(?:src|href)=["']([^"']*assets\/[^"']+\.js[^"']*)["']/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      try {
        urls.push(new URL(m[1], DEFAULT_BASE + '/').toString());
      } catch {}
    }
    for (const u of urls.slice(0, 6)) {
      const r = await fetch(u, { headers: { 'User-Agent': UA } });
      if (!r.ok) continue;
      const js = await r.text();
      const hit = /["']([0-9a-f]{64,68})["']/.exec(js);
      if (hit && hit[1] && new Set(hit[1]).size > 1) {
        state.secret = hit[1];
        return hit[1];
      }
    }
  } catch {}
  return '';
}

/** 匿名会话（部分线路需要），失败不影响主流程 */
async function ensureSession() {
  if (state.cookie && Date.now() - state.sessionAt < 6 * 3600 * 1000) return true;
  try {
    await apiJSON('POST', '/v1/users/anonymous', {
      anonymous_id: 'web_' + randomHex(16),
    });
    return Boolean(state.cookie);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 业务数据                                                            */
/* ------------------------------------------------------------------ */

const KINDS = [
  { type_id: 1, type_name: '电影', kind: 'movie' },
  { type_id: 2, type_name: '剧集', kind: 'series' },
  { type_id: 3, type_name: '动漫', kind: 'anime' },
  { type_id: 4, type_name: '综艺', kind: 'variety' },
  { type_id: 5, type_name: '短剧', kind: 'short_drama' },
];

const FILTER_GROUPS = [
  {
    key: 'area',
    name: '地区',
    value: [
      { n: '全部', v: '' },
      { n: '中国大陆', v: '中国大陆' },
      { n: '中国香港', v: '中国香港' },
      { n: '中国台湾', v: '中国台湾' },
      { n: '美国', v: '美国' },
      { n: '韩国', v: '韩国' },
      { n: '日本', v: '日本' },
      { n: '英国', v: '英国' },
      { n: '泰国', v: '泰国' },
    ],
  },
  {
    key: 'year',
    name: '年份',
    value: [
      { n: '全部', v: '' },
      { n: '2026', v: '2026' },
      { n: '2025', v: '2025' },
      { n: '2024', v: '2024' },
      { n: '2023', v: '2023' },
      { n: '2022', v: '2022' },
      { n: '2021', v: '2021' },
      { n: '2020', v: '2020' },
    ],
  },
  {
    key: 'sort',
    name: '排序',
    value: [
      { n: '热播', v: 'trending' },
      { n: '最热', v: 'heat_desc' },
      { n: '最新更新', v: 'updated_desc' },
      { n: '年份', v: 'year_desc' },
    ],
  },
];

function kindOf(tid) {
  const hit = KINDS.find((k) => String(k.type_id) === String(tid));
  return hit ? hit.kind : '';
}

function typeNameOf(kind) {
  const hit = KINDS.find((k) => k.kind === kind);
  return hit ? hit.type_name : kind;
}

function pickVariant(card) {
  return s(
    card.variant_id ||
      card.selected_variant_id ||
      card.default_variant_id ||
      card.id,
  );
}

function cardToVod(card) {
  const vod = {
    vod_id: pickVariant(card),
    vod_name: s(card.title),
    vod_pic: s(card.poster_url),
    vod_remarks: s(card.remarks) || s(card.episode_progress_text) || '',
    vod_year: card.year ? String(card.year) : '',
    vod_area: s(card.area),
    vod_lang: s(card.language),
    vod_actor: (card.actors || []).join(','),
    vod_director: (card.directors || []).join(','),
    type_name: typeNameOf(s(card.content_kind)),
  };
  if (card.genres && card.genres.length) vod.vod_class = card.genres.join(',');
  return vod;
}

function cleanName(v) {
  return String(v == null ? '' : v)
    .replace(/[$#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 分类列表（ac=list） */
async function handleClasses() {
  const filters = {};
  for (const k of KINDS) {
    filters[String(k.type_id)] = FILTER_GROUPS.map((g) => ({
      key: g.key,
      name: g.name,
      value: g.value,
    }));
  }
  return {
    class: KINDS.map((k) => ({ type_id: k.type_id, type_name: k.type_name })),
    filters,
  };
}

/** 解析 TVBox 传来的筛选参数 f */
function parseFilters(raw) {
  const out = {};
  if (!raw) return out;
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {}
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) out[k] = s(String(v));
      return out;
    }
  } catch {}
  for (const part of text.split('&')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq)] = s(part.slice(eq + 1));
  }
  return out;
}

/** 列表（ac=detail&t=&pg=） */
async function handleList(params) {
  const kind = kindOf(params.t);
  const page = Math.max(1, parseInt(params.pg || '1', 10) || 1);
  const f = parseFilters(params.f);
  const qs = new URLSearchParams();
  qs.set('page', String(page));
  qs.set('limit', String(PAGE_LIMIT));
  if (kind) qs.set('kind', kind);
  const area = s(params.area) || f.area || '';
  const year = s(params.year) || f.year || '';
  const sort = s(params.sort) || f.sort || '';
  if (area) qs.set('area', area);
  if (year) qs.set('year', year);
  if (sort) {
    qs.set('sort', sort);
    if (sort === 'trending') qs.set('window', 'week');
  }

  const cacheKey = 'list:' + qs.toString();
  let raw = cacheGet(cacheKey);
  if (!raw) {
    raw = await apiJSON('GET', '/v1/browse/catalog?' + qs.toString());
    cacheSet(cacheKey, raw, 5 * 60 * 1000);
  }

  const cards = Array.isArray(raw.cards) ? raw.cards : [];
  const total = Number(raw.pagination?.total) || cards.length;
  const pagecount = Math.max(1, Math.ceil(total / PAGE_LIMIT));
  return {
    code: 1,
    msg: 'ok',
    page,
    pagecount,
    limit: String(PAGE_LIMIT),
    total,
    list: cards.map(cardToVod).filter((v) => v.vod_id && v.vod_name),
  };
}

/** 搜索（ac=detail&wd=） */
async function handleSearch(params) {
  const wd = s(params.wd || params.key || params.q);
  if (!wd) return { code: 1, msg: 'ok', page: 1, pagecount: 0, limit: '20', total: 0, list: [] };
  const page = Math.max(1, parseInt(params.pg || '1', 10) || 1);
  const qs = new URLSearchParams();
  qs.set('page', String(page));
  qs.set('limit', '20');
  qs.set('q', wd);
  qs.set('query_mode', 'fast_v3');
  qs.set('search_fields', 'all');

  const cacheKey = 'search:' + qs.toString();
  let raw = cacheGet(cacheKey);
  if (!raw) {
    raw = await apiJSON('GET', '/v1/browse/catalog?' + qs.toString());
    cacheSet(cacheKey, raw, 5 * 60 * 1000);
  }
  const cards = Array.isArray(raw.cards) ? raw.cards : [];
  return {
    code: 1,
    msg: 'ok',
    page,
    pagecount: Math.max(1, Math.ceil((Number(raw.pagination?.total) || cards.length) / 20)),
    limit: '20',
    total: Number(raw.pagination?.total) || cards.length,
    list: cards.map(cardToVod).filter((v) => v.vod_id && v.vod_name),
  };
}

async function fetchDetail(id) {
  return apiJSON('GET', `/v1/catalog/${encodeURIComponent(id)}/detail`);
}

async function fetchEpisodes(id, offset) {
  return apiJSON(
    'GET',
    `/v1/catalog/${encodeURIComponent(id)}/episodes?limit=${EPISODE_BATCH}&offset=${offset}&fallback=default`,
  );
}

async function fetchAllEpisodes(id) {
  const all = [];
  const seen = new Set();
  let offset = 0;
  for (let round = 0; round < 12 && all.length < MAX_EPISODES; round++) {
    const page = await fetchEpisodes(id, offset);
    const eps = Array.isArray(page.episodes) ? page.episodes : [];
    if (!eps.length) break;
    for (const ep of eps) {
      const key = ep.id || ep.token;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (ep.token) all.push(ep);
      if (all.length >= MAX_EPISODES) break;
    }
    const pg = page.episode_pagination || {};
    offset += eps.length;
    if (!pg.has_more) break;
  }
  return all;
}

/** 用第一集探测线路清单 */
async function discoverLines(token) {
  if (!token) return [];
  const key = 'lines:' + token;
  const hit = cacheGet(key);
  if (hit) return hit;
  try {
    const raw = await apiJSON(
      'GET',
      `/v1/playback/resolve/${encodeURIComponent(token)}?view=compact`,
    );
    const list = Array.isArray(raw.line_options)
      ? raw.line_options
      : Array.isArray(raw.lines)
        ? raw.lines
        : [];
    const seen = new Set();
    const out = [];
    for (const l of list) {
      const pid = s(l.provider_id);
      if (!pid || seen.has(pid) || !l.url) continue;
      seen.add(pid);
      out.push({
        provider: pid,
        label: cleanName(l.provider_name || l.label || pid),
        weight: Number(l.preference_weight) || 0,
      });
    }
    out.sort((a, b) => b.weight - a.weight);
    const top = out.slice(0, MAX_LINES);
    cacheSet(key, top, TTL_DETAIL);
    return top;
  } catch {
    return [];
  }
}

function isPlayableURL(u) {
  return /^https?:\/\//i.test(u);
}

/**
 * 线路真实链接校验：官方线路有时会返回封面/广告图（content-type: image/*），
 * 这种链接播放器会直接黑屏，需要跳过换下一条。m3u8 直接放过，省一次探测。
 */
async function verifyStream(url) {
  if (/\.m3u8(\?|$)/i.test(url)) return true;
  try {
    const r = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': UA, Range: 'bytes=0-1023' },
      redirect: 'follow',
    });
    try {
      await r.body?.cancel();
    } catch {}
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (!r.ok && r.status !== 206) return true; // 拿不到就别拦着
    if (!ct) return true;
    if (ct.startsWith('image/')) return false;
    if (ct.startsWith('text/html')) return false;
    if (ct.includes('json')) return false;
    return true;
  } catch {
    return true;
  }
}

/** 详情（ac=detail&ids=） */
async function handleDetailIds(ids, base) {
  const list = [];
  for (const id of ids.split(',').map(s).filter(Boolean).slice(0, 10)) {
    const cacheKey = 'detail:' + id;
    const cached = cacheGet(cacheKey);
    if (cached) {
      list.push(cached);
      continue;
    }
    try {
      const det = await fetchDetail(id);
      const card = cardToVod(det);
      if (!card.vod_id) card.vod_id = id;
      card.vod_name = card.vod_name || s(det.title);
      card.vod_content = s(det.description);
      card.vod_pic = card.vod_pic || s(det.poster_url) || s(det.backdrop_url);
      card.vod_year = card.vod_year || (det.year ? String(det.year) : '');
      card.vod_area = card.vod_area || s(det.area);

      const eps = await fetchAllEpisodes(id);
      let lines = [];
      if (eps.length) lines = await discoverLines(eps[0].token);

      const groups = [];
      // 线路一：智能优选（不指定 provider，由中转挑可用线路）
      groups.push({
        name: '懂片帝',
        urls: eps.map((ep, i) => {
          const name = cleanName(ep.title) || `第${i + 1}集`;
          return `${name}$${base}/play?t=${encodeURIComponent(stripToken(ep.token))}`;
        }),
      });
      for (const line of lines) {
        groups.push({
          name: line.label,
          urls: eps.map((ep, i) => {
            const name = cleanName(ep.title) || `第${i + 1}集`;
            return `${name}$${base}/play?t=${encodeURIComponent(stripToken(ep.token))}&p=${encodeURIComponent(line.provider)}`;
          }),
        });
      }

      card.vod_play_from = groups.map((g) => g.name).join('$$$');
      card.vod_play_url = groups.map((g) => g.urls.join('#')).join('$$$');
      if (!card.vod_remarks) {
        card.vod_remarks = eps.length > 1 ? `共${eps.length}集` : '正片';
      }
      card.vod_total = eps.length;
      card.vod_pubdate = '';
      card.vod_douban_score = card.vod_douban_score || '';

      cacheSet(cacheKey, card, TTL_DETAIL);
      list.push(card);
    } catch (e) {
      // 单个 id 失败不影响其它
    }
  }
  return { code: 1, msg: 'ok', page: 1, pagecount: 1, limit: String(list.length), total: list.length, list };
}

function stripToken(token) {
  const t = s(token);
  return t.startsWith('av_') ? t.slice(3) : t;
}
function restoreToken(param) {
  const t = s(param);
  return t.startsWith('av_') ? t : 'av_' + t;
}

/** 播放：解析真实直链后 302 跳转 */
async function handlePlay(params) {
  const token = restoreToken(params.t || params.token || params.id);
  if (!token) return text('缺少播放参数', 400);
  const preferred = s(params.p || params.provider).toLowerCase();
  const cacheKey = 'play:' + token + ':' + preferred;
  const hit = cacheGet(cacheKey);
  if (hit) return redirect(hit);

  let raw;
  try {
    await ensureSession();
    raw = await apiJSON(
      'GET',
      `/v1/playback/resolve/${encodeURIComponent(token)}?view=compact`,
    );
  } catch (e) {
    return text('解析失败：' + e.message, 502);
  }

  const lines = (
    Array.isArray(raw.line_options) ? raw.line_options : Array.isArray(raw.lines) ? raw.lines : []
  )
    .filter((l) => l && l.url)
    .sort((a, b) => (Number(b.preference_weight) || 0) - (Number(a.preference_weight) || 0));

  const ordered = preferred
    ? [
        ...lines.filter((l) => s(l.provider_id).toLowerCase() === preferred),
        ...lines.filter((l) => s(l.provider_id).toLowerCase() !== preferred),
      ]
    : lines;

  let lastErr = '';
  for (const line of ordered.slice(0, 8)) {
    let url = s(line.url);
    if (url.startsWith('resolve://')) {
      try {
        const res = await apiJSON('POST', '/v1/playback/resolve-line?view=compact', {
          ticket: url.slice('resolve://'.length),
        });
        const ln = res.line || res;
        url = s(ln.url);
      } catch (e) {
        lastErr = e.message;
        continue;
      }
    }
    if (!isPlayableURL(url)) {
      lastErr = '线路不可用';
      continue;
    }
    if (!(await verifyStream(url))) {
      lastErr = '线路返回的是图片';
      continue;
    }
    cacheSet(cacheKey, url, TTL_PLAY);
    return redirect(url);
  }
  const stale = cacheGet(cacheKey);
  if (stale) return redirect(stale);
  return text('没有可用播放线路' + (lastErr ? '：' + lastErr : ''), 404);
}

/* ------------------------------------------------------------------ */
/* HTTP 层                                                             */
/* ------------------------------------------------------------------ */

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    },
  });
}
function text(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
  });
}
function redirect(url) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: url,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

export async function handleRequest(request) {
  const url = new URL(request.url);
  const base = url.origin;
  const p = url.searchParams;
  const path = url.pathname.replace(/\/+$/, '');
  const params = Object.fromEntries(p);
  const acceptsHtml = (request.headers.get('accept') || '').includes('text/html');

  try {
    if (path.endsWith('/play') || p.has('play')) return await handlePlay(params);

    const ac = s(p.get('ac'));
    const ids = s(p.get('ids') || p.get('vod_id'));
    const wd = s(p.get('wd') || p.get('key'));

    if (ids) return json(await handleDetailIds(ids, base));
    if (wd) return json(await handleSearch(params));
    if (ac === 'detail' || ac === 'videolist') return json(await handleList(params));
    if (!ac && !p.has('filter') && acceptsHtml && (path === '' || path === '/tvbox')) {
      return new Response(helpPage(base), {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    return json(await handleClasses());
  } catch (e) {
    return json({ code: 0, msg: String(e && e.message ? e.message : e), list: [] }, 502);
  }
}

function helpPage(base) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>懂片帝 TVBox 接口</title>
<style>body{font-family:system-ui,-apple-system,"Microsoft YaHei";max-width:760px;margin:40px auto;padding:0 18px;line-height:1.7;color:#1f2937}
code{background:#f3f4f6;padding:2px 6px;border-radius:4px}h1{font-size:22px}b{color:#4f46e5}</style>
<h1>懂片帝 · TVBox / 影视仓 接口</h1>
<p>服务已启动。把下面的地址填进影视仓的「配置地址」即可：</p>
<p><code>${base}/tvbox/</code></p>
<p>自检接口：<code>${base}/tvbox/?ac=list</code></p>
<p style="color:#6b7280;font-size:13px">仅供个人学习研究，内容版权归原站所有。</p>
</html>`;
}

export default {
  fetch(request) {
    return handleRequest(request);
  },
};

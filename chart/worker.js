// ゴールドRR用サーバー(Cloudflare Workers)
// 役割: Twelve Dataからローソク足を取得してアプリに渡す / レートアラートの保存 / 定期チェックしてプッシュ通知
//
// 必要な設定(Workerの「設定」→「変数とシークレット」)
//   TD_KEY  : Twelve DataのAPIキー(シークレット)
//   TOKEN   : アプリから接続するための合言葉(シークレット、好きな文字列)
// バインディング
//   KV      : KVネームスペース(tasks-kvを流用してよい。キーは gold: で始まるので混ざらない)
// トリガー(Cron)
//   */3 * * * *   (3分ごとにアラートをチェック)

const TD = 'https://api.twelvedata.com';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
};
const enc = new TextEncoder();
const INTERVALS = ['1min', '5min', '15min', '30min', '1h', '4h', '1day'];
const memo = new Map(); // 同じ足を短時間に何度も取らないための一時保存(ベストエフォート)

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', ...CORS } });

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return json({ ok: true, name: 'gold-rr' });
    if (!env.TOKEN || (req.headers.get('Authorization') || '') !== 'Bearer ' + env.TOKEN)
      return json({ error: 'トークンが違います' }, 401);
    try {
      const p = url.pathname;
      if (p === '/api/vapid') return json({ publicKey: (await getVapid(env)).publicKey });
      if (p === '/api/subscribe' && req.method === 'POST') {
        const { subscription } = await req.json();
        if (!subscription || !subscription.endpoint) return json({ error: 'subscriptionがありません' }, 400);
        const subs = (await env.KV.get('gold:subs', 'json')) || [];
        const rest = subs.filter(s => s.endpoint !== subscription.endpoint);
        const same = rest.length !== subs.length && JSON.stringify(subs.find(s => s.endpoint === subscription.endpoint)) === JSON.stringify(subscription);
        if (!same) await env.KV.put('gold:subs', JSON.stringify([...rest, subscription]));
        return json({ ok: true, count: rest.length + 1 });
      }
      if (p === '/api/test' && req.method === 'POST') {
        const results = await pushAll(env, { title: 'ゴールドRR', body: 'テスト通知です。アラートはこの形で届きます。', tag: 'gold-test' });
        return json({ sent: results.some(r => r === 201 || r === 200), results, note: results.length ? '' : '通知先が登録されていません' });
      }
      if (p === '/api/bars') {
        const interval = url.searchParams.get('interval') || '15min';
        const symbol = url.searchParams.get('symbol') || 'XAU/USD';
        if (!INTERVALS.includes(interval)) return json({ error: '時間足が不正です' }, 400);
        const ttl = interval === '1min' ? 25e3 : interval === '1day' ? 600e3 : 50e3;
        const bars = await cached('bars|' + symbol + '|' + interval, ttl, () => tdSeries(env, { symbol, interval, outputsize: '500' }));
        return json({ symbol, interval, bars });
      }
      if (p === '/api/price') {
        const symbol = url.searchParams.get('symbol') || 'USD/JPY';
        const bars = await cached('price|' + symbol, 3600e3, () => tdSeries(env, { symbol, interval: '1h', outputsize: '1' }));
        return json({ symbol, price: bars.length ? bars[bars.length - 1].c : null });
      }
      if (p === '/api/alerts' && req.method === 'GET') {
        return json({ alerts: (await env.KV.get('gold:alerts', 'json')) || [] });
      }
      if (p === '/api/alerts' && req.method === 'PUT') {
        const { alerts } = await req.json();
        const server = (await env.KV.get('gold:alerts', 'json')) || [];
        const byId = new Map(server.map(a => [a.id, a]));
        // サーバー側で発火済みのものは、アプリから古い状態が来ても発火済みのままにする
        const merged = (alerts || []).slice(0, 50).map(a => {
          const s = byId.get(a.id);
          return s && s.firedAt && !a.firedAt && s.price === a.price ? s : a;
        });
        await env.KV.put('gold:alerts', JSON.stringify(merged));
        return json({ alerts: merged });
      }
      if (p === '/api/check' && req.method === 'POST') return json(await checkAlerts(env, true));
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkAlerts(env, false).catch(() => {}));
  },
};

async function cached(key, ttl, fn) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.v;
  const v = await fn();
  memo.set(key, { at: Date.now(), v });
  return v;
}

function toUnix(dt) {
  const s = dt.length === 10 ? dt + 'T00:00:00Z' : dt.replace(' ', 'T') + 'Z';
  return Math.floor(Date.parse(s) / 1000);
}

async function tdSeries(env, params) {
  if (!env.TD_KEY) throw new Error('TD_KEY(Twelve DataのAPIキー)が設定されていません');
  const u = new URL(TD + '/time_series');
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('timezone', 'UTC');
  u.searchParams.set('apikey', env.TD_KEY);
  const r = await fetch(u.toString());
  const d = await r.json();
  if (d.status === 'error' || !Array.isArray(d.values)) throw new Error('Twelve Data: ' + (d.message || '取得に失敗しました'));
  return d.values
    .map(v => ({ t: toUnix(v.datetime), o: +v.open, h: +v.high, l: +v.low, c: +v.close }))
    .filter(b => Number.isFinite(b.t))
    .sort((a, b) => a.t - b.t);
}

// ゴールドの取引時間(UTC)。土曜・日曜22時前・金曜22時以降は休場としてチェックしない
function marketOpen(d) {
  const day = d.getUTCDay(), h = d.getUTCHours();
  if (day === 6) return false;
  if (day === 0 && h < 22) return false;
  if (day === 5 && h >= 22) return false;
  return true;
}

const fmt = n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function checkAlerts(env, force) {
  if (!force && !marketOpen(new Date())) return { skipped: '休場中' };
  const alerts = (await env.KV.get('gold:alerts', 'json')) || [];
  const active = alerts.filter(a => !a.firedAt);
  if (!active.length) return { skipped: '有効なアラートなし' };
  const bars = await tdSeries(env, { symbol: 'XAU/USD', interval: '1min', outputsize: '6' });
  if (!bars.length) return { skipped: 'データなし' };
  const last = bars[bars.length - 1];
  const now = Date.now();
  const fired = [];
  for (const a of active) {
    const since = Math.floor(a.created / 60000) * 60; // 作成した分の足から
    const rel = bars.filter(b => b.t >= since);
    if (!rel.length) continue;
    const hi = Math.max(...rel.map(b => b.h));
    const lo = Math.min(...rel.map(b => b.l));
    if ((a.dir === 'above' && hi >= a.price) || (a.dir === 'below' && lo <= a.price)) {
      a.firedAt = now;
      a.firedPrice = last.c;
      fired.push(a);
    }
  }
  if (fired.length) {
    await env.KV.put('gold:alerts', JSON.stringify(alerts));
    for (const a of fired) {
      await pushAll(env, {
        title: 'ゴールド ' + fmt(a.price) + (a.dir === 'above' ? ' 上抜け' : ' 下抜け'),
        body: (a.note ? a.note + '\n' : '') + '現在 ' + fmt(a.firedPrice),
        tag: 'gold-' + a.id,
      });
    }
  }
  return { checked: active.length, fired: fired.length, price: last.c };
}

// ---------- Web Push(VAPID + aes128gcm暗号化) ----------
function b64u(buf) {
  let s = '';
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDec(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...arrs) {
  const len = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

async function getVapid(env) {
  let v = await env.KV.get('gold:vapid', 'json');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    v = { jwk, publicKey: b64u(raw) };
    await env.KV.put('gold:vapid', JSON.stringify(v));
  }
  return v;
}

async function vapidAuth(env, endpoint) {
  const v = await getVapid(env);
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64u(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || 'mailto:gold-rr@example.com',
  })));
  const jwk = { ...v.jwk };
  delete jwk.key_ops;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(header + '.' + payload));
  return 'vapid t=' + header + '.' + payload + '.' + b64u(sig) + ', k=' + v.publicKey;
}

async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}

async function encryptPayload(sub, text) {
  const uaPub = b64uDec(sub.keys.p256dh);
  const auth = b64uDec(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, secret, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(enc.encode(text), new Uint8Array([2]))));
  const head = new Uint8Array(21 + asPub.length);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPub.length;
  head.set(asPub, 21);
  return concat(head, ct);
}

async function sendPush(env, sub, data) {
  const body = await encryptPayload(sub, JSON.stringify(data));
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuth(env, sub.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '3600',
      Urgency: 'high',
    },
    body,
  });
  return r.status;
}

async function pushAll(env, data) {
  const subs = (await env.KV.get('gold:subs', 'json')) || [];
  const keep = [];
  const results = [];
  for (const s of subs) {
    let st;
    try { st = await sendPush(env, s, data); } catch (e) { st = String((e && e.message) || e); }
    results.push(st);
    if (st !== 404 && st !== 410) keep.push(s);
  }
  if (keep.length !== subs.length) await env.KV.put('gold:subs', JSON.stringify(keep));
  return results;
}

export const _test = { encryptPayload, vapidAuth, getVapid, checkAlerts, marketOpen, toUnix, b64uDec };

// Vercel Routing Middleware – runs on the server before any file is served.
//
// 1) /vidinis           – vidinė skiltis komandai (Basic Auth: VIDINIS_USER / VIDINIS_PASS).
// 2) /vairuotoju-vadovas – vairuotojų vadovas: vienas bendras slaptažodis, be vartotojo vardo.
//    Aplinkos kintamieji: VADOVAS_PASSWORD (slaptažodis), VADOVAS_SECRET (ilga atsitiktinė eilutė).
//    Neprisijungus neatiduodamas joks failas – nei puslapis, nei nuotraukos, PDF ar video.
//    Jei kintamieji nenustatyti, niekas neįleidžiamas.

export const config = {
  matcher: ['/vidinis', '/vidinis/:path*', '/vairuotoju-vadovas', '/vairuotoju-vadovas/:path*'],
};

export default async function middleware(request) {
  const path = new URL(request.url).pathname;
  if (path.startsWith('/vidinis')) return vidinis(request);
  return vadovas(request, path);
}

// ───────────────────────── /vidinis (Basic Auth) ─────────────────────────
function vidinis(request) {
  const user = process.env.VIDINIS_USER;
  const pass = process.env.VIDINIS_PASS;
  const auth = request.headers.get('authorization') || '';

  if (user && pass && auth.startsWith('Basic ')) {
    let decoded = '';
    try { decoded = atob(auth.slice(6)); } catch { decoded = ''; }
    const i = decoded.indexOf(':');
    if (i > -1 && decoded.slice(0, i) === user && decoded.slice(i + 1) === pass) {
      return; // teisingi duomenys – puslapis rodomas
    }
  }

  return new Response('Reikia prisijungti.', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="AIKETRA vidinis", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

// ─────────────────── /vairuotoju-vadovas (bendras slaptažodis) ───────────────────
const BASE = '/vairuotoju-vadovas';
const LOGIN_PAGE = `${BASE}/prisijungimas.html`;
const LOGIN_POST = `${BASE}/prisijungti`;
const LOGOUT = `${BASE}/atsijungti`;
const COOKIE = 'vv_sess';
const MAX_AGE = 12 * 60 * 60;          // sesija – 12 val.
const LIMIT = 5, WINDOW = 15 * 60;     // 5 klaidingi bandymai per 15 min. iš vieno IP

async function vadovas(request, path) {
  if (path === LOGIN_PAGE) return;                                    // prisijungimo langas – viešas
  if (path === LOGIN_POST && request.method === 'POST') return login(request);
  if (path === LOGOUT) return redirect(LOGIN_PAGE, `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);

  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)vv_sess=([^;]+)/);
  if (await validToken(m && m[1])) return;                            // prisijungęs – failas atiduodamas

  const url = new URL(request.url);
  return redirect(`${LOGIN_PAGE}?next=${encodeURIComponent(url.pathname + url.search)}`);
}

async function login(request) {
  const secret = process.env.VADOVAS_SECRET, pass = process.env.VADOVAS_PASSWORD;
  if (!secret || !pass) return new Response('Vadovo slaptažodis nesukonfigūruotas.', { status: 503 });

  let form;
  try { form = await request.formData(); } catch { form = new FormData(); }
  const next = safeNext(form.get('next'));
  const back = (flag) => `${LOGIN_PAGE}?${flag}=1&next=${encodeURIComponent(next)}`;
  const ip = (request.headers.get('x-real-ip') || request.headers.get('x-forwarded-for') || 'unknown')
    .split(',')[0].trim();

  if (await failures(ip) >= LIMIT) return redirect(back('uzrakinta'));

  // lyginama per maišos reikšmes, kad laikas nepriklausytų nuo slaptažodžio
  const ok = safeEqual(await sha256(String(form.get('password') || '')), await sha256(pass));
  if (!ok) {
    const n = await addFailure(ip);
    await new Promise((r) => setTimeout(r, 700));                    // lėtina spėliojimą
    return redirect(back(n >= LIMIT ? 'uzrakinta' : 'klaida'));
  }

  await clearFailures(ip);
  const exp = Math.floor(Date.now() / 1000) + MAX_AGE;
  const token = `${exp}.${await hmac('vv1.' + exp, secret + '|' + pass)}`;
  return redirect(next, `${COOKIE}=${token}; Path=/; Max-Age=${MAX_AGE}; HttpOnly; Secure; SameSite=Lax`);
}

// Raktas apima slaptažodį, todėl jį pakeitus visos esamos sesijos nustoja galioti.
async function validToken(token) {
  const secret = process.env.VADOVAS_SECRET, pass = process.env.VADOVAS_PASSWORD;
  if (!token || !secret || !pass) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || !(Number(exp) > Date.now() / 1000)) return false;
  return safeEqual(sig, await hmac('vv1.' + exp, secret + '|' + pass));
}

function safeNext(n) {
  // grąžinama tik į vadovo puslapius (jokių nukreipimų į kitas svetaines)
  return typeof n === 'string' && n.startsWith(BASE + '/') && !n.startsWith('//') && n !== LOGIN_PAGE
    ? n : `${BASE}/`;
}

function redirect(location, cookie) {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  if (cookie) headers.set('Set-Cookie', cookie);
  return new Response(null, { status: 303, headers });
}

// ── kriptografija (Web Crypto) ──
const enc = new TextEncoder();
function b64url(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function hmac(msg, key) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
async function sha256(s) { return b64url(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ── bandymų ribojimas ──
// Jei prie projekto prijungtas Upstash Redis / Vercel KV (KV_REST_API_URL + KV_REST_API_TOKEN),
// skaitliukas bendras visiems serveriams. Be jo – tik vieno serverio atmintyje (silpnesnė apsauga).
const mem = new Map();
const kvUrl = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const kvToken = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
async function kv(cmd) {
  const r = await fetch(kvUrl(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${kvToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  return (await r.json()).result;
}
async function failures(ip) {
  if (kvUrl() && kvToken()) return Number(await kv(['GET', `vv:fail:${ip}`])) || 0;
  const e = mem.get(ip);
  return e && e.until > Date.now() ? e.n : 0;
}
async function addFailure(ip) {
  if (kvUrl() && kvToken()) {
    const n = await kv(['INCR', `vv:fail:${ip}`]);
    if (n === 1) await kv(['EXPIRE', `vv:fail:${ip}`, WINDOW]);
    return n;
  }
  const e = mem.get(ip);
  if (e && e.until > Date.now()) return ++e.n;
  mem.set(ip, { n: 1, until: Date.now() + WINDOW * 1000 });
  return 1;
}
async function clearFailures(ip) {
  if (kvUrl() && kvToken()) await kv(['DEL', `vv:fail:${ip}`]);
  else mem.delete(ip);
}

// Cloudflare Worker: вход через Steam (OpenID) + рейтинги игр (маджонг и танчики)
// Переменные: GAME_URL, GAME_ORIGIN, MIN_SECONDS, TOTAL_LEVELS, PROMO_1 ... PROMO_N (wrangler.toml)
// Секреты: SESSION_SECRET (обязательно), STEAM_API_KEY (необязательно, для ника и аватара)
// KV: RATING
// D1: DB — база для прогресса танчиков (монеты, танки, модули и т. д.). Таблицы создаются сами при первом обращении.
//
// TOTAL_LEVELS — сколько всего уровней в игре (по умолчанию 5). Должно совпадать с числом уровней в index.html.
// PROMO_N — промокод за N-й уровень. Если переменной нет или она пустая, за этот уровень награды нет.
// PROMO_N_UNTIL — необязательно: дата окончания промокода ГГГГ-ММ-ДД (например 2026-12-31), действует до конца этого дня по времени UTC+5 (Алматы).
//   После этой даты код не выдаётся и пропадает из списков. Если переменной нет или дата записана неверно, срока нет.
// MIN_SECONDS — минимальное время от начала забега до прохождения каждого уровня, через запятую.
// Сезоны (сброс без удаления данных; меняете значение в панели Cloudflare, и всё начинается с нуля):
//   MJ_SEASON — рейтинги маджонга (прохождения и скорость)
//   TANK_RATING_SEASON — рейтинг танчиков (волны, очки, боссы)
//   TANK_PROGRESS_SEASON — прогресс в танчиках на устройствах игроков (монеты, скины, уровень): игра сбрасывает его при смене значения
//   По умолчанию (если переменная не задана) сезон 1. Допустимы буквы, цифры, «-» и «_», до 20 символов.
//   Промокоды (PROMO_N и отметки «получен») от сезонов не зависят.
// TANK_WAVE_SECONDS — минимум секунд на одну волну в танчиках (по умолчанию 12). Волна N засчитывается не раньше N*этого числа секунд от старта забега.

const enc = new TextEncoder();
const dec = new TextDecoder();
const DAY = 86400000;
// Пути, открытые и забаненному игроку: вход, поддержка и публичные списки. Всё остальное под /api/ закрыто
const PUBLIC_API = new Set(['/api/me', '/api/support', '/api/cosdefs', '/api/leaderboard', '/api/speed', '/api/tanks', '/api/board', '/api/seasons']);

function totalLevels(env) {
  const n = Number(env.TOTAL_LEVELS);
  return Number.isInteger(n) && n > 0 ? n : 5;
}

// Сезон из переменной окружения; неправильное значение заменяется на 1
function season(env, name) {
  const v = String(env[name] === undefined ? '1' : env[name]).trim();
  return /^[A-Za-z0-9_-]{1,20}$/.test(v) ? v : '1';
}
// Префикс ключей в KV с учётом сезона: сезон 1 хранится по-старому (u:ID), остальные как u~2:ID
function pfx(env, name, base) {
  const sn = season(env, name);
  return sn === '1' ? base + ':' : base + '~' + sn + ':';
}

const UNTIL_UTC_OFFSET_H = 5; // конец дня считаем по Алматы (UTC+5); поменяйте, если нужен другой пояс

// Промокод уровня: { code, until: 'ГГГГ-ММ-ДД' | null, exp: мс | null, expired }
function promoInfo(env, level) {
  const code = env['PROMO_' + level] || '';
  const u = String(env['PROMO_' + level + '_UNTIL'] || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(u);
  let exp = null;
  if (m) {
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3] + 1) - UNTIL_UTC_OFFSET_H * 3600000;
    if (!isNaN(t)) exp = t;
  }
  const expired = !!code && exp !== null && Date.now() >= exp;
  return { code: expired ? '' : code, until: exp !== null ? u : null, exp, expired };
}

function b64u(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  const b = atob(s), u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}
const hkey = (secret) =>
  crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

async function sign(obj, secret) {
  const p = b64u(enc.encode(JSON.stringify(obj)));
  const sig = await crypto.subtle.sign('HMAC', await hkey(secret), enc.encode(p));
  return p + '.' + b64u(sig);
}
async function verify(token, secret) {
  if (typeof token !== 'string' || token.indexOf('.') < 0) return null;
  const [p, s] = token.split('.');
  try {
    const ok = await crypto.subtle.verify('HMAC', await hkey(secret), unb64u(s), enc.encode(p));
    if (!ok) return null;
    const o = JSON.parse(dec.decode(unb64u(p)));
    if (o.exp && o.exp < Date.now()) return null;
    return o;
  } catch (e) {
    return null;
  }
}

// ---------- Вход через Steam ----------
const GOOGLE_CLIENT_ID = '596496507839-25cih9a2im0erivlb0en6u0nkq28s5cn.apps.googleusercontent.com';
function steamStart(url) {
  const base = url.origin, lk = url.searchParams.get('lk');
  const p = new URLSearchParams({
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.mode': 'checkid_setup',
    'openid.return_to': base + '/auth/callback' + (lk ? '?lk=' + encodeURIComponent(lk) : ''),
    'openid.realm': base,
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
  });
  return Response.redirect('https://steamcommunity.com/openid/login?' + p, 302);
}

// Профиль Steam (ник, аватар); без ключа или при ошибке возвращает null
async function steamProfile(env, sid) {
  if (!env.STEAM_API_KEY) return null;
  try {
    const r = await fetch('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=' + encodeURIComponent(env.STEAM_API_KEY) + '&steamids=' + sid);
    const j = await r.json();
    const pl = j.response && j.response.players && j.response.players[0];
    return pl ? { n: String(pl.personaname || '').slice(0, 32), a: pl.avatar || '' } : null;
  } catch (e) { return null; }
}

// ---------- Аккаунты: несколько способов входа ведут в один аккаунт ----------
// acc_ident: (способ входа, его номер) -> номер аккаунта. Номер аккаунта — это то, чем подписаны все данные игрока.
// У старых игроков номер аккаунта = Steam ID, поэтому их данные остаются на месте.
async function accOf(env, prov, subj) {
  const r = await env.DB.prepare('SELECT acc FROM acc_ident WHERE prov = ?1 AND subj = ?2').bind(prov, subj).first();
  return r ? r.acc : null;
}
async function accResolve(env, prov, subj) {
  let acc = await accOf(env, prov, subj);
  if (acc) return acc;
  acc = prov === 'steam' ? subj : (prov === 'google' ? 'g' : 'd') + subj;
  await env.DB.prepare('INSERT OR IGNORE INTO acc_ident (prov, subj, acc) VALUES (?1, ?2, ?3)').bind(prov, subj, acc).run();
  return (await accOf(env, prov, subj)) || acc;
}
async function accLinks(env, acc) {
  const rows = (await env.DB.prepare('SELECT prov, subj FROM acc_ident WHERE acc = ?1').bind(acc).all()).results || [];
  const o = {};
  for (const r of rows) o[r.prov] = r.subj;
  return o;
}
// Есть ли у этого Steam ID уже свой аккаунт с данными (чтобы привязка не затёрла чужой прогресс)
async function accHasData(env, id) {
  const q = (sql) => env.DB.prepare(sql).bind(id).first();
  if (await q("SELECT 1 AS x FROM tk_part WHERE sid LIKE '%|' || ?1 LIMIT 1")) return true;
  if (await q("SELECT 1 AS x FROM tk_ledger WHERE sid LIKE '%|' || ?1 LIMIT 1")) return true;
  if (await q('SELECT 1 AS x FROM tk_rate WHERE id = ?1 LIMIT 1')) return true;
  for (const k of [pfx(env, 'MJ_SEASON', 'u') + id, pfx(env, 'MJ_SEASON', 't') + id, 'p:' + id]) if (await env.RATING.get(k)) return true;
  return false;
}
// Ник и аватар аккаунта: если привязан Steam — берём из Steam, иначе от текущего способа входа
async function accProfile(env, acc, n, a) {
  const l = await accLinks(env, acc);
  if (l.steam) { const p = await steamProfile(env, l.steam); if (p && p.n) return p; }
  return { n, a };
}
async function sessionToken(env, acc, n, a) {
  const p = await accProfile(env, acc, n, a), e = await effLook(env, acc, p.n || n, p.a || '');
  return sign({ k: 's', sid: acc, n: e.n, a: e.a || '', exp: Date.now() + 30 * DAY }, env.SESSION_SECRET);
}

// Проверка входа через Google: подпись и данные ID-токена
let gKeys = null, gKeysAt = 0;
async function googleVerify(credential, env) {
  if (typeof credential !== 'string' || credential.split('.').length !== 3) return null;
  const [h, p, sg] = credential.split('.');
  try {
    const head = JSON.parse(dec.decode(unb64u(h)));
    if (head.alg !== 'RS256') return null;
    if (!gKeys || Date.now() - gKeysAt > 3600000 || !gKeys.some((k) => k.kid === head.kid)) {
      const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
      gKeys = (await r.json()).keys || [];
      gKeysAt = Date.now();
    }
    const jwk = gKeys.find((k) => k.kid === head.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64u(sg), enc.encode(h + '.' + p)))) return null;
    const c = JSON.parse(dec.decode(unb64u(p)));
    const aud = env.GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID;
    if (c.aud !== aud || !/^(https:\/\/)?accounts\.google\.com$/.test(c.iss) || !(c.exp * 1000 > Date.now()) || !/^\d{5,30}$/.test(String(c.sub))) return null;
    return { sub: String(c.sub), n: String(c.name || c.given_name || 'Игрок').slice(0, 32), a: typeof c.picture === 'string' && c.picture.startsWith('https://') ? c.picture : '' };
  } catch (e) { return null; }
}

async function steamCallback(url, env) {
  const q = url.searchParams;
  const lkRaw = q.get('lk');
  const fail = (e) => Response.redirect(env.GAME_URL + '#error=' + (e || 'login'), 302);

  if (q.get('openid.mode') !== 'id_res') return fail();
  if (q.get('openid.return_to') !== url.origin + '/auth/callback' + (lkRaw ? '?lk=' + encodeURIComponent(lkRaw) : '')) return fail();
  const m = /^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/.exec(q.get('openid.claimed_id') || '');
  if (!m) return fail();

  // Просим сам Steam подтвердить, что ответ настоящий
  const check = new URLSearchParams(q);
  check.set('openid.mode', 'check_authentication');
  const r = await fetch('https://steamcommunity.com/openid/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: check,
  });
  if (!/is_valid\s*:\s*true/.test(await r.text())) return fail();
  if (!env.DB) return fail();
  await tkTables(env);
  const sid = m[1];

  // Привязка Steam к уже вошедшему аккаунту
  if (lkRaw) {
    const lk = await verify(lkRaw, env.SESSION_SECRET);
    if (!lk || lk.k !== 'l') return fail('link');
    const owner = await accOf(env, 'steam', sid);
    if (owner && owner !== lk.acc) return fail('link_conflict');
    if (!owner) {
      const mine = await accLinks(env, lk.acc);
      if (mine.steam && mine.steam !== sid) return fail('link_other');
      if (sid !== lk.acc && (await accHasData(env, sid))) return fail('link_conflict');
      await env.DB.prepare('INSERT OR IGNORE INTO acc_ident (prov, subj, acc) VALUES (?1, ?2, ?3)').bind('steam', sid, lk.acc).run();
    }
    const tokenL = await sessionToken(env, lk.acc, lk.n || '', lk.a || '');
    return Response.redirect(env.GAME_URL + '#t=' + tokenL + '&linked=steam', 302);
  }

  const acc = await accResolve(env, 'steam', sid);
  const pr = (await steamProfile(env, sid)) || { n: 'Игрок ' + sid.slice(-4), a: '' };
  const token = await sessionToken(env, acc, pr.n, pr.a);
  return Response.redirect(env.GAME_URL + '#t=' + token, 302);
}

// Вход через Google: игрок присылает ID-токен от Google, сервер проверяет и выдаёт свой токен сессии
async function authGoogle(req, env, json) {
  if (!env.DB) return json({ error: 'no_db' }, 503);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  const g = await googleVerify(body.credential, env);
  if (!g) return json({ error: 'bad_google' }, 401);
  await tkTables(env);
  const acc = await accResolve(env, 'google', g.sub);
  return json({ token: await sessionToken(env, acc, g.n, g.a) });
}

// Профиль: какие способы входа привязаны (старым игрокам Steam привязывается автоматически)
async function apiMe(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  await tkTables(env);
  if (/^\d{17}$/.test(s.sid)) await env.DB.prepare('INSERT OR IGNORE INTO acc_ident (prov, subj, acc) VALUES (?1, ?2, ?3)').bind('steam', s.sid, s.sid).run();
  const l = await accLinks(env, s.sid);
  const out = { acc: s.sid, n: s.n, a: s.a, steam: !!l.steam, google: !!l.google, discord: !!l.discord };
  try { // ник и аватар для шапки: свой ник + аватар из набора; при отличии от токена выдаём свежий токен
    const e = await effLook(env, s.sid, s.n, s.a || '');
    out.n = e.n; out.a = e.a;
    if (e.n !== s.n || e.a !== (s.a || '')) out.token = await sign({ k: 's', sid: s.sid, n: e.n, a: e.a || '', exp: s.exp }, env.SESSION_SECRET);
  } catch (e) { /* без украшений */ }
  try { const bm = (await banMap(env))[s.sid]; if (bm) out.ban = bm; } catch (e) { /* без бана */ }
  try { await supTables(env); const sq = await env.DB.prepare('SELECT COUNT(*) AS c FROM sup_tk WHERE acc = ?1 AND st = 2').bind(s.sid).first(); if (sq && sq.c) out.sup = sq.c; } catch (e) { /* без поддержки */ }
  if (botOn(env)) {
    out.bot = true;
    out.beta = !!(await env.DB.prepare('SELECT 1 AS x FROM dc_beta WHERE acc = ?1').bind(s.sid).first());
    const c = await env.DB.prepare('SELECT COUNT(*) AS c FROM dc_beta').first();
    out.left = Math.max(0, betaLimit(env) - Number((c && c.c) || 0));
  }
  return json(out);
}

// Привязка Google к текущему аккаунту
async function apiLinkGoogle(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  const g = await googleVerify(body.credential, env);
  if (!g) return json({ error: 'bad_google' }, 401);
  await tkTables(env);
  const owner = await accOf(env, 'google', g.sub);
  if (owner && owner !== s.sid) return json({ error: 'conflict' }, 409);
  if (!owner) {
    const mine = await accLinks(env, s.sid);
    if (mine.google && mine.google !== g.sub) return json({ error: 'other' }, 409);
    await env.DB.prepare('INSERT OR IGNORE INTO acc_ident (prov, subj, acc) VALUES (?1, ?2, ?3)').bind('google', g.sub, s.sid).run();
  }
  return json({ ok: true });
}

// Начало привязки Steam: возвращает адрес, на который нужно перейти
async function apiLinkStart(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  const lk = await sign({ k: 'l', acc: s.sid, n: s.n, a: s.a, exp: Date.now() + 600000 }, env.SESSION_SECRET);
  return json({ url: new URL(req.url).origin + (body.p === 'discord' ? '/auth/discord?lk=' : '/auth/steam?lk=') + encodeURIComponent(lk) });
}

// ---------- Бот Discord: роль «бета тестер» первым N игрокам, привязавшим Discord и вступившим на сервер ----------
const botOn = (env) => !!(env.DISCORD_BOT_TOKEN && env.DISCORD_GUILD_ID && env.DISCORD_ROLE_BETA && env.DB);
const betaLimit = (env) => parseInt(env.BETA_LIMIT, 10) || 20;
async function dcApi(env, method, path) {
  return fetch('https://discord.com/api/v10' + path, { method, headers: { Authorization: 'Bot ' + env.DISCORD_BOT_TOKEN, 'X-Audit-Log-Reason': 'rust-amigos beta' } });
}
// Возвращает: ok | already | full | not_member | no_discord | off | err
async function grantBeta(env, acc) {
  if (!botOn(env)) return 'off';
  await tkTables(env);
  const did = (await accLinks(env, acc)).discord;
  if (!did) return 'no_discord';
  const gid = env.DISCORD_GUILD_ID, rid = env.DISCORD_ROLE_BETA;
  try {
    const have = await env.DB.prepare('SELECT 1 AS x FROM dc_beta WHERE acc = ?1').bind(acc).first();
    const m = await dcApi(env, 'GET', '/guilds/' + gid + '/members/' + did);
    if (m.status === 404) return 'not_member';
    if (!m.ok) return 'err';
    if (have) { // роль уже заслужена — просто убеждаемся, что она на месте
      const mj = await m.json();
      if (!(mj.roles || []).includes(rid)) await dcApi(env, 'PUT', '/guilds/' + gid + '/members/' + did + '/roles/' + rid);
      return 'already';
    }
    // место занимаем одним атомарным запросом, чтобы не выдать больше лимита
    const ins = await env.DB.prepare('INSERT INTO dc_beta (acc, did, t) SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM dc_beta) < ?4').bind(acc, did, Date.now(), betaLimit(env)).run();
    if (!(ins.meta && ins.meta.changes)) return 'full';
    const p = await dcApi(env, 'PUT', '/guilds/' + gid + '/members/' + did + '/roles/' + rid);
    if (p.status !== 204 && !p.ok) { // роль не выдалась — освобождаем место
      await env.DB.prepare('DELETE FROM dc_beta WHERE acc = ?1').bind(acc).run();
      return 'err';
    }
    return 'ok';
  } catch (e) { return 'err'; }
}
// Роли игрока на Discord-сервере (через бота) для карточки игрока. Кэш: названия ролей 10 мин, роли игрока 5 мин
const dcRawCache = new Map(); // роли участника для уровня доступа (отдельно от dcRoleCache: тот отфильтрован DISCORD_ROLES_SHOW)
const dcRoleIds = (env) => String(env.DISCORD_ADMIN_ROLE || '').split(',').map((x) => x.trim()).filter(Boolean);
async function dcRawRoles(env, acc) { // все роли участника на сервере; null — узнать не удалось
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID || !env.DB) return null;
  try {
    const did = (await accLinks(env, acc)).discord;
    if (!did) return [];
    const hit = dcRawCache.get(did);
    if (hit && Date.now() - hit.t < 300000) return hit.v;
    let v = null;
    const m = await dcApi(env, 'GET', '/guilds/' + env.DISCORD_GUILD_ID + '/members/' + did);
    if (m.status === 404) v = []; // не на сервере — ролей нет
    else if (m.ok) v = ((await m.json()).roles || []).map(String);
    if (!v) { dcRawCache.set(did, { t: Date.now() - 240000, v: null }); return null; } // Discord не ответил: повторим позже, админа молча не понижаем
    dcRawCache.set(did, { t: Date.now(), v });
    if (dcRawCache.size > 500) dcRawCache.clear();
    return v;
  } catch (e) { return null; }
}
const dcRoleCache = new Map();
let dcRoleDefs = null, dcRoleDefsAt = 0;
async function dcRoles(env, acc) { // у результата fail = true, если узнать роли не удалось (тогда ничего отнимать нельзя)
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) { const f = []; f.fail = true; return f; }
  const did = (await accLinks(env, acc)).discord;
  if (!did) return [];
  const hit = dcRoleCache.get(did);
  if (hit && Date.now() - hit.t < 300000) return hit.v;
  let v = [], good = false;
  try {
    if (!dcRoleDefs || Date.now() - dcRoleDefsAt > 600000) {
      const r = await dcApi(env, 'GET', '/guilds/' + env.DISCORD_GUILD_ID + '/roles');
      if (r.ok) { dcRoleDefs = Object.fromEntries((await r.json()).map((x) => [x.id, x])); dcRoleDefsAt = Date.now(); }
    }
    const m = await dcApi(env, 'GET', '/guilds/' + env.DISCORD_GUILD_ID + '/members/' + did);
    if (m.status === 404) good = true; // не на сервере — ролей нет
    if (m.ok && dcRoleDefs) {
      good = true;
      const show = String(env.DISCORD_ROLES_SHOW || '').split(',').map((x) => x.trim()).filter(Boolean); // если задан — показываем только эти роли
      v = ((await m.json()).roles || []).map((i) => dcRoleDefs[i])
        .filter((r) => r && !r.managed && r.id !== env.DISCORD_GUILD_ID && (!show.length || show.includes(r.id)))
        .sort((a, b) => b.position - a.position).slice(0, 20)
        .map((r) => ({ id: r.id, n: String(r.name).slice(0, 30), c: r.color ? '#' + r.color.toString(16).padStart(6, '0') : '#99aab5', i: '' }));
    }
  } catch (e) { /* без ролей */ }
  if (!good) { v.fail = true; dcRoleCache.set(did, { t: Date.now() - 240000, v }); return v; } // при сбое Discord повторяем не чаще раза в минуту
  dcRoleCache.set(did, { t: Date.now(), v });
  if (dcRoleCache.size > 500) dcRoleCache.clear();
  return v;
}
// Выдать/снять роль Discord игроку через бота. Возвращает: ok | no_bot | no_discord | not_member | err
async function dcSetRole(env, acc, rid, add) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return 'no_bot';
  try {
    const did = (await accLinks(env, acc)).discord;
    if (!did) return 'no_discord';
    const r = await dcApi(env, add ? 'PUT' : 'DELETE', '/guilds/' + env.DISCORD_GUILD_ID + '/members/' + did + '/roles/' + rid);
    dcRoleCache.delete(did);
    if (r.status === 404) return 'not_member';
    return r.ok || r.status === 204 ? 'ok' : 'err';
  } catch (e) { return 'err'; }
}
async function apiDiscordRole(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  return json({ r: await grantBeta(env, s.sid) });
}

// ---------- Вход и привязка Discord (OAuth: сервер обменивает код на данные профиля) ----------
async function discordAuth(url, env) {
  const q = url.searchParams, back = (e) => Response.redirect(env.GAME_URL + '#error=' + e, 302);
  if (!env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET) return back('discord_off');
  const redirect = url.origin + '/auth/discord';
  // Шаг 1: отправляем игрока в Discord; состояние подписано, чтобы чужой ответ не подошёл
  if (!q.get('code')) {
    if (q.get('error')) return back('discord');
    const lk = q.get('lk') || '';
    const state = await sign({ k: 'd', lk, exp: Date.now() + 600000 }, env.SESSION_SECRET);
    const p = new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, redirect_uri: redirect, response_type: 'code', scope: 'identify', state });
    return Response.redirect('https://discord.com/oauth2/authorize?' + p, 302);
  }
  // Шаг 2: Discord вернул код — проверяем состояние и получаем профиль
  const st = await verify(q.get('state') || '', env.SESSION_SECRET);
  if (!st || st.k !== 'd') return back('discord');
  if (!env.DB) return back('discord');
  let u;
  try {
    const tr = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET, grant_type: 'authorization_code', code: q.get('code'), redirect_uri: redirect }),
    });
    const tj = await tr.json();
    if (!tj.access_token) return back('discord');
    const ur = await fetch('https://discord.com/api/users/@me', { headers: { Authorization: 'Bearer ' + tj.access_token } });
    u = await ur.json();
  } catch (e) { return back('discord'); }
  if (!u || !/^\d{5,30}$/.test(String(u.id))) return back('discord');
  const did = String(u.id), n = String(u.global_name || u.username || 'Игрок').slice(0, 32);
  const a = u.avatar ? 'https://cdn.discordapp.com/avatars/' + did + '/' + u.avatar + '.png?size=64' : '';
  await tkTables(env);

  if (st.lk) { // привязка Discord к уже вошедшему аккаунту
    const lk = await verify(st.lk, env.SESSION_SECRET);
    if (!lk || lk.k !== 'l') return back('dlink');
    const owner = await accOf(env, 'discord', did);
    if (owner && owner !== lk.acc) return back('dlink_conflict');
    if (!owner) {
      const mine = await accLinks(env, lk.acc);
      if (mine.discord && mine.discord !== did) return back('dlink_other');
      await env.DB.prepare('INSERT OR IGNORE INTO acc_ident (prov, subj, acc) VALUES (?1, ?2, ?3)').bind('discord', did, lk.acc).run();
    }
    const gr = await grantBeta(env, lk.acc);
    return Response.redirect(env.GAME_URL + '#t=' + (await sessionToken(env, lk.acc, lk.n || '', lk.a || '')) + '&linked=discord' + (gr === 'ok' ? '&role=1' : ''), 302);
  }
  const acc = await accResolve(env, 'discord', did);
  await grantBeta(env, acc);
  return Response.redirect(env.GAME_URL + '#t=' + (await sessionToken(env, acc, n, a)), 302);
}

// ---------- API ----------
async function session(req, env) {
  const h = req.headers.get('Authorization') || '';
  const p = await verify(h.startsWith('Bearer ') ? h.slice(7) : '', env.SESSION_SECRET);
  return p && p.k === 's' ? p : null;
}

// Игра сообщает о начале забега: сервер запоминает время старта
async function apiStart(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  const g = body.game === 'tk' ? 'tk' : 'mj'; // mj — маджонг (по умолчанию), tk — танчики
  const live = tkLiveId(body.live);
  if (g === 'tk' && live) { // точка входа в бой: пишем «танк в бою»; без базы игра не блокируется
    try {
      if (env.DB) {
        await tkTables(env);
        const tank = String(body.tank || 'l1').slice(0, 16); // в строку блокировки идут только короткий id танка…
        const wave = Math.max(0, Math.min(500, Math.trunc(Number(body.wave)) || 0)); // …и номер волны в тех же пределах, что и отчёт
        const busy = await tkLiveTake(env, s.sid, live, tank, wave);
        if (busy) return json({ error: 'busy', tank: busy.tank, wave: busy.wave, until: busy.until }, 409);
      }
    } catch (e) { /* база недоступна — не мешаем играть */ }
  }
  const run = await sign(
    { k: 'r', g, sid: s.sid, id: crypto.randomUUID(), t: Date.now(), exp: Date.now() + 6 * 3600000 },
    env.SESSION_SECRET
  );
  return json({ run });
}

// Уровень засчитывается по порядку и не раньше минимального времени от начала забега.
// За уровень игрок получает общий промокод (один раз, пока вы не смените код).
async function apiComplete(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  const total = totalLevels(env);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  const level = Number(body.level);
  if (!Number.isInteger(level) || level < 1 || level > total) return json({ error: 'bad_level' }, 400);
  const r = await verify(body.run, env.SESSION_SECRET);
  if (!r || r.k !== 'r' || r.sid !== s.sid || (r.g && r.g !== 'mj')) return json({ error: 'bad_run' }, 400);

  const mins = String(env.MIN_SECONDS || '25,70,120,180,240').split(',').map(Number);
  if (Date.now() - r.t < (mins[level - 1] || 0) * 1000) return json({ error: 'too_fast' }, 400);

  const runKey = 'run:' + r.id;
  const progress = Number(await env.RATING.get(runKey)) || 0;
  if (level <= progress) return json({ error: 'already_counted' }, 400);
  if (level !== progress + 1) return json({ error: 'bad_run' }, 400);
  await env.RATING.put(runKey, String(level), { expirationTtl: 25200 });

  const pi = promoInfo(env, level);
  const code = pi.code;
  let received = false;
  if (code) {
    const pk = 'p:' + s.sid;
    let rec = {};
    try { rec = JSON.parse((await env.RATING.get(pk)) || '{}'); } catch (e) { /* пусто */ }
    received = rec[level] === code;
    if (!received) {
      rec[level] = code;
      await env.RATING.put(pk, JSON.stringify(rec));
    }
  }
  const out = { level, code: code || null, received, until: code ? pi.until : null, exp: code ? pi.exp : null, expired: pi.expired };

  // Последний уровень — полное прохождение, идёт в рейтинг
  if (level === total) {
    const key = pfx(env, 'MJ_SEASON', 'u') + s.sid;
    const count = (Number(await env.RATING.get(key)) || 0) + 1;
    await env.RATING.put(key, String(count), { metadata: { n: s.n, a: s.a, c: count } });
    out.count = count;

    // Рейтинг скорости: время от начала забега (старт засчитывает сервер) до последнего уровня.
    // Храним лучшее время игрока.
    const ms = Date.now() - r.t;
    const tk = pfx(env, 'MJ_SEASON', 't') + s.sid;
    const prev = Number(await env.RATING.get(tk)) || 0;
    out.time = ms;
    if (!prev || ms < prev) {
      await env.RATING.put(tk, String(ms), { metadata: { n: s.n, a: s.a, ms } });
      out.best = ms;
      out.record = true;
    } else {
      out.best = prev;
      out.record = false;
    }
    await kvDrop(env, ['mjboard']); // счётчик прохождений вырос всегда: таблица прохождений пересчитается сразу
    if (out.record) await kvDrop(env, ['mjspeed']); // скорость пересчитываем, только если время улучшилось
    await kvDrop(env, ['board']); // общая вкладка рейтинга: прохождений стало больше
  }
  return json(out);
}

// Танчики: игра сообщает, сколько волн пройдено, сколько очков набрано и сколько боссов убито в этом забеге.
// Хранится: лучший результат по волнам и очкам; боссы суммируются за всё время (каждый забег засчитывается один раз).
// По классам танков (l — лёгкие, m — средние, h — тяжёлые): лучшая волна и число убитых врагов; для общего рекорда волн запоминается танк.
// Защита: волна N не раньше N*TANK_WAVE_SECONDS от старта забега; очки не больше, чем можно набрать за эти волны;
// боссов не больше, чем было на этих волнах (босс выходит на каждой 5-й волне).
// Предельные очки за волны от from до to: на глубоких волнах враги сильнее (ступень до 10) и каждый стоит больше очков
function scoreCap(from, to) {
  let sum = 0;
  for (let k = from; k <= to; k++) {
    const t = Math.min(10, 1 + Math.floor((k - 1) / 10) + 4), m = 1 + 0.5 * (t - 1); // ступень врага для самого тяжёлого класса
    sum += Math.min(3 + 2 * k, 24) * 350 * m + (k % 5 === 0 ? 1000 * m : 0);
  }
  return Math.round(sum * 1.5);
}
const KX_TYPES = ['s', 'Q', 'n', 'M', 'h', 'Z', 'R', 'K', 'e']; // типы врагов для достижений: e — элита (мини-босс)
const kxParse = (v) => { const o = {}; try { const j = JSON.parse(v || '{}'); for (const t of KX_TYPES) { const n = Math.floor(Number(j[t])); if (n > 0) o[t] = n; } } catch (e) { /* пусто */ } return o; };
async function apiTank(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  const wave = Number(body.wave), score = Number(body.score);
  const bosses = body.bosses === undefined ? 0 : Number(body.bosses);
  const cls = body.cls === 'm' || body.cls === 'h' ? body.cls : 'l';
  const kills = body.kills === undefined ? 0 : Number(body.kills);
  const tn = typeof body.tn === 'string' ? body.tn.replace(/[^\p{L}\p{N} \-.]/gu, '').slice(0, 24) : '';
  if (!Number.isInteger(kills) || kills < 0) return json({ error: 'bad_data' }, 400);
  const kt = kxParse(JSON.stringify(body.kt && typeof body.kt === 'object' ? body.kt : {})); // убито за забег по типам (нарастающим итогом)
  let ktSum = 0;
  for (const t of KX_TYPES) { if (t !== 'e') ktSum += kt[t] || 0; if ((kt[t] || 0) > kills) return json({ error: 'bad_data' }, 400); }
  if (ktSum > kills) return json({ error: 'bad_data' }, 400);
  if (!Number.isInteger(wave) || wave < 0 || wave > 500 || !Number.isInteger(score) || score < 0 || !Number.isInteger(bosses) || bosses < 0) return json({ error: 'bad_data' }, 400);
  const r = await verify(body.run, env.SESSION_SECRET);
  if (!r || r.k !== 'r' || r.g !== 'tk' || r.sid !== s.sid) return json({ error: 'bad_run' }, 400);

  if (!env.DB) return json({ error: 'no_db' }, 503);
  await tkTables(env);
  const DB = env.DB, ss = season(env, 'TANK_RATING_SEASON');
  // Забег может начаться не с первой волны (открытые волны хранятся в облачном сохранении игрока): from — волна старта
  const from = body.from === undefined ? 1 : Number(body.from);
  if (!Number.isInteger(from) || from < 1 || from > wave + 1) return json({ error: 'bad_data' }, 400);
  const row = (await DB.prepare('SELECT * FROM tk_rate WHERE ss = ?1 AND id = ?2').bind(ss, s.sid).first()) || {};
  const cw = { l: row.wl || 0, m: row.wm || 0, h: row.wh || 0 }, ck = { l: row.kl || 0, m: row.km || 0, h: row.kh || 0 }, ct = { l: row.tl || '', m: row.tm || '', h: row.th || '' };
  let open = cw[cls];
  try {
    const pr = await DB.prepare('SELECT v FROM tk_part WHERE sid = ?1 AND k = ?2').bind(season(env, 'TANK_PROGRESS_SEASON') + '|' + s.sid, 'waves').first();
    if (pr) open = Math.max(open, Number((JSON.parse(pr.v).mw || {})[cls]) || 0);
  } catch (e) { /* нет сохранения — только рекорд рейтинга */ }
  if (from > open + 1) return json({ error: 'bad_start' }, 400);
  const cleared = Math.max(0, wave - (from - 1)); // волн пройдено в этом забеге
  const per = Number(env.TANK_WAVE_SECONDS);
  const sec = env.TANK_WAVE_SECONDS !== undefined && env.TANK_WAVE_SECONDS !== '' && per >= 0 ? per : 12;
  if (Date.now() - r.t < cleared * sec * 1000) return json({ error: 'too_fast' }, 400);
  const W = cleared + 1; // очки и боссы могут относиться к уже начатой волне
  if (score > Math.max(600 * W * (W + 4) + 2000 * W, scoreCap(from, wave + 1))) return json({ error: 'bad_score' }, 400); // запас: средние и тяжёлые классы встречают более сильных врагов
  if (kills > 80 * W + 80) return json({ error: 'bad_kills' }, 400);
  if (bosses > Math.floor((wave + 1) / 5) - Math.floor((from - 1) / 5)) return json({ error: 'bad_bosses' }, 400);
  // Отчёт прошёл проверки: продлеваем «танк в бою» и уточняем волну — отклонённый отчёт блокировку не трогает
  const live = tkLiveId(body.live);
  if (live) { try { await DB.prepare('UPDATE tk_live SET wave = ?3, t = ?4 WHERE ss = ?1 AND live = ?2').bind(tkLiveSid(env, s.sid), live, wave, Date.now()).run(); } catch (e) { /* блокировка не должна ломать зачёт */ } }

  // Что по этому забегу уже учтено (боссы и убитые враги засчитываются только приростом)
  const seen = (await DB.prepare('SELECT bosses, kills, kx FROM tk_run WHERE id = ?1').bind(r.id).first()) || { bosses: 0, kills: 0, kx: null };
  const gained = Math.max(0, bosses - seen.bosses), gk = Math.max(0, kills - seen.kills);
  try { // прогресс ежедневных заданий: по забегу берётся максимум, за день суммируется
    await dqTables(env);
    await DB.prepare('INSERT INTO tk_dq_run (sid, day, run, w, k, b) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(sid, day, run) DO UPDATE SET w = MAX(w, excluded.w), k = MAX(k, excluded.k), b = MAX(b, excluded.b)').bind(s.sid, bossDay(), r.id, cleared, kills, bosses).run();
  } catch (e) { /* задания не должны ломать рейтинг */ }
  const seenKx = kxParse(seen.kx), allKx = kxParse(row.kx), keepKx = Object.assign({}, seenKx);
  for (const t of KX_TYPES) { const g = Math.max(0, (kt[t] || 0) - (seenKx[t] || 0)); if (g > 0) { allKx[t] = (allKx[t] || 0) + g; keepKx[t] = kt[t]; } }
  const kxNew = JSON.stringify(allKx), kxRun = JSON.stringify(keepKx), kxGain = kxNew !== JSON.stringify(kxParse(row.kx));
  const oldW = Math.max(cw.l, cw.m, cw.h), oldS = row.s || 0;
  const newCw = Math.max(cw[cls], wave), nw = Math.max(oldW, newCw), ns = Math.max(oldS, score), nb = (row.b || 0) + gained;
  const record = newCw > cw[cls] || ns > oldS || gained > 0;
  const newW = newCw > cw[cls], newS = ns > oldS, newB = gained > 0; // что именно стало рекордом — только эти списки и нужно пересчитать
  const fin = body.fin === 1 || body.fin === true;
  if (record || kxGain || (fin && gk > 0)) {
    if (newCw > cw[cls] || !ct[cls]) ct[cls] = tn; // танк, на котором поставлен рекорд класса
    cw[cls] = newCw; ck[cls] += gk;
    await DB.batch([
      DB.prepare('INSERT INTO tk_run (id, bosses, kills, t, kx) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(id) DO UPDATE SET bosses = MAX(bosses, excluded.bosses), kills = MAX(kills, excluded.kills), kx = excluded.kx').bind(r.id, bosses, kills, Date.now(), kxRun),
      DB.prepare('INSERT INTO tk_rate (ss, id, n, a, s, b, wl, wm, wh, kl, km, kh, tl, tm, th, kx) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16) ON CONFLICT(ss, id) DO UPDATE SET kx=excluded.kx, n=excluded.n, a=excluded.a, s=excluded.s, b=excluded.b, wl=excluded.wl, wm=excluded.wm, wh=excluded.wh, kl=excluded.kl, km=excluded.km, kh=excluded.kh, tl=excluded.tl, tm=excluded.tm, th=excluded.th')
        .bind(ss, s.sid, s.n || '', s.a || '', ns, nb, cw.l, cw.m, cw.h, ck.l, ck.m, ck.h, ct.l, ct.m, ct.h, kxNew),
    ]);
    if (newW) await kvDrop(env, ['tanks:wave']); // рейтинг покажет рекорд сразу, а не после кэша
    if (newS) await kvDrop(env, ['tanks:score']);
    if (newB) await kvDrop(env, ['tanks:boss']);
    if (newW || newS || newB) await kvDrop(env, ['board']); // общая вкладка рейтинга
    if (Math.random() < 0.02) await DB.prepare('DELETE FROM tk_run WHERE t < ?1').bind(Date.now() - 25200000).run();
  }
  return json({ wave, score, bosses, kills, best: { w: nw, s: ns, b: nb }, record });
}

// ===== Прогресс танчиков в облаке (D1) =====
// Монеты — журнал операций (tk_ledger): сервер складывает суммы, повтор той же операции не засчитывается второй раз.
// Остальное — независимые разделы (tk_part) со своими версиями: tanks, xp, mods, skills, ammo, waves.
// Запись раздела принимается, только если игра знает его актуальную версию; иначе сервер возвращает свою и не перезаписывает.
// Для tanks (открытые танки объединяются) и waves (рекорды берутся по максимуму) устаревшая запись сливается, а не отбрасывается.
const TK_PARTS = ['tanks', 'xp', 'mods', 'skills', 'ammo', 'waves'];
async function tkTables(env) { await dbEnsure(env); } // таблицы и колонки создаются в одном месте — dbEnsure в конце файла
// ===== «Танк в бою»: одна живая запись на аккаунт =====
// Вход в бой пишет строку на 15:30. Конец боя, смерть и выход снимают её тем же запросом сохранения (/api/tkp с end:1).
// Пока запись жива, второй бой с этого аккаунта не начинается — ни во второй вкладке, ни на другом устройстве.
// Блокировка на аккаунт, а не на танк: боезапас, опыт и «разбит» лежат в одной части на все танки и перетёрлись бы при двух боях.
const TK_LIVE_MS = 75000; // вкладка с боем на экране: бьётся раз в 25 с, значит закрытая или упавшая освободит танк примерно через минуту
const TK_PARK_MS = 930000; // вкладка ушла в фон или телефон уснул: сердце не бьётся, держим танк как раньше — 15:30, чтобы сон не отдал бой другому устройству
const tkLiveId = v => (typeof v === 'string' ? v.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) : '');
const tkLiveSid = (env, sid) => season(env, 'TANK_PROGRESS_SEASON') + '|' + sid;
async function tkLiveTake(env, sid, live, tank, wave) {
  const now = Date.now(), ss = tkLiveSid(env, sid);
  const r = await env.DB.prepare('INSERT INTO tk_live (ss, live, tank, wave, t, hold) VALUES (?1, ?2, ?3, ?4, ?5, 0) ON CONFLICT(ss) DO UPDATE SET live = excluded.live, tank = excluded.tank, wave = excluded.wave, t = excluded.t, hold = 0 WHERE tk_live.live = excluded.live OR tk_live.t + CASE WHEN tk_live.hold = 1 THEN ?6 ELSE ?7 END < ?8').bind(ss, live, tank || '', wave || 0, now, TK_PARK_MS, TK_LIVE_MS, now).run();
  if (r.meta && r.meta.changes) return null; // заняли сами или прежняя блокировка протухла
  const row = await env.DB.prepare('SELECT live, tank, wave, t, hold FROM tk_live WHERE ss = ?1').bind(ss).first();
  const win = row && row.hold ? TK_PARK_MS : TK_LIVE_MS;
  if (!row || row.live === live || row.t + win < now) return null; // протухла между запросами — не блокируем
  return { tank: row.tank || '', wave: row.wave || 0, until: row.t + win };
}
function tkMerge(k, cur, inc) {
  const out = Object.assign({}, cur);
  if (k === 'tanks') {
    const a = Array.isArray(cur.tk) ? cur.tk : [], b = Array.isArray(inc.tk) ? inc.tk : [];
    out.tk = [...new Set([...a, ...b])];
    if (inc.tank) out.tank = inc.tank;
    out.lt = Object.assign({}, cur.lt, inc.lt);
  } else if (k === 'waves') {
    for (const f of ['mw', 'kl']) {
      const o = Object.assign({}, cur[f]);
      for (const c of ['l', 'm', 'h']) o[c] = Math.max(Number(cur[f] && cur[f][c]) || 0, Number(inc[f] && inc[f][c]) || 0);
      out[f] = o;
    }
  } else return cur;
  return out;
}
// ===== Скины: цена и валюта у каждого танка свои (ключи k<скин>p/c/o в правках танка). Покупка за кристаллы идёт через сервер =====
const SKIN_P = { d: 50, n: 120, b: 200, v: 300 };
function skinInfo(ts, tank, k) { // цена, валюта и «скрыт» скина танка; null — такого скина у танка нет. Базовые: d n b v, остальные созданы админом (sd:<танк>)
  const rec = (ts['sd:' + tank] || {})[k] || null, o = ts[tank] || {}, tier = parseInt(String(tank).slice(1)) || 1, base = SKIN_P[k] !== undefined ? SKIN_P[k] : 100;
  if (SKIN_P[k] === undefined && !rec) return null;
  const pick = (f, lg) => (rec && rec[f] !== undefined ? rec[f] : o['k' + k + lg]);
  return { p: pick('p', 'p') !== undefined ? pick('p', 'p') : Math.round(base * (1 + 0.3 * (tier - 1))), gem: pick('g', 'c') === 1, off: pick('o', 'o') === 1 };
}
async function apiTkSkin(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  let b = {};
  try { b = await req.json(); } catch (e) { /* пусто */ }
  const tank = String(b.tank || ''), k = String(b.skin || '');
  if (!/^[lmh]\d{1,2}[a-z]?$/.test(tank) || !/^[a-z][a-z0-9]{0,5}$/.test(k) || k === 'g') return json({ error: 'bad_data' }, 400);
  await tkTables(env); await invTables(env);
  const c = skinInfo(await tsAll(env), tank, k);
  if (!c) return json({ error: 'bad_data' }, 400);
  if (c.off) return json({ error: 'off' }, 400);
  if (!c.gem) return json({ error: 'not_gem' }, 400);
  if (!(await ownedTank(env, s, tank))) return json({ error: 'not_owned' }, 400);
  const sidp = season(env, 'TANK_PROGRESS_SEASON') + '|' + s.sid;
  const row = await env.DB.prepare('SELECT rev, v FROM tk_part WHERE sid = ?1 AND k = ?2').bind(sidp, 'skills').first();
  let v = {};
  try { v = row ? JSON.parse(row.v) : {}; } catch (e) { v = {}; }
  const sks = v.sks && typeof v.sks === 'object' ? v.sks : {}, o = sks[tank] && Array.isArray(sks[tank].own) ? sks[tank] : { own: [], sel: 'g' };
  if (o.own.includes(k)) return json({ error: 'owned' }, 400);
  if (c.p > 0 && !(await invSpend(env, s.sid, 'skin:' + tank + k + ':' + crypto.randomUUID().slice(0, 8), 'gem', c.p))) return json({ error: 'no_gems', need: c.p, items: await invBal(env, s.sid) }, 400);
  o.own.push(k); o.sel = k; sks[tank] = o; v.sks = sks;
  const vs = JSON.stringify(v);
  let rev = 1;
  if (row) { rev = row.rev + 1; await env.DB.prepare('UPDATE tk_part SET rev = ?3, v = ?4 WHERE sid = ?1 AND k = ?2').bind(sidp, 'skills', rev, vs).run(); }
  else await env.DB.prepare('INSERT INTO tk_part (sid, k, rev, v) VALUES (?1, ?2, 1, ?3)').bind(sidp, 'skills', vs).run();
  return json({ ok: true, part: { rev, v }, items: await invBal(env, s.sid) });
}
// Скины за кристаллы клиент сам себе выдать не может: лишнее из присланного сохранения убирается
async function skinGuard(env, cur, inc) {
  if (!inc.sks || typeof inc.sks !== 'object') return inc;
  const ts = await tsAll(env), have = (cur && cur.sks) || {};
  for (const tank of Object.keys(inc.sks)) {
    const x = inc.sks[tank];
    if (!x || !Array.isArray(x.own)) continue;
    const old = (have[tank] && Array.isArray(have[tank].own)) ? have[tank].own : [];
    x.own = x.own.filter((k) => { if (old.includes(k)) return true; const ci = skinInfo(ts, tank, k); return !!ci && !ci.gem; }); // неизвестный или донатный скин без покупки убирается
    if (x.sel && x.sel !== 'g' && !x.own.includes(x.sel)) x.sel = 'g';
  }
  return inc;
}
async function apiTkp(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  const ops = Array.isArray(body.ops) ? body.ops.slice(0, 20) : [], parts = Array.isArray(body.parts) ? body.parts.slice(0, 10) : [];
  await tkTables(env);
  const DB = env.DB, sid = season(env, 'TANK_PROGRESS_SEASON') + '|' + s.sid;
  const live = tkLiveId(body.live), ended = body.end === 1 || body.end === true; // выход из боя: снимаем блокировку и сообщаем, свободен ли танк
  if (live && ended) { try { await DB.prepare('DELETE FROM tk_live WHERE ss = ?1 AND live = ?2').bind(sid, live).run(); } catch (e) { /* пусто */ } }
  if (live && !ended && (body.beat === 1 || body.beat === true || body.park === 1 || body.park === true)) { // удар сердца: вкладка жива; park — ушла в фон, держим дольше; чужая строка не совпадёт по live
    const hold = body.park === 1 || body.park === true ? 1 : 0;
    let mine; // 1 — строка наша, 0 — её забрало другое устройство; при сбое базы поля нет, и клиент бой не прерывает
    try { const r = await DB.prepare('UPDATE tk_live SET t = ?3, hold = ?4 WHERE ss = ?1 AND live = ?2').bind(sid, live, Date.now(), hold).run(); const ch = r && r.meta && r.meta.changes; if (typeof ch === 'number') mine = ch > 0 ? 1 : 0; } catch (e) { /* без базы блокировки и нет */ }
    return json(mine === undefined ? { ok: true } : { ok: true, mine }, 200, { 'Cache-Control': 'no-store' }); // дешёвое событие: ни журнала, ни разделов
  }
  const cnt = await DB.prepare('SELECT (SELECT COUNT(*) FROM tk_part WHERE sid = ?1) AS b').bind(sid).first(), led = await DB.prepare('SELECT COUNT(*) AS a, COALESCE(SUM(d), 0) AS s FROM tk_ledger WHERE sid = ?1').bind(sid).first(); // один проход по журналу вместо двух
  cnt.a = led.a;
  let ep = 0;
  try { await supTables(env); const er = await DB.prepare('SELECT ep FROM sup_ep WHERE acc = ?1').bind(s.sid).first(); ep = (er && er.ep) || 0; } catch (e) { /* без эпохи */ }
  if (body.ep !== undefined && !body.load && Number(body.ep) !== ep) return json({ stale: true, ep, bal: 0, empty: false, rejected: [], parts: {} }); // данные игрока сбросили в админке: старое сохранение не принимаем, игра перезагрузит прогресс
  const empty = !cnt.a && !cnt.b;
  let bal = Number(led.s) || 0;
  // Свёртка журнала: операции старше 3 часов складываются в одну итоговую строку 'snap' (баланс не меняется)
  if (cnt.a > 25) await ledCompact(env, sid);
  const rejected = [];
  for (const o of ops) {
    const d = Number(o && o.d);
    if (!o || typeof o.op !== 'string' || o.op.length < 6 || o.op.length > 64 || !Number.isInteger(d) || Math.abs(d) > 10000000) { if (o && typeof o.op === 'string') rejected.push(o.op); continue; }
    if (d < 0 && bal + d < 0) { rejected.push(o.op); continue; } // потратить больше, чем есть, нельзя
    const r = await DB.prepare('INSERT OR IGNORE INTO tk_ledger (sid, op, d, t) VALUES (?1, ?2, ?3, ?4)').bind(sid, o.op, d, Date.now()).run();
    if (r.meta && r.meta.changes) bal += d;
  }
  const res = {};
  for (const p of parts) {
    const k = p && p.k;
    if (!TK_PARTS.includes(k) || !p.v || typeof p.v !== 'object') continue;
    if (k === 'skills') { let sc = {}; try { const cr = await DB.prepare('SELECT v FROM tk_part WHERE sid = ?1 AND k = ?2').bind(sid, k).first(); sc = cr ? JSON.parse(cr.v) : {}; } catch (e) { sc = {}; } p.v = await skinGuard(env, sc, p.v); }
    const vs = JSON.stringify(p.v);
    if (vs.length > 30000) continue;
    const base = Number(p.base) || 0;
    let row = await DB.prepare('SELECT rev, v FROM tk_part WHERE sid = ?1 AND k = ?2').bind(sid, k).first();
    if (!row) {
      const r = await DB.prepare('INSERT OR IGNORE INTO tk_part (sid, k, rev, v) VALUES (?1, ?2, 1, ?3)').bind(sid, k, vs).run();
      if (r.meta && r.meta.changes) { res[k] = { rev: 1 }; continue; }
      row = await DB.prepare('SELECT rev, v FROM tk_part WHERE sid = ?1 AND k = ?2').bind(sid, k).first();
    }
    if (row.rev === base) {
      const r = await DB.prepare('UPDATE tk_part SET rev = rev + 1, v = ?3 WHERE sid = ?1 AND k = ?2 AND rev = ?4').bind(sid, k, vs, base).run();
      if (r.meta && r.meta.changes) { res[k] = { rev: base + 1 }; continue; }
      row = await DB.prepare('SELECT rev, v FROM tk_part WHERE sid = ?1 AND k = ?2').bind(sid, k).first();
    }
    // версия устарела: сливаем, где это безопасно, иначе оставляем серверную и возвращаем её игре
    let cur = {};
    try { cur = JSON.parse(row.v); } catch (e) { /* пусто */ }
    const merged = tkMerge(k, cur, p.v);
    if (JSON.stringify(merged) !== JSON.stringify(cur)) {
      const r = await DB.prepare('UPDATE tk_part SET rev = rev + 1, v = ?3 WHERE sid = ?1 AND k = ?2 AND rev = ?4').bind(sid, k, JSON.stringify(merged), row.rev).run();
      if (r.meta && r.meta.changes) { res[k] = { rev: row.rev + 1, v: merged }; continue; }
      row = await DB.prepare('SELECT rev, v FROM tk_part WHERE sid = ?1 AND k = ?2').bind(sid, k).first();
      try { cur = JSON.parse(row.v); } catch (e) { cur = {}; }
      res[k] = { rev: row.rev, v: cur };
    } else res[k] = { rev: row.rev, v: cur };
  }
  const out = { bal, empty, rejected, parts: res, ep };
  if (body.load || ended) { // состояние «танк в бою» для меню: свой бой не показываем; на обычном сохранении лишнего запроса нет
    let lv = null;
    try {
      const row = await DB.prepare('SELECT live, tank, wave, t, hold FROM tk_live WHERE ss = ?1').bind(sid).first();
      const win = row && row.hold ? TK_PARK_MS : TK_LIVE_MS; // спящая вкладка держит танк до 15:30, живая — минуту
      if (row && row.t + win > Date.now() && row.live !== live) lv = { tank: row.tank || '', wave: row.wave || 0, until: row.t + win };
    } catch (e) { /* таблицы нет — считаем, что боя нет */ }
    out.live = lv;
  }
  if (body.load && Math.random() < 0.02) { try { await DB.prepare('DELETE FROM tk_live WHERE t < ?1').bind(Date.now() - 604800000).run(); } catch (e) { /* пусто */ } } // старые строки чистим тем же редким проходом, что и tk_run
  if (body.load) {
    out.all = {};
    const l = await DB.prepare('SELECT k, rev, v FROM tk_part WHERE sid = ?1').bind(sid).all();
    for (const r of l.results || []) { try { out.all[r.k] = { rev: r.rev, v: JSON.parse(r.v) }; } catch (e) { /* пусто */ } }
  }
  return json(out);
}

// ===== Достижения и титулы Танчиков =====
// Условия считает сервер по рекордам рейтинга (tk_rate), поэтому подделать их с клиента нельзя. Награда выдаётся один раз: запись о выданных лежит в tk_part (sid|ach), коины идут в журнал, кристаллы в инвентарь.
// Поля: id, титул, условие (s: w — волны, m — волны на самом слабом классе, b — боссы, k — убийства, s — очки), монеты, кристаллы, предметы. Пороги должны совпадать с ACH в tanki.html
// Стандартный список достижений: [id, название (оно же титул), описание, счётчик, порог, монеты, кристаллы, предметы]. Админка может переопределить его (таблица tk_achdef → config.json, ключ ach)
const ACH_DEF = [['w5','Первый бой','Дойти до 5 волны','w',5,100,0,{repair:1}],
 ['xs100','Сбиватель','Уничтожить 100 врагов типа «Лёгкий быстрый»','xs',100,100,0,{repair:1}],
 ['xQ50','Тушитель','Уничтожить 50 врагов типа «Очередник»','xQ',50,100,0,{repair:1}],
 ['xn50','Ломатель','Уничтожить 50 врагов типа «Средний»','xn',50,100,0,{repair:1}],
 ['w10','Новобранец','Дойти до 10 волны','w',10,200,0,{repair:2}],
 ['k100','Боец','Уничтожить 100 танков','k',100,200,0,{repair:1}],
 ['w15','Закалённый','Дойти до 15 волны','w',15,250,0,{repair:2,shield:1}],
 ['s100k','Разгон','Набрать 100 000 очков за бой','s',100000,250,0,{repair:2,shield:1}],
 ['xM25','Сапёр','Уничтожить 25 врагов типа «Минёр»','xM',25,250,0,{repair:2,shield:1}],
 ['xh25','Крушитель','Уничтожить 25 врагов типа «Тяжёлый»','xh',25,250,0,{repair:2,shield:1}],
 ['xK25','Перехватчик','Уничтожить 25 врагов типа «Камикадзе»','xK',25,250,0,{repair:2,shield:1}],
 ['xZ10','Контрснайпер','Уничтожить 10 врагов типа «Снайпер»','xZ',10,250,0,{repair:2,shield:1}],
 ['xR10','Срыв ремонта','Уничтожить 10 врагов типа «Ремонтник»','xR',10,250,0,{repair:2,shield:1}],
 ['xe1','Первая элита','Уничтожить элитного врага (мини-босса)','xe',1,250,0,{repair:2,shield:1}],
 ['b1','Охотник на боссов','Убить босса','b',1,300,0,{shield:2,repair:1}],
 ['w20','Прорыв','Дойти до 20 волны','w',20,500,3,{repair:2,aim:1}],
 ['k500','Рубака','Уничтожить 500 танков','k',500,500,3,{repair:2,aim:1}],
 ['m10','Три в одном','Дойти до 10 волны на лёгком, среднем и тяжёлом классах','m',10,500,3,{repair:2,aim:1}],
 ['xs500','Гроза быстрых','Уничтожить 500 врагов типа «Лёгкий быстрый»','xs',500,500,3,{repair:2,aim:1}],
 ['xQ250','Огнеборец','Уничтожить 250 врагов типа «Очередник»','xQ',250,500,3,{repair:2,aim:1}],
 ['xn250','Бронебой','Уничтожить 250 врагов типа «Средний»','xn',250,500,3,{repair:2,aim:1}],
 ['w25','Ветеран','Дойти до 25 волны','w',25,500,5,{repair:3,aim:1}],
 ['w30','Стойкий','Дойти до 30 волны','w',30,900,6,{shield:2,aim:1,dbl:1}],
 ['s500k','Лихач','Набрать 500 000 очков за бой','s',500000,900,6,{shield:2,aim:1,dbl:1}],
 ['xM100','Разминирование','Уничтожить 100 врагов типа «Минёр»','xM',100,900,6,{shield:2,aim:1,dbl:1}],
 ['xh100','Танколом','Уничтожить 100 врагов типа «Тяжёлый»','xh',100,900,6,{shield:2,aim:1,dbl:1}],
 ['xK100','Антикамикадзе','Уничтожить 100 врагов типа «Камикадзе»','xK',100,900,6,{shield:2,aim:1,dbl:1}],
 ['xZ50','Меткий ответ','Уничтожить 50 врагов типа «Снайпер»','xZ',50,900,6,{shield:2,aim:1,dbl:1}],
 ['xR50','Нет медика','Уничтожить 50 врагов типа «Ремонтник»','xR',50,900,6,{shield:2,aim:1,dbl:1}],
 ['xe10','Охотник за элитой','Уничтожить 10 элитных врагов (мини-боссов)','xe',10,900,6,{shield:2,aim:1,dbl:1}],
 ['b10','Истребитель','Убить 10 боссов','b',10,1000,10,{aim:2,key:1,chest:1}],
 ['k1000','Громила','Уничтожить 1000 танков','k',1000,1000,10,{shield:3,salvo:3,chest:1}],
 ['w40','Несгибаемый','Дойти до 40 волны','w',40,1500,12,{salvo:2,aim:2,key:1}],
 ['b25','Укротитель боссов','Убить 25 боссов','b',25,1500,12,{salvo:2,aim:2,key:1}],
 ['k2500','Карающий','Уничтожить 2500 танков','k',2500,1500,12,{salvo:2,aim:2,key:1}],
 ['xs2000','Неуловимый','Уничтожить 2000 врагов типа «Лёгкий быстрый»','xs',2000,1500,12,{salvo:2,aim:2,key:1}],
 ['xQ1000','Гроза очередников','Уничтожить 1000 врагов типа «Очередник»','xQ',1000,1500,12,{salvo:2,aim:2,key:1}],
 ['xn1000','Гроза средних','Уничтожить 1000 врагов типа «Средний»','xn',1000,1500,12,{salvo:2,aim:2,key:1}],
 ['w50','Танкист-ас','Дойти до 50 волны','w',50,1500,15,{repair:5,aim:2,chest:1}],
 ['s1m','Миллионер','Набрать 1 000 000 очков за бой','s',1000000,1500,15,{salvo:5,dbl:3,aim:2,chest:1}],
 ['m25','Универсал','Дойти до 25 волны на лёгком, среднем и тяжёлом классах','m',25,2000,20,{repair:3,aim:2,key:1,chest:2}],
 ['w60','Железный','Дойти до 60 волны','w',60,2500,20,{dbl:3,aim:2,chest:1,key:1}],
 ['k5000','Каток','Уничтожить 5000 танков','k',5000,2500,20,{dbl:3,aim:2,chest:1,key:1}],
 ['s2m','Мультимиллионер','Набрать 2 000 000 очков за бой','s',2000000,2500,20,{dbl:3,aim:2,chest:1,key:1}],
 ['xM400','Король сапёров','Уничтожить 400 врагов типа «Минёр»','xM',400,2500,20,{dbl:3,aim:2,chest:1,key:1}],
 ['xh400','Гроза тяжёлых','Уничтожить 400 врагов типа «Тяжёлый»','xh',400,2500,20,{dbl:3,aim:2,chest:1,key:1}],
 ['xK400','Громоотвод','Уничтожить 400 врагов типа «Камикадзе»','xK',400,2500,20,{dbl:3,aim:2,chest:1,key:1}],
 ['xZ200','Мастер контрснайпера','Уничтожить 200 врагов типа «Снайпер»','xZ',200,2500,20,{dbl:3,aim:2,chest:1,key:1}],
 ['xR150','Чистильщик','Уничтожить 150 врагов типа «Ремонтник»','xR',150,2500,20,{dbl:3,aim:2,chest:1,key:1}],
 ['xe50','Гроза элиты','Уничтожить 50 элитных врагов (мини-боссов)','xe',50,2500,20,{dbl:3,aim:2,chest:1,key:1}],
 ['b50','Гроза командиров','Убить 50 боссов','b',50,3000,30,{aim:4,key:3,chest:2}],
 ['w75','Бессмертный','Дойти до 75 волны','w',75,4000,35,{aim:3,chest:2,key:2,repair:5}],
 ['w90','Покоритель','Дойти до 90 волны','w',90,4000,35,{aim:3,chest:2,key:2,repair:5}],
 ['b100','Погибель боссов','Убить 100 боссов','b',100,4000,35,{aim:3,chest:2,key:2,repair:5}],
 ['xe200','Убийца элит','Уничтожить 200 элитных врагов (мини-боссов)','xe',200,4000,35,{aim:3,chest:2,key:2,repair:5}],
 ['k10000','Неудержимый','Уничтожить 10000 танков','k',10000,5000,40,{dbl:5,aim:3,key:2,chest:2}],
 ['w100','Легенда','Дойти до 100 волны','w',100,5000,50,{repair:10,aim:5,chest:3,key:2}],
 ['b250','Владыка боссов','Убить 250 боссов','b',250,6000,50,{aim:5,chest:3,key:3,repair:8}],
 ['k25000','Армагеддон','Уничтожить 25000 танков','k',25000,6000,50,{aim:5,chest:3,key:3,repair:8}],
 ['s5m','Магнат','Набрать 5 000 000 очков за бой','s',5000000,6000,50,{aim:5,chest:3,key:3,repair:8}],
 ['m50','Абсолютный','Дойти до 50 волны на лёгком, среднем и тяжёлом классах','m',50,6000,50,{aim:5,chest:3,key:3,repair:8}]];

// Тело запроса: {} — только узнать состояние; {claim: id | 'all'} — забрать награду за выполненные; {t: id | ''} — надеть титул (только полученный)
const ACH_KEYS = ['w', 'm', 'b', 'k', 's', 'xs', 'xQ', 'xn', 'xM', 'xh', 'xZ', 'xR', 'xK', 'xe']; // счётчики, которые умеет считать сервер
const achCat = (k) => (k === 'w' || k === 'm' ? 'w' : k === 'b' ? 'b' : k === 's' ? 's' : 'e');
const achLv = (c, g) => { const w = c + g * 40; return w <= 300 ? 1 : w <= 800 ? 2 : w <= 1500 ? 3 : w <= 2500 ? 4 : w <= 4000 ? 5 : w <= 6000 ? 6 : w <= 6500 ? 7 : 8; };
const achObj = (a) => ({ id: a[0], t: a[1], d: a[2], k: a[3], n: a[4], c: a[5], g: a[6], i: a[7] || {} });
function achClean(o) { // проверка описания достижения из админки; null — не годится
  const id = String(o && o.id || '').trim();
  if (!/^[A-Za-z0-9_]{2,20}$/.test(id)) return null;
  const t = String(o.t || '').trim().slice(0, 24), d = String(o.d || '').trim().slice(0, 140), k = String(o.k || '');
  if (!t || !ACH_KEYS.includes(k)) return null;
  const n = Math.floor(Number(o.n)), num = (v, mx) => Math.max(0, Math.min(mx, Math.floor(Number(v)) || 0));
  if (!Number.isFinite(n) || n < 1 || n > 1e9) return null;
  const i = {};
  for (const q of INV_ITEMS) { if (q === 'gem') continue; const v = num(o.i && o.i[q], 1000); if (v > 0) i[q] = v; }
  const out = { id, t, d, k, n, c: num(o.c, 1e6), g: num(o.g, 10000), i };
  if (/^[a-z0-9_]{1,16}$/.test(String(o.sg || ''))) out.sg = String(o.sg);
  if (o.on === false) out.on = false;
  return out;
}
let achCache = null, achAt = 0;
async function achWork(env) { // рабочая копия (D1): для админки и выгрузки; пока в базе ничего нет — стандартный список
  let rows = null;
  try {
    await dbEnsure(env);
    const l = (await env.DB.prepare('SELECT id, data FROM tk_achdef').all()).results || [];
    if (l.some((r) => r.id === '_init')) { rows = []; for (const r of l) { if (r.id === '_init') continue; try { const o = achClean(JSON.parse(r.data)); if (o) rows.push(o); } catch (e) { /* битая запись */ } } }
  } catch (e) { /* таблицы нет */ }
  return rows || ACH_DEF.map(achObj);
}
function achSort(l) { return l.map((a, n) => [a, n]).sort((x, y) => (x[0].c + x[0].g * 40) - (y[0].c + y[0].g * 40) || x[1] - y[1]).map((x) => x[0]); } // от лёгкого к сложному
async function achList(env) { // опубликованный список (config.json); пока его там нет — база с кешем 5 минут
  const pub = await pubConfig(env);
  let l = pub.ach;
  if (!l) { if (achCache && Date.now() - achAt < 300000) return achCache; l = await achWork(env); }
  l = achSort(l);
  let h = 5381; const js = JSON.stringify(l); for (let q = 0; q < js.length; q++) h = ((h * 33) ^ js.charCodeAt(q)) >>> 0;
  const v = h.toString(36), res = { all: l, on: l.filter((a) => a.on !== false), v, code: (a) => (a.sg ? 'sg:' + a.sg : achCat(a.k) + achLv(a.c, a.g)) };
  if (!pub.ach) { achCache = res; achAt = Date.now(); }
  return res;
}
async function apiTkAch(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  await tkTables(env);
  const DB = env.DB, ss = season(env, 'TANK_RATING_SEASON'), ps = season(env, 'TANK_PROGRESS_SEASON') + '|' + s.sid, asid = ps + ':ach';
  const [row, ar] = await Promise.all([DB.prepare('SELECT wl, wm, wh, kl, km, kh, s, b, kx FROM tk_rate WHERE ss = ?1 AND id = ?2').bind(ss, s.sid).first(), DB.prepare('SELECT rev, v FROM tk_part WHERE sid = ?1 AND k = ?2').bind(asid, 'ach').first()]);
  const r = row || {}, x = [r.wl || 0, r.wm || 0, r.wh || 0];
  const st = { w: Math.max(...x), m: Math.min(...x), b: r.b || 0, k: (r.kl || 0) + (r.km || 0) + (r.kh || 0), s: r.s || 0 };
  { const kx = kxParse(r.kx); for (const t of KX_TYPES) st['x' + t] = kx[t] || 0; }
  let rec = { c: [], t: '' };
  try { if (ar) rec = Object.assign(rec, JSON.parse(ar.v)); } catch (e) { /* пусто */ }
  const L = await achList(env), have = new Set(rec.c), granted = [], earned = L.on.filter((a) => (st[a.k] || 0) >= a.n);
  let dirty = false;
  const want = body.claim === 'all' ? earned.filter((a) => !have.has(a.id)) : typeof body.claim === 'string' ? earned.filter((a) => a.id === body.claim && !have.has(a.id)) : [];
  if (want.some((a) => a.g > 0 || Object.keys(a.i).length)) await invTables(env);
  for (const a of want) {
    if (a.c > 0) await DB.prepare('INSERT OR IGNORE INTO tk_ledger (sid, op, d, t) VALUES (?1, ?2, ?3, ?4)').bind(ps, 'ach:' + a.id, a.c, Date.now()).run();
    if (a.g > 0) await invAdd(env, s.sid, 'ach:' + a.id, 'gem', a.g);
    for (const k in a.i) await invAdd(env, s.sid, 'ach:' + a.id, k, a.i[k]);
    have.add(a.id); granted.push(a.id); dirty = true;
  }
  if (typeof body.t === 'string' && body.t !== rec.t && (body.t === '' || have.has(body.t))) { rec.t = body.t; dirty = true; }
  if (dirty) {
    rec.c = [...have];
    await DB.prepare('INSERT INTO tk_part (sid, k, rev, v) VALUES (?1, ?2, 1, ?3) ON CONFLICT(sid, k) DO UPDATE SET rev = rev + 1, v = excluded.v').bind(asid, 'ach', JSON.stringify(rec)).run();
  }
  const out = { c: rec.c, e: earned.map((a) => a.id), t: rec.t, g: granted, st, v: L.v };
  if (body.v !== L.v) out.l = L.on.map((a) => ({ id: a.id, t: a.t, d: a.d, k: a.k, n: a.n, c: a.c, g: a.g, i: a.i, b: L.code(a) })); // список отдаём только когда он изменился (клиент хранит его у себя)
  if (granted.length) { // баланс и инвентарь нужны игре только после выдачи награды
    out.bal = Number((await DB.prepare('SELECT COALESCE(SUM(d), 0) AS s FROM tk_ledger WHERE sid = ?1').bind(ps).first()).s) || 0;
    out.items = await invBal(env, s.sid);
  }
  return json(out);
}
// Название выбранного титула для строк рейтинга (одним запросом по ключу, только для тех, кто в списке)
async function tkTitles(env, list) {
  if (!list.length) return;
  const ps = season(env, 'TANK_PROGRESS_SEASON') + '|', ids = list.map((p) => ps + p.id + ':ach');
  const L = await achList(env), l = (await env.DB.prepare('SELECT sid, v FROM tk_part WHERE k = ?1 AND sid IN (' + ids.map((_, i) => '?' + (i + 2)).join(',') + ')').bind('ach', ...ids).all()).results || [];
  const by = {};
  for (const r of l) { try { const t = JSON.parse(r.v).t, a = L.all.find((q) => q.id === t); if (a) by[r.sid] = [a.t, L.code(a)]; } catch (e) { /* пусто */ } }
  list.forEach((p, i) => { if (by[ids[i]]) { p.ti = by[ids[i]][0]; p.tv = by[ids[i]][1]; } });
}

// Рейтинг танчиков: ?by=wave (больше волн, рядом очки), ?by=boss (больше убитых боссов) или ?by=score
// Кэш тяжёлых выборок: память изолята (15 с) → KV (10 мин) → пересчёт. Cache API на адресе workers.dev не работает, поэтому раньше каждый показ рейтинга шёл в базу.
// Память короткая нарочно: новый рекорд сбрасывает KV, и другие изоляты видят его через 15 с, а не через 2 минуты.
const kvMem = new Map();
async function kvCache(env, key, fn, memMs = 15000, kvMs = 600000) {
  const now = Date.now(), m = kvMem.get(key);
  if (m && now - m.t < memMs) return m.v;
  try {
    const h = env.RATING ? await env.RATING.get('zc:' + key, 'json') : null;
    if (h && now - h.t < kvMs) { kvMem.set(key, h); return h.v; }
  } catch (e) { /* кэша нет — считаем */ }
  const v = await fn(), rec = { t: now, v };
  kvMem.set(key, rec);
  try { if (env.RATING) await env.RATING.put('zc:' + key, JSON.stringify(rec), { expirationTtl: 3600 }); } catch (e) { /* лимит записи KV: останется память */ }
  return v;
}
async function kvDrop(env, keys) { for (const k of keys) { kvMem.delete(k); try { if (env.RATING) await env.RATING.delete('zc:' + k); } catch (e) { /* ничего */ } } }
async function apiTanks(url, env, json) {
  const q = url.searchParams.get('by');
  const by = q === 'boss' ? 'boss' : q === 'score' ? 'score' : 'wave';
  if (!env.DB) return json({ error: 'no_db' }, 503);
  // Рейтинг пересчитывается после нового рекорда (kvDrop в apiTank), бан-фильтр применяется при каждом запросе
  await tkTables(env);
  const list = await kvCache(env, 'tanks:' + by, async () => {
    const ss = season(env, 'TANK_RATING_SEASON');
    const mx = 'MAX(wl, wm, wh)';
    const where = by === 'boss' ? 'b > 0' : by === 'score' ? 's > 0' : mx + ' > 0';
    const order = by === 'boss' ? 'b DESC, ' + mx + ' DESC' : by === 'score' ? 's DESC, ' + mx + ' DESC' : mx + ' DESC, s DESC';
    const rows = (await env.DB.prepare('SELECT * FROM tk_rate WHERE ss = ?1 AND ' + where + ' ORDER BY ' + order + ', n LIMIT 60').bind(ss).all()).results || [];
    const out = rows.map((m) => {
      const x = [m.wl, m.wm, m.wh], w = Math.max(...x), bi = x.indexOf(w);
      return { id: m.id, n: m.n, a: m.a, w, s: m.s, b: m.b, tc: ['l', 'm', 'h'][bi], tn: [m.tl, m.tm, m.th][bi] || '', x, k: [m.kl, m.km, m.kh] };
    });
    await pfOverlay(env, out);
    await tkTitles(env, out);
    return out;
  });
  const players = (await banDrop(env, list.map((p) => ({ ...p })))).slice(0, 50);
  return json({ players }, 200, { 'Cache-Control': 'public, max-age=10' });
}

// Рейтинг одной вкладкой: танчики (tk_rate) и маджонг (KV) в одном списке.
// Ответ один на все четыре сортировки: он отдаёт все числа игрока, порядок выбирает страница.
async function boardAll(env) {
  return kvCache(env, 'board', async () => {
    await tkTables(env);
    const ss = season(env, 'TANK_RATING_SEASON'), map = new Map();
    for (const m of (await env.DB.prepare('SELECT id, n, a, s, b, wl, wm, wh, kl, km, kh, tl, tm, th FROM tk_rate WHERE ss = ?1').bind(ss).all()).results || []) {
      const x = [m.wl || 0, m.wm || 0, m.wh || 0], w = Math.max(...x), bi = x.indexOf(w);
      map.set(m.id, { id: m.id, n: m.n, a: m.a, w, s: m.s || 0, b: m.b || 0, tc: ['l', 'm', 'h'][bi], tn: [m.tl, m.tm, m.th][bi] || '', x, k: [m.kl || 0, m.km || 0, m.kh || 0] });
    }
    for (const [pre, f] of [[pfx(env, 'MJ_SEASON', 'u'), 'c'], [pfx(env, 'MJ_SEASON', 't'), 'ms']]) { // прохождения и лучшее время маджонга
      let cursor;
      do {
        const l = await env.RATING.list({ prefix: pre, cursor });
        for (const k of l.keys) {
          const md = k.metadata || {}, id = k.name.slice(pre.length), v = Number(md[f]) || 0;
          if (!v) continue;
          const p = map.get(id) || { id, n: md.n, a: md.a, w: 0, s: 0, b: 0, tc: 'l', tn: '', x: [0, 0, 0], k: [0, 0, 0] };
          p[f] = v;
          map.set(id, p);
        }
        cursor = l.list_complete ? undefined : l.cursor;
      } while (cursor);
    }
    const out = [...map.values()].filter((p) => p.w > 0 || p.s > 0 || p.b > 0 || p.c > 0 || p.ms > 0);
    await pfOverlay(env, out);
    for (let i = 0; i < out.length; i += 90) await tkTitles(env, out.slice(i, i + 90)); // титулы — кусками: у D1 лимит параметров
    return out;
  });
}
async function apiBoardAll(env, json) {
  if (!env.DB) return json({ error: 'no_db' }, 503);
  const list = (await boardAll(env)).slice().sort((a, b) => (b.w - a.w) || (b.s - a.s));
  const players = (await banDrop(env, list.slice(0, 200))).map((p) => ({ ...p }));
  return json({ players }, 200, { 'Cache-Control': 'public, max-age=10' });
}

// Коды, которые игрок уже получил и которые ещё актуальны
async function apiPromos(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  let rec = {};
  try { rec = JSON.parse((await env.RATING.get('p:' + s.sid)) || '{}'); } catch (e) { /* пусто */ }
  const promos = {}, exp = {};
  for (let l = 1; l <= totalLevels(env); l++) {
    const pi = promoInfo(env, l);
    if (pi.code && rec[l] === pi.code) {
      promos[l] = pi.code;
      if (pi.exp !== null) exp[l] = pi.exp;
    }
  }
  return json({ promos, exp });
}

async function apiBoard(env, json) {
  const list = await kvCache(env, 'mjboard', async () => {
    const out = [];
    const pre = pfx(env, 'MJ_SEASON', 'u');
    let cursor;
    do {
      const l = await env.RATING.list({ prefix: pre, cursor });
      for (const k of l.keys) {
        const m = k.metadata;
        if (m && m.c > 0) out.push({ id: k.name.slice(pre.length), n: m.n, a: m.a, c: m.c });
      }
      cursor = l.list_complete ? undefined : l.cursor;
    } while (cursor);
    out.sort((x, y) => y.c - x.c || String(x.n).localeCompare(String(y.n)));
    const top = out.slice(0, 60);
    await pfOverlay(env, top);
    return top;
  });
  const top = (await banDrop(env, list.map((p) => ({ ...p })))).slice(0, 50);
  return json({ players: top }, 200, { 'Cache-Control': 'public, max-age=15' });
}

// Рейтинг скорости: лучшее время прохождения всех уровней, от меньшего к большему
async function apiSpeed(env, json) {
  const list = await kvCache(env, 'mjspeed', async () => {
    const out = [];
    const pre = pfx(env, 'MJ_SEASON', 't');
    let cursor;
    do {
      const l = await env.RATING.list({ prefix: pre, cursor });
      for (const k of l.keys) {
        const m = k.metadata;
        if (m && m.ms > 0) out.push({ id: k.name.slice(pre.length), n: m.n, a: m.a, ms: m.ms });
      }
      cursor = l.list_complete ? undefined : l.cursor;
    } while (cursor);
    out.sort((x, y) => x.ms - y.ms || String(x.n).localeCompare(String(y.n)));
    const top = out.slice(0, 60);
    await pfOverlay(env, top);
    return top;
  });
  const top = (await banDrop(env, list.map((p) => ({ ...p })))).slice(0, 50);
  return json({ players: top }, 200, { 'Cache-Control': 'public, max-age=15' });
}

// Текущие сезоны. Танчики по TANK_PROGRESS_SEASON сбрасывают сохранённый прогресс игрока.
async function apiSeasons(env, json) {
  return json({ tank: season(env, 'TANK_PROGRESS_SEASON') }, 200, { 'Cache-Control': 'public, max-age=20' });
}

// ---------- Слэш-команды Discord: /рейтинг, /steamfree, /epicfree ----------
// Discord сам присылает запрос на /discord, когда кто-то вызывает команду; бот при этом «офлайн».
// ===== Мировой босс и события (общий пул здоровья на всех игроков) =====
// tk_event — события (type 'boss' или 'news'); tk_boss_dmg — урон игроков; tk_boss_day — попытки и сбросы за день (по Алматы); tk_boss_run — выданные попытки.
// Награда: монеты = нанесённый урон / BOSS_RATE (по умолчанию 300), но не больше остатка здоровья и дневного лимита на игрока (BOSS_DAY_CAP — доля здоровья босса, по умолчанию 0.15); зачисляются записью в журнал tk_ledger — игра увидит их при следующей синхронизации.
const DEF_PRICES = [1000, 1500, 2250]; // цены платных сбросов; переопределяются полем prices события или переменной BOSS_PRICES («2000,3500,6000»)
const BOSS_TANK = { l1: [.70, .154], l2: [.76, .150], l3: [.98, .170], l4: [.86, .140], l5: [1.30, .175], l6: [1.00, .128], l7: [1.08, .124], m1: [1.00, .220], m2: [1.10, .215], m3: [1.20, .210], m4: [1.30, .205], m5: [1.45, .200], m6: [1.60, .195], m7: [1.80, .190], h1: [1.90, .396], h2: [2.05, .390], h3: [2.25, .384], h4: [2.45, .376], h5: [2.70, .370], h6: [2.95, .364], h7: [3.25, .358], l8: [1.16, .120], l9: [1.26, .116], l10: [1.40, .110], m8: [1.95, .185], m9: [2.15, .180], m10: [2.40, .175], h8: [3.55, .352], h9: [3.90, .346], h10: [4.30, .340] }; // урон выстрела (÷10) и перезарядка танков всех ступеней (как в tanki.html; для танков-вариантов взят сильнейший)
const SQL_EVENT = "CREATE TABLE IF NOT EXISTS tk_event (id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT, text TEXT, img TEXT, hp INTEGER DEFAULT 0, hp_now INTEGER DEFAULT 0, att INTEGER DEFAULT 3, rst INTEGER DEFAULT 3, prices TEXT, from_t INTEGER, to_t INTEGER, minl INTEGER DEFAULT 8, maxl INTEGER DEFAULT 10, state TEXT DEFAULT 'on', aw TEXT, t INTEGER)";
async function awCol(env) { await dbEnsure(env); } // срок показа объявления: колонка aw создаётся вместе с остальными
async function bossTables(env) { await dbEnsure(env); }
const bossRate = (env) => Math.max(1, Number(env.BOSS_RATE) || 300);
const bossDayCap = (env, e) => Math.max(1, Math.ceil(e.hp * (Number(env.BOSS_DAY_CAP) > 0 ? Number(env.BOSS_DAY_CAP) : 0.15)));
const bossDay = () => Math.floor((Date.now() + UNTIL_UTC_OFFSET_H * 3600000) / DAY);
// Докупка попыток за кристаллы: до 5 штук в день, цена растёт (BOSS_GEM_PRICES=15,25,40,60,90)
function bossGemPrices(env) {
  let a = env.BOSS_GEM_PRICES ? String(env.BOSS_GEM_PRICES).split(',').map(Number) : null;
  if (!Array.isArray(a) || !a.length || a.some((v) => !(v > 0))) a = [15, 25, 40, 60, 90];
  return a.slice(0, 10).map((v) => Math.round(v));
}
function bossPrices(env, e) {
  let a = null;
  try { a = JSON.parse(e.prices); } catch (x) { /* нет */ }
  if (!Array.isArray(a) && env.BOSS_PRICES) a = String(env.BOSS_PRICES).split(',').map(Number);
  if (!Array.isArray(a) || !a.length || a.some((v) => !(v > 0))) a = DEF_PRICES;
  return a.slice(0, 10).map((v) => Math.round(v));
}
// картинка события: путь в папке img/events репозитория (как у украшений) или старая внешняя https-ссылка
const EV_IMG = /^img\/events\/[A-Za-z0-9_\-/.]{1,80}\.(png|webp|gif|jpe?g|svg)$/;
const evImg = (v) => { const s = String(v || '').trim(); return (EV_IMG.test(s) && s.indexOf('..') < 0) || /^https:\/\/[^\s"'()<>\\]{4,290}$/.test(s) ? s : ''; };
// кадр картинки плашки: точка (0–1), которая попадает в проценты background-position
const evCrop = (v, d) => { const n = Number(v); return Number.isFinite(n) ? Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000 : d; };
// Стиль текста события (tk_event.stl): {'t':{…},'b':{…},'p':{x,y},'s':{x,y}} — название и текст отдельно, 'p' — место названия на плашке, 's' — место подписи (время/текст), оба в % от левого верхнего угла. Из базы в игру попадают только
// известные ключи, числа в границах и цвет #rrggbb: ни CSS, ни HTML из базы не берётся, текст по-прежнему выводится через esc().
const EV_STF = ['sys', 'geo', 'mono', 'nar'], EV_STA = ['left', 'center', 'right'], EV_STN = { s: [0.6, 2.5], w: [400, 900], i: [0, 1], u: [0, 1], ls: [-0.05, 0.2], sh: [0, 1] }; // шрифты, выравнивание, границы чисел (размер, жирность, флаги, трекинг в em)
function evStlClean(v) { // объект или строка JSON → JSON только с разрешёнными полями; пусто → null (оформление события как раньше)
  let x = v;
  if (typeof x === 'string') { try { x = JSON.parse(x); } catch (e) { return null; } }
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const one = (o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    const r = {};
    for (const k of ['f', 's', 'c', 'w', 'i', 'u', 'ls', 'sh', 'al']) {
      const val = o[k];
      if (val === undefined || val === null || val === '') continue;
      if (k === 'f') { if (EV_STF.indexOf(val) >= 0) r.f = val; } // семейство шрифта — только из списка
      else if (k === 'al') { if (EV_STA.indexOf(val) >= 0) r.al = val; } // выравнивание — только left/center/right
      else if (k === 'c') { const s = String(val).toLowerCase(); if (/^#[0-9a-f]{6}$/.test(s)) r.c = s; } // цвет — только #rrggbb
      else { const n = Number(val), g = EV_STN[k]; if (!Number.isFinite(n) || !g) continue; const m = Math.max(g[0], Math.min(g[1], n)); r[k] = k === 'w' ? Math.round(m / 100) * 100 : (k === 's' || k === 'ls') ? Math.round(m * 100) / 100 : Math.round(m); }
    }
    return Object.keys(r).length ? r : null;
  };
  const pnum = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(Math.max(0, Math.min(100, n))) : null; }; // место текста на плашке: целые проценты, x и y только вместе
  const pos = (v) => { // место элемента на плашке: x и y только вместе
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const a = pnum(v.x);
    if (a === null) return null;
    const c = pnum(v.y);
    return c === null ? null : { x: a, y: c };
  };
  const o = {}, t = one(x.t), b = one(x.b), pp = pos(x.p), ps = pos(x.s);
  if (t) o.t = t;
  if (b) o.b = b;
  if (pp) o.p = pp; // название
  if (ps) o.s = ps; // подпись: время босса или текст обычного события
  return Object.keys(o).length ? JSON.stringify(o) : null;
}
const evStlOut = (v) => { const s = evStlClean(v); if (!s) return null; try { return JSON.parse(s); } catch (e) { return null; } };
// ТТХ мирового босса у конкретного события (tk_event.st): те же границы, что у ty:W в TY_KEYS. Пустое поле — заводское значение, а не общий ty:W.
const WB_ST = { ar: [0.1, 10], he: [0, 2], hit: [0, 1], cd1: [1, 60], cd2: [1, 60], dm: [0, 5], sp: [0.1, 10], cdm: [0.3, 30] };
function wbStClean(v) { // строка JSON или объект → JSON только с известными ключами и числами в границах, иначе null; пустой набор → '{}' (свои ТТХ с заводскими значениями)
  let x = v;
  if (typeof x === 'string') { try { x = JSON.parse(x); } catch (e) { return null; } }
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const o = {};
  for (const k of Object.keys(WB_ST)) { const r = x[k]; if (r === undefined || r === null || r === '') continue; const n = Number(r); if (Number.isFinite(n)) o[k] = Math.max(WB_ST[k][0], Math.min(WB_ST[k][1], n)); }
  return JSON.stringify(o);
}
// null — у босса нет своих ТТХ (создан до этой правки): игра берёт общий ty:W, потом заводские. {} — свои ТТХ, все поля пустые (заводские).
const wbStOut = (v) => { if (v === null || v === undefined || v === '') return null; const s = wbStClean(v); if (!s) return null; try { return JSON.parse(s); } catch (e) { return null; } };
// скин мирового босса: папка в img/tanks (boss/world, enemy/heavy/t3, light/tank…), без .. и ведущего слеша
const WB_SKIN = /^(?:boss|enemy|light|medium|heavy)\/[A-Za-z0-9_.-]{1,40}(?:\/[A-Za-z0-9_.-]{1,40})?$/;
const wbSkin = (v) => { const s = String(v || '').trim().replace(/\/+$/, ''); return s && s.indexOf('..') < 0 && WB_SKIN.test(s) ? s : ''; };
const wbSkinZ = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.max(0.3, Math.min(3, n)) : 1; };
const evOut = (env, e) => ({
  id: e.id, type: e.type, title: e.title, text: e.text, img: e.img || '', imgX: evCrop(e.img_x, 0.5), imgY: evCrop(e.img_y, 0.5), hp: e.hp, hpNow: e.hp_now, att: e.att, rst: e.rst,
  prices: bossPrices(env, e), from: e.from_t, to: e.to_t, rate: bossRate(env), dayCap: e.type === 'boss' ? bossDayCap(env, e) : 0, min: e.minl, max: e.maxl, dead: e.type === 'boss' && e.hp_now <= 0,
  st: e.type === 'boss' ? wbStOut(e.st) : null, skin: e.type === 'boss' ? wbSkin(e.skin) : '', skinZ: e.type === 'boss' ? wbSkinZ(e.skin_z) : 1, stl: evStlOut(e.stl),
});
const cmpAt = new Map(); // когда этот изолят последний раз сворачивал журнал аккаунта: чаще, чем раз в 10 минут, не сворачиваем (сама свёртка читает весь журнал)
function cmpDue(key, ttl) { const n = Date.now(), t0 = cmpAt.get(key) || 0; if (n - t0 < (ttl || 600000)) return false; if (cmpAt.size > 500) cmpAt.clear(); cmpAt.set(key, n); return true; }
async function ledCompact(env, sid) { // операции старше 3 часов → одна строка 'snap' (баланс не меняется, журнал и стоимость чтения не растут)
  if (!cmpDue('l:' + sid, 20000)) return;
  const cut = Date.now() - 3 * 3600000, fast = Date.now() - 300000; // операции босса, ящиков и сбросов защищены от повтора отдельно (одноразовый бой, случайный id, счётчик сбросов): их сворачиваем уже через 5 минут
  const P = "sid = ?1 AND op <> 'snap' AND (t < ?2 OR ((op LIKE 'boss:%' OR op LIKE 'chest:%' OR op LIKE 'bres:%') AND t < ?3))";
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tk_ledger (sid, op, d, t) SELECT ?1, 'snap', COALESCE(SUM(d), 0), ?2 FROM tk_ledger WHERE " + P + " ON CONFLICT(sid, op) DO UPDATE SET d = d + excluded.d, t = excluded.t").bind(sid, cut, fast),
    env.DB.prepare('DELETE FROM tk_ledger WHERE ' + P).bind(sid, cut, fast),
  ]);
}
async function bossBalance(env, s) { // сумма и число строк за один проход; журнал длиннее 40 строк сворачиваем
  const sid = season(env, 'TANK_PROGRESS_SEASON') + '|' + s.sid;
  const x = await env.DB.prepare('SELECT COALESCE(SUM(d), 0) AS b, COUNT(*) AS c FROM tk_ledger WHERE sid = ?1').bind(sid).first();
  if (x && Number(x.c) > 12) ledCompact(env, sid).catch(() => {});
  return Number(x && x.b) || 0;
}
async function bossMine(env, s, e) {
  const day = bossDay();
  const d = (await env.DB.prepare('SELECT used, resets, dmg, gx FROM tk_boss_day WHERE eid = ?1 AND sid = ?2 AND day = ?3').bind(e.id, s.sid, day).first()) || { used: 0, resets: 0, dmg: 0, gx: 0 };
  const gx = d.gx || 0, gp = bossGemPrices(env);
  const m = (await env.DB.prepare('SELECT dmg FROM tk_boss_dmg WHERE eid = ?1 AND sid = ?2').bind(e.id, s.sid).first()) || { dmg: 0 };
  const pr = bossPrices(env, e), rank = m.dmg ? 1 + Number((await env.DB.prepare('SELECT COUNT(*) AS c FROM tk_boss_dmg WHERE eid = ?1 AND dmg > ?2').bind(e.id, m.dmg).first()).c) : 0;
  const dc = bossDayCap(env, e);
  return { left: Math.max(0, e.att + gx - d.used), gx, gmax: gp.length, gprice: gx < gp.length ? gp[gx] : null, used: d.used, resets: d.resets, dayCap: dc, dayDmg: d.dmg || 0, dayLeft: Math.max(0, dc - (d.dmg || 0)), price: d.resets < Math.min(e.rst, pr.length) ? pr[d.resets] : null, dmg: m.dmg, rank };
}
const memC = new Map();
async function memCache(key, ms, fn) { // кэш в памяти изолята (без KV, чтобы не тратить лимит записей)
  const m = memC.get(key), now = Date.now();
  if (m && now - m.t < ms) return m.v;
  const v = await fn();
  memC.set(key, { t: now, v });
  return v;
}
async function apiBoss(req, env, json) {
  if (!env.DB) return json({ events: [], now: Date.now() });
  await bossTables(env);
  const now = Date.now(), s = await session(req, env);
  // список событий и топ-10 одинаковы для всех: считаем раз в 30 секунд на изолят, а не при каждом опросе меню
  const base = await memCache('bossev', 30000, async () => {
    const rows = (await env.DB.prepare("SELECT * FROM tk_event WHERE state <> 'off' AND (to_t IS NULL OR (CASE WHEN hp_now <= 0 AND dead_t IS NOT NULL THEN dead_t ELSE to_t END) + (CASE WHEN COALESCE(del_h, 0) > 0 THEN del_h * 3600000 ELSE 86400000 END) > ?1) ORDER BY from_t ASC LIMIT 10").bind(now).all()).results || [], out = [];
    for (const e of rows) {
      const o = evOut(env, e);
      if (e.type === 'boss') {
        o.top = ((await env.DB.prepare('SELECT sid, n, a, dmg FROM tk_boss_dmg WHERE eid = ?1 ORDER BY dmg DESC LIMIT 10').bind(e.id).all()).results || []).map((r) => ({ id: r.sid, n: r.n, a: r.a, dmg: r.dmg }));
        await pfOverlay(env, o.top);
        o.top.forEach((r) => { delete r.id; });
      }
      out.push({ o, e });
    }
    return out;
  });
  const events = [];
  for (const x of base) {
    const o = JSON.parse(JSON.stringify(x.o));
    if (x.e.type === 'boss' && s) o.me = await bossMine(env, s, x.e);
    events.push(o);
  }
  return json({ events, now, bal: s ? await bossBalance(env, s) : undefined }, 200, { 'Cache-Control': 'no-store' });
}
async function bossEvent(env, id) {
  return await env.DB.prepare("SELECT * FROM tk_event WHERE id = ?1 AND type = 'boss'").bind(String(id || '').slice(0, 40)).first();
}
const bossLive = (e) => e && e.state === 'on' && e.hp_now > 0 && Date.now() >= e.from_t && Date.now() <= e.to_t;
async function ownedTank(env, s, id) {
  const r = await env.DB.prepare('SELECT v FROM tk_part WHERE sid = ?1 AND k = ?2').bind(season(env, 'TANK_PROGRESS_SEASON') + '|' + s.sid, 'tanks').first();
  try { const v = JSON.parse(r.v); return Array.isArray(v.tk) && v.tk.includes(id); } catch (e) { return false; }
}
// Начало попытки: проверяем время события, танк (владение и ступень), списываем одну попытку и выдаём подписанный билет
async function apiBossStart(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  await bossTables(env);
  const e = await bossEvent(env, body.id);
  if (!e) return json({ error: 'no_event' }, 404);
  if (!bossLive(e)) return json({ error: e.hp_now <= 0 ? 'boss_dead' : 'not_active' }, 400);
  const tank = String(body.tank || '').slice(0, 16), m = /^([lmh])(\d{1,2})/.exec(tank); // тот же предел, что в apiStart: в tk_live и в билет идёт короткий id танка
  if (!m || !BOSS_TANK[m[1] + m[2]] || +m[2] < e.minl || +m[2] > e.maxl) return json({ error: 'bad_tank' }, 400);
  if (!(await ownedTank(env, s, tank))) return json({ error: 'tank_not_owned' }, 400);
  const live = tkLiveId(body.live);
  let held = false; // блокировка взята этим запросом — если бой не начнётся, её надо снять, иначе аккаунт занят до 15:30
  if (live) { // бой с боссом — та же дверь, что и обычный бой
    try { await tkTables(env); const busy = await tkLiveTake(env, s.sid, live, tank, -1); if (busy) return json({ error: 'busy', tank: busy.tank, wave: busy.wave, until: busy.until }, 409); held = true; } catch (e) { /* база недоступна — не мешаем */ }
  }
  const liveDrop = async () => { // снимаем только свою строку: чужой бой по этому live не совпадёт
    if (!held) return;
    held = false;
    try { await env.DB.prepare('DELETE FROM tk_live WHERE ss = ?1 AND live = ?2').bind(tkLiveSid(env, s.sid), live).run(); } catch (e) { /* протухнет сама за 15:30 */ }
  };
  try {
    const mm = await bossMine(env, s, e);
    if (mm.dayLeft <= 0) { await liveDrop(); return json({ error: 'day_cap', me: mm }, 400); }
    const day = bossDay();
    await env.DB.prepare('INSERT OR IGNORE INTO tk_boss_day (eid, sid, day, used, resets) VALUES (?1, ?2, ?3, 0, 0)').bind(e.id, s.sid, day).run();
    const u = await env.DB.prepare('UPDATE tk_boss_day SET used = used + 1 WHERE eid = ?1 AND sid = ?2 AND day = ?3 AND used < ?4 + COALESCE(gx, 0)').bind(e.id, s.sid, day, e.att).run();
    if (!(u.meta && u.meta.changes)) { await liveDrop(); return json({ error: 'no_attempts', me: await bossMine(env, s, e) }, 400); }
    const id = crypto.randomUUID(), t = Date.now();
    await env.DB.prepare('INSERT INTO tk_boss_run (id, eid, sid, t, tank, fin) VALUES (?1, ?2, ?3, ?4, ?5, 0)').bind(id, e.id, s.sid, t, tank).run();
    const run = await sign({ k: 'b', id, eid: e.id, sid: s.sid, tank, t, exp: t + 600000 }, env.SESSION_SECRET);
    return json({ run, hpNow: e.hp_now, maxSec: Number(env.BOSS_MAX_SEC) || 120, me: await bossMine(env, s, e) });
  } catch (err) { await liveDrop(); throw err; }
}
// ===== Админка из игры: ТТХ танков (правки хранятся на сервере и действуют у всех игроков) =====
// Ключи: hp здоровье, sp скорость, tt поворот башни, dm урон выстрела, cd перезарядка (с), rk рикошет %, ab броня, pn пробитие, cal калибр, wt вес, n название
// Типы врагов и мировой босс (id ty:<тип>): множители, появление, способности. Значения хранятся числами, смысл задаёт игра
const TY_KEYS = { hpk: [0.05, 100], dmk: [0, 100], spk: [0.05, 20], ark: [0, 20], pnk: [0, 20], wtk: [0.1, 100], cd: [0.05, 60], vk: [0.1, 10], bl: [0.1, 20], pts: [0, 100000],
  un: [1, 200], w: [0, 100], cap: [0, 50], cap2: [0, 50], mdm: [0, 50], ml: [1, 300], mc: [1, 50], at: [0.2, 10], rg: [3, 60], hi: [0.5, 60], hr: [1, 30], bn: [1, 12],
  ph: [0.05, 1], br: [0.1, 3], sn: [0, 10], sm: [1, 30], pd: [0.2, 5], pr: [1, 12], tw: [0.2, 3], dl: [2, 20], dd: [0, 20], de: [2, 10], wx: [0, 1], wf: [1, 200], ws: [0.3, 1.5], wd: [0, 12], mm: [0, 100], mh: [1, 30], mr: [1, 50], kx: [0, 20], pw: [0.1, 10], ar: [0.1, 10], he: [0, 2], hit: [0, 1], cd1: [1, 60], cd2: [1, 60], dm: [0, 5], sp: [0.1, 10], cdm: [0.3, 30] };
const TS_KEYS = { hp: [1, 1e6], sp: [0.1, 60], tt: [1, 360], dm: [0.1, 1e5], cd: [0.02, 60], rk: [0, 95], ab: [0, 1000], pn: [0, 1000], cal: [0, 500], wt: [1, 1000] };
// цены танка: ox/og — опыт и монеты за открытие; x<модуль><уровень> и c<модуль><уровень> — опыт и монеты за модуль (g орудие, t башня, e двигатель, k гусеницы; уровень 2–3)
TS_KEYS.isz = [0.3, 3]; // множитель размера картинки танка (хитбокс не меняется)
TS_KEYS.ox = [0, 1e7]; TS_KEYS.og = [0, 1e7];
TS_KEYS.ac = [10, 50000]; // вместимость боекомплекта
for (const k of ['ap', 'pc', 'he']) { TS_KEYS['s' + k + '_dm'] = [0.1, 5]; TS_KEYS['s' + k + '_pn'] = [0.1, 5]; TS_KEYS['s' + k + '_pp'] = [0, 1e6]; } // снаряды танка: множители урона и пробития, цена за 100 шт.
for (const k of 'dnbv') { TS_KEYS['k' + k + 'p'] = [0, 1e7]; TS_KEYS['k' + k + 'c'] = [0, 1]; TS_KEYS['k' + k + 'o'] = [0, 1]; } // скины танка: цена, валюта (0 монеты, 1 кристаллы), скрыт
for (const m of 'gtek') for (const L of '23') { TS_KEYS['x' + m + L] = [0, 1e7]; TS_KEYS['c' + m + L] = [0, 1e7]; }
// множители модулей (общие для всех танков): mp:<модуль><уровень 2–3>; орудие g, башня t, двигатель e, гусеницы k
const MP_KEYS = { g: { dm: [0.5, 3], cd: [0.3, 2], cr: [0, 50], pn: [0.5, 3] }, t: { tt: [0.3, 3], hp: [0.5, 3], ar: [0.5, 3] }, e: { sp: [0.5, 3], hp: [0.5, 3] }, k: { htm: [0.3, 3], rk: [0, 95], sp: [0.5, 3] } };
// множители модулей у конкретного танка: <модуль><уровень>_<параметр>, например g2_dm
for (const m in MP_KEYS) for (const L of '23') for (const f in MP_KEYS[m]) TS_KEYS[m + L + '_' + f] = MP_KEYS[m][f];
// экономика: ec:main — награды за бой и цены по умолчанию
const EC_KEYS = { xpd: [1, 1000], cod: [1, 10000], ptg: [0, 5], rwmin: [0, 1], first: [0, 5], f2: [0, 1e7], f3: [0, 1e7], xb: [1, 1e6], xg: [1, 5], gdv: [0.1, 100], mx2: [0, 5], mx3: [0, 5], xfx: [1, 10000], rpb: [0, 1e5], rpg: [1, 3], rep: [0, 1000] };
const SQL_TSTATS = 'CREATE TABLE IF NOT EXISTS tk_tstats (id TEXT PRIMARY KEY, data TEXT NOT NULL, t INTEGER, by TEXT)';
let tsCache = null, tsAt = 0;
async function tsTables(env) { await dbEnsure(env); }
// Рабочая копия настроек лежит в D1 (её читает и пишет только админка). Игра и сервер берут ОПУБЛИКОВАННУЮ копию — файл config.json из репозитория (GitHub Pages):
// так чтение настроек не тратит лимит базы. Пока файла нет (до первой публикации), вместо него временно читается база.
async function tsWork(env) {
  const m = {};
  try {
    await tsTables(env);
    for (const r of (await env.DB.prepare('SELECT id, data FROM tk_tstats').all()).results || []) { try { m[r.id] = JSON.parse(r.data); } catch (e) { /* битая запись */ } }
  } catch (e) { /* без таблицы — стандартные значения */ }
  return m;
}
const SQL_CFG = 'CREATE TABLE IF NOT EXISTS tk_cfg (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER)';
async function cfgWork(env) {
  const m = {};
  try {
    await dbEnsure(env);
    for (const r of (await env.DB.prepare('SELECT k, v FROM tk_cfg').all()).results || []) if (CFG_DEF[r.k]) m[r.k] = r.v;
  } catch (e) { /* без таблицы — значения Cloudflare */ }
  return m;
}
let pubCache = null, pubAt = 0;
async function pubConfig(env) {
  const ttl = pubCache && pubCache.src === 'file' ? 300000 : 120000;
  if (pubCache && Date.now() - pubAt < ttl) return pubCache;
  try {
    const u = new URL(String(env.GAME_URL || '').split('#')[0]);
    if (!u.pathname.endsWith('/') && !/\.[a-z0-9]+$/i.test(u.pathname)) u.pathname += '/';
    const r = await fetch(new URL('config.json', u).href, { cf: { cacheTtl: 120 } });
    if (r.ok) {
      const j = await r.json();
      if (j && typeof j.tstats === 'object' && typeof j.cfg === 'object') { pubCache = { ts: j.tstats, cfg: j.cfg, cos: j.cos && typeof j.cos === 'object' ? j.cos : null, ach: Array.isArray(j.ach) && j.ach.length ? j.ach.map(achClean).filter(Boolean) : null, v: j.v || 0, src: 'file' }; pubAt = Date.now(); return pubCache; }
    }
  } catch (e) { /* файла нет или сайт недоступен */ }
  if (pubCache && pubCache.src === 'file') { pubAt = Date.now() - 240000; return pubCache; } // сайт не ответил: держим прошлую копию, повторим через минуту
  pubCache = { ts: await tsWork(env), cfg: await cfgWork(env), cos: null, v: 0, src: 'db' };
  pubAt = Date.now();
  return pubCache;
}
async function tsAll(env) { return (await pubConfig(env)).ts; }
async function apiTStats(req, env, json) { // публично: игра берёт правки при запуске
  if (!env.DB) return json({ stats: {} });
  return json({ stats: await tsAll(env) });
}
async function apiAdminConfig(req, env, json) { // рабочая копия настроек для админки и выгрузка в config.json
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const pub = await pubConfig(env);
  return json({ ok: true, v: Date.now(), tstats: await tsWork(env), cfg: await cfgWork(env), cos: await cosWork(env), builtin: COS, ach: await achWork(env), achDef: ACH_DEF.map(achObj), pub: { src: pub.src, v: pub.v, cos: !!pub.cos, ach: !!pub.ach } });
}
// Публикация настроек одной кнопкой: воркер собирает config.json из рабочей копии и коммитит в репозиторий сайта (GitHub Contents API)
// Нужен секрет GITHUB_TOKEN (fine-grained токен с правом Contents: Read and write на один этот репозиторий). Репозиторий берётся из GAME_URL (https://<владелец>.github.io/<репо>/); при необходимости задаётся GITHUB_REPO = владелец/репо, ветка GITHUB_BRANCH (по умолчанию main).
function b64utf8(s) { const b = new TextEncoder().encode(s); let o = ''; for (let i = 0; i < b.length; i += 8192) o += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return btoa(o); }
async function publishNow(env) { // собрать config.json из рабочей копии и закоммитить его в репозиторий сайта
  if (!env.GITHUB_TOKEN) return { error: 'no_token', status: 400 };
  let repo = String(env.GITHUB_REPO || '').trim();
  if (!repo) { try { const u = new URL(String(env.GAME_URL || '').split('#')[0]); const o = u.hostname.split('.')[0], n = u.pathname.split('/').filter(Boolean)[0]; if (u.hostname.endsWith('.github.io') && n) repo = o + '/' + n; } catch (e) { /* ниже ошибка */ } }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: 'no_repo', status: 400 };
  const branch = String(env.GITHUB_BRANCH || 'main').trim() || 'main', path = 'config.json';
  const ts = await tsWork(env), cfg = await cfgWork(env), cos = await cosWork(env), ach = await achWork(env), v = Date.now();
  const text = JSON.stringify({ v, tstats: ts, cfg, cos: cos || {}, ach, builtin: COS });
  const api = 'https://api.github.com/repos/' + repo + '/contents/' + path;
  const hd = { Authorization: 'Bearer ' + env.GITHUB_TOKEN, 'User-Agent': 'rust-amigos-worker', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  let st = 0;
  for (let i = 0; i < 2; i++) { // второй заход — если файл успели изменить между чтением и записью
    let sha;
    const g = await fetch(api + '?ref=' + encodeURIComponent(branch), { headers: hd });
    if (g.ok) { try { sha = (await g.json()).sha; } catch (e) { /* без sha */ } } else if (g.status !== 404) return { error: 'github_' + g.status, status: 502 };
    const body = { message: 'Настройки из админки', content: b64utf8(text), branch };
    if (sha) body.sha = sha;
    const p = await fetch(api, { method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, hd), body: JSON.stringify(body) });
    st = p.status;
    if (p.ok) {
      pubCache = { ts, cfg, cos: cos || {}, ach: ach.length ? ach : null, v, src: 'file' }; pubAt = Date.now(); // сервер сразу работает по новым настройкам, не ждёт обновления сайта
      return { ok: true, v, tstats: ts, cfg, cos: cos || {} };
    }
    if (st !== 409 && st !== 422) break;
  }
  return { error: 'github_' + st, status: 502 };
}
async function apiAdminPublish(req, env, json) {
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const r = await publishNow(env);
  if (r.error) return json({ error: r.error }, r.status || 502);
  return json(r);
}
async function adminAuth(req, env, json) {
  const s = await session(req, env);
  if (!s) return { err: json({ error: 'unauthorized' }, 401) };
  if (!env.DB) return { err: json({ error: 'no_db' }, 503) };
  const bm = (await banMap(env))[s.sid]; // забаненный админ теряет панель, даже если он в BOSS_ADMIN_IDS
  if (bm) return { err: json({ error: 'banned', until: bm.until, reason: bm.reason }, 403) };
  const lvl = await adminLevel(env, s.sid);
  if (!lvl) return { err: json({ error: 'forbidden' }, 403) };
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  return { s, lvl, body };
}
async function apiAdminMe(req, env, json) {
  const a = await adminAuth(req, env, json);
  return a.err || json({ admin: true });
}
// ===== Настройки экономики из игры: хранятся в D1 и перекрывают переменные Cloudflare (убрать правку = вернуть значение из Cloudflare или стандартное) =====
const CFG_DEF = {
  CHEST_GEMS: { l: 'Цена сундука, 💎', k: 'int', min: 1, max: 100000, d: '30' },
  KEY_GEMS: { l: 'Цена ключа, 💎', k: 'int', min: 1, max: 100000, d: '20' },
  NICK_GEMS: { l: 'Цена смены ника, 💎 (первая бесплатно)', k: 'int', min: 0, max: 100000, d: '50' },
  BOSS_PRICES: { l: 'Сброс попыток босса, 🪙 (каждый следующий дороже)', k: 'list', max: 10, d: '1000,1500,2250' },
  BOSS_GEM_PRICES: { l: 'Докупка попыток босса, 💎 (по порядку)', k: 'list', max: 10, d: '15,25,40,60,90' },
  BOSS_RATE: { l: 'Урон босса за 1 🪙', k: 'int', min: 1, max: 1000000, d: '300' },
  BOSS_DAY_CAP: { l: 'Дневной лимит урона (доля здоровья босса, 1000 = без лимита)', k: 'float', min: 0.001, max: 1000, d: '0.15' },
  BOSS_MAX_SEC: { l: 'Длительность боя с боссом, с', k: 'int', min: 10, max: 600, d: '120' },
  DQ_KEY_CHANCE: { l: 'Шанс ключа за 3 задания (0–1)', k: 'float', min: 0, max: 1, d: '0.5' },
  YM_GEMS_PER_RUB: { l: 'Кристаллов за 1 ₽', k: 'float', min: 0.01, max: 1000, d: '5' },
  INV_STARTER: { l: 'Стартовый набор (щит, залп, двойная, ремкомплект) новому игроку', k: 'int', min: 0, max: 100, d: '3' },
  TANK_WAVE_SECONDS: { l: 'Минимум секунд на волну (защита рейтинга)', k: 'float', min: 1, max: 120, d: '12' },
};
let cfgCache = null, cfgAt = 0;
async function cfgAll(env) { return (await pubConfig(env)).cfg; }
function cfgClean(key, raw) { // вернёт строку-значение или null, если не подходит
  const d = CFG_DEF[key], s = String(raw).trim();
  if (d.k === 'list') {
    const a = s.split(',').map((x) => Math.round(Number(x))).filter((x) => x > 0 && x <= 1e7).slice(0, d.max);
    return a.length ? a.join(',') : null;
  }
  const n = Number(s);
  if (!s || !Number.isFinite(n)) return null;
  const c = Math.min(d.max, Math.max(d.min, n));
  return String(d.k === 'int' ? Math.round(c) : Math.round(c * 1000) / 1000);
}
async function apiAdminCfg(req, env, json) {
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  if (a.body.set) {
    for (const key of Object.keys(a.body.set)) {
      if (!CFG_DEF[key]) continue;
      const raw = a.body.set[key];
      if (raw === null || String(raw).trim() === '') { await env.DB.prepare('DELETE FROM tk_cfg WHERE k = ?1').bind(key).run(); continue; }
      const v = cfgClean(key, raw);
      if (v === null) return json({ error: 'bad_value', key }, 400);
      await env.DB.prepare('INSERT INTO tk_cfg (k, v, t) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET v = excluded.v, t = excluded.t').bind(key, v, Date.now()).run();
    }
    pubCache = null;
  }
  const over = await cfgWork(env), items = Object.keys(CFG_DEF).map((k) => ({ k, l: CFG_DEF[k].l, d: CFG_DEF[k].d, cf: (env.__base || env)[k] === undefined ? '' : String((env.__base || env)[k]), v: over[k] === undefined ? '' : over[k] }));
  return json({ ok: true, items });
}
// ===== Украшения, созданные в игре: описание (цвета, эффекты, картинка из папки img/cos/ репозитория) хранится на сервере =====
const COS_KIND = {
  fr: { ring: [0, 10], bolts: [0, 24], len: [0, 1], width: [0.5, 6], imgScale: [1, 2.5], spin: [0, 120], pulse: 'b' },
  dc: { arcs: [0, 12], bolts: [0, 16], sparks: [0, 24], len: [0, 1], width: [0.5, 6], imgScale: [1, 3], spin: [0, 120], pulse: 'b' },
  bg: { edge: 'b', bolts: 'b', sheen: 'b', imgDim: [0, 1], lay: 'b', ar: [0.2, 20], ax: [0, 1], ay: [0, 1], az: [0.1, 1.5], nx: [0, 1], ny: [0, 1], nz: [0.4, 3], tx: [0, 1], ty: [0, 1] }, // lay — карточка целиком; ar — пропорции картинки; ax/ay/az — аватар, nx/ny/nz — ник, tx/ty — титул (доли картинки)
  rl: { hide: 'b', reward: 'b', lock: 'b' }, // роль: название, цвет, значок, связанная роль Discord (dcid); hide — не показывать в профиле; reward — можно выдавать; lock — выдача из игры запрещена
  sg: { cn: [0, 5], w: [0.8, 3.5], gap: [2.5, 6], lw: [0.5, 3], glow: 'b' }, // погон титула: форма, цвета, шевроны (shape, bg, ln, ch, st, top — ниже в cosClean)
  av: { free: 'b', def: 'b' }, // аватар: только картинка из img/avatar/; free — доступен всем; def — заглушка по умолчанию (одна), её видят те, кто ничего не выбрал
};
let cosdCache = null, cosdAt = 0;
const SQL_COSDEF = 'CREATE TABLE IF NOT EXISTS tk_cosdef (id TEXT PRIMARY KEY, name TEXT, data TEXT, t INTEGER)';
const cosTable = (env) => dbEnsure(env);
async function cosWork(env) { // рабочая копия описаний украшений (D1): для админки и выгрузки в config.json
  const m = {};
  try {
    await cosTable(env);
    for (const r of (await env.DB.prepare('SELECT id, name, data FROM tk_cosdef').all()).results || []) { try { m[r.id] = { n: r.name, d: JSON.parse(r.data) }; } catch (e) { /* битая запись */ } }
  } catch (e) { /* таблицы нет */ }
  return m;
}
async function cosDefs(env) { // опубликованные описания (config.json); пока их в файле нет — база с кешем 5 минут
  const pub = await pubConfig(env);
  if (pub.cos) return pub.cos;
  if (cosdCache && Date.now() - cosdAt < 300000) return cosdCache;
  cosdCache = await cosWork(env); cosdAt = Date.now();
  return cosdCache;
}
const HEX = /^#[0-9a-fA-F]{6}$/;
function cosClean(kind, d) { // оставляем только известные параметры и ограничиваем значения
  const out = {}, sch = COS_KIND[kind];
  if (kind === 'rl') {
    out.color = HEX.test(String(d.color || '')) ? d.color : '#99aab5';
    out.icon = Array.from(String(d.icon || '').trim()).slice(0, 2).join('');
    if (/^\d{5,25}$/.test(String(d.dcid || ''))) out.dcid = String(d.dcid);
    if (d.hide) out.hide = true; // не показывать в профиле
    if (d.lock) out.lock = true; // запрещено выдавать и снимать из игры (в т.ч. в Discord)
    if (d.reward && !d.lock) out.reward = true; // можно выдавать вручную и давать наградой
    if (Array.isArray(d.gives)) out.gives = [...new Set(d.gives.map(String).filter((i) => /^(fr|dc|bg|av):[a-z0-9_]{1,16}$/.test(i)))].slice(0, 30); // украшения, которые получают все обладатели роли
    return out;
  }
  if (kind === 'sg') {
    const pick = (v, list, def) => (list.includes(String(v)) ? String(v) : def);
    out.shape = pick(d.shape, ['strap', 'plate', 'rhomb', 'medal', 'ribbon'], 'strap');
    out.top = pick(d.top, ['dot', 'star', 'crown', 'laurel', 'none'], 'dot');
    for (const [k, def] of [['bg', '#141c2e'], ['ln', '#4f9dff'], ['ch', '#4f9dff'], ['st', '#f2c14e']]) out[k] = HEX.test(String(d[k] || '')) ? d[k] : def;
    for (const k of Object.keys(sch)) {
      if (d[k] === undefined || d[k] === null || d[k] === '') continue;
      if (sch[k] === 'b') { out[k] = !!d[k]; continue; }
      const v = Number(d[k]);
      if (Number.isFinite(v)) out[k] = Math.round(Math.min(sch[k][1], Math.max(sch[k][0], v)) * 100) / 100;
    }
    if (out.cn !== undefined) out.cn = Math.round(out.cn);
    return out;
  }
  if (Array.isArray(d.colors)) { const c = d.colors.map(String).filter((x) => HEX.test(x)).slice(0, 6); if (c.length) out.colors = c; }
  if (!out.colors) out.colors = ['#4fc3ff', '#b07cff', '#ff5fd2', '#ffd24a'];
  if (HEX.test(String(d.glow || ''))) out.glow = d.glow;
  const sp = Number(d.speed); if (Number.isFinite(sp)) out.speed = Math.min(30, Math.max(0.3, sp));
  for (const k of Object.keys(sch)) {
    if (d[k] === undefined || d[k] === null || d[k] === '') continue;
    if (sch[k] === 'b') { out[k] = !!d[k]; continue; }
    const v = Number(d[k]);
    if (Number.isFinite(v)) out[k] = Math.round(Math.min(sch[k][1], Math.max(sch[k][0], v)) * 1000) / 1000;
  }
  const im = String(d.img || ''), dir = kind === 'av' ? 'avatar' : 'cos';
  if (new RegExp('^img\\/' + dir + '\\/[A-Za-z0-9_\\-\\/.]{1,80}\\.(png|webp|gif|jpg|jpeg|svg)$').test(im) && im.indexOf('..') < 0) out.img = im;
  if (kind === 'av') { delete out.colors; if (out.def) out.free = true; }
  return out;
}
// Аватары: адрес картинки на сайте, заглушка для тех, у кого нет своего аватара
const siteBase = (env) => String(env.SITE_URL || 'https://pinachet164-design.github.io/rust-mahjong/').replace(/\/?$/, '/');
function avUrl(env, defs, id) { const x = defs[id]; return x && x.d && x.d.img && id.startsWith('av:') ? siteBase(env) + x.d.img : ''; }
// бесплатные аватары; первым идёт заглушка: отмеченная «по умолчанию», иначе с кодом default, иначе первый по алфавиту
function avFree(defs) { const w = (k) => (defs[k].d.def ? 0 : k === 'av:default' ? 1 : 2); return Object.keys(defs).filter((k) => k.startsWith('av:') && defs[k].d && defs[k].d.free && defs[k].d.img).sort((a, b) => w(a) - w(b) || (a < b ? -1 : 1)); }
// Какой аватар показывать: выбранный → заглушка (первый бесплатный). Картинки из аккаунтов не показываются никому;
// они используются только пока в админке ещё не создан ни один бесплатный аватар.
function avPick(env, defs, eq, native) {
  const u = eq ? avUrl(env, defs, eq) : '';
  if (u) return u;
  const f = avFree(defs);
  return f.length ? avUrl(env, defs, f[0]) : (native || '');
}
// Ник и аватар, которые видят все: свой ник (если задан) и аватар из набора
async function effLook(env, acc, n, a) {
  try {
    if (!env.DB) return { n, a };
    await pfTables(env);
    const pr = await pfRow(env, acc);
    return { n: pr.nick || n, a: avPick(env, await cosDefs(env), pr.av, a) };
  } catch (e) { return { n, a }; }
}
async function apiCosDefs(req, env, json) { // публично: игра берёт описания при запуске
  const defs = env.DB ? await cosDefs(env) : {};
  return json({ defs, builtin: COS });
}
// Найти игрока: номер аккаунта, свой ник или имя в рейтинге Танчиков (должно быть однозначным)
async function findPlayer(env, who) {
  who = String(who || '').trim();
  if (!who) return { error: 'no_player' };
  await pfTables(env);
  if (/^(\d{5,20}|[gd][0-9]{3,30})$/.test(who)) { const r = await env.DB.prepare('SELECT nick FROM pf_prof WHERE sid = ?1').bind(who).first(); return { sid: who, nick: (r && r.nick) || '' }; }
  const r = await env.DB.prepare('SELECT sid, nick FROM pf_prof WHERE nick_lc = ?1').bind(who.toLowerCase()).first();
  if (r) return { sid: r.sid, nick: r.nick };
  try {
    const q = (await env.DB.prepare('SELECT DISTINCT id, n FROM tk_rate WHERE lower(n) = ?1 LIMIT 3').bind(who.toLowerCase()).all()).results || [];
    if (q.length === 1) return { sid: q[0].id, nick: q[0].n };
    if (q.length > 1) return { error: 'ambiguous' };
  } catch (e) { /* таблицы ещё нет */ }
  return { error: 'no_player' };
}
// Журнал выдачи из админки
async function admTables(env) { await dbEnsure(env); }
async function admLog(env, adm, sid, kind, item, n, note) {
  try {
    await admTables(env);
    let nick = '';
    if (sid) { const r = await env.DB.prepare('SELECT nick FROM pf_prof WHERE sid = ?1').bind(sid).first(); nick = (r && r.nick) || ''; }
    await env.DB.prepare('INSERT INTO adm_log (t, adm, sid, nick, kind, item, n, note) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)').bind(Date.now(), adm, sid, nick, kind, item, n, note).run();
  } catch (e) { /* журнал не должен ломать выдачу */ }
}
async function apiAdminAch(req, env, json) { // редактор достижений: рабочая копия в D1 (tk_achdef), в игру попадает после «Опубликовать»
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const b = a.body || {};
  const cur = await achWork(env), inited = (await env.DB.prepare("SELECT 1 AS x FROM tk_achdef WHERE id = '_init'").first()) != null;
  const put = (o) => env.DB.prepare('INSERT INTO tk_achdef (id, data, t) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET data = excluded.data, t = excluded.t').bind(o.id, JSON.stringify(o), Date.now());
  const seed = () => (inited ? [] : [put({ id: '_init' }), ...cur.map(put)]); // первое изменение: стандартный список переносится в базу целиком
  if (b.save) {
    const o = achClean(b.save);
    if (!o) return json({ error: 'bad_data' }, 400);
    if (!b.edit && cur.some((q) => q.id === o.id)) return json({ error: 'exists' }, 400);
    if (b.edit && !cur.some((q) => q.id === o.id)) return json({ error: 'not_found' }, 404);
    await env.DB.batch([...seed(), put(o)]);
  } else if (b.del) {
    const id = String(b.del);
    if (!cur.some((q) => q.id === id)) return json({ error: 'not_found' }, 404);
    await env.DB.batch([...seed(), env.DB.prepare('DELETE FROM tk_achdef WHERE id = ?1').bind(id)]);
  } else if (b.reset) {
    await env.DB.prepare('DELETE FROM tk_achdef').run();
  }
  achCache = null;
  return json({ ok: true, ach: await achWork(env), achDef: ACH_DEF.map(achObj) });
}
async function apiAdminCos(req, env, json) {
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const b = a.body || {};
  await cosWork(env);
  if (b.save) {
    const s = b.save, kind = String(s.kind || ''), slug = String(s.slug || '').toLowerCase();
    if (!COS_KIND[kind] || !/^[a-z0-9_]{1,16}$/.test(slug) || slug === 'bp') return json({ error: 'bad_id' }, 400);
    const name = String(s.name || '').trim().slice(0, 40);
    if (!name) return json({ error: 'no_name' }, 400);
    if (kind === 'av' && !cosClean('av', s.data || {}).img) return json({ error: 'no_img' }, 400);
    if (kind === 'rl') { // одна роль Discord — одна игровая роль, иначе обладатели одной окажутся обладателями другой
      const dcid = cosClean('rl', s.data || {}).dcid;
      if (dcid) for (const [id, x] of Object.entries(await cosWork(env))) if (id.startsWith('rl:') && id !== kind + ':' + slug && x.d && x.d.dcid === dcid) return json({ error: 'dc_dup', who: x.n }, 400);
    }
    await env.DB.prepare('INSERT INTO tk_cosdef (id, name, data, t) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data, t = excluded.t').bind(kind + ':' + slug, name, JSON.stringify(cosClean(kind, s.data || {})), Date.now()).run();
    cosdCache = null; pubCache = null;
    if (kind === 'av' && cosClean('av', s.data || {}).def) { // заглушка одна: у остальных аватаров флаг снимаем
      for (const [id, x] of Object.entries(await cosWork(env))) {
        if (id.startsWith('av:') && id !== kind + ':' + slug && x.d && x.d.def) await env.DB.prepare('UPDATE tk_cosdef SET data = ?2 WHERE id = ?1').bind(id, JSON.stringify({ ...x.d, def: false })).run();
      }
      cosdCache = null; pubCache = null;
    }
  }
  if (b.del) {
    const id = String(b.del);
    if (!/^(fr|dc|bg|av|rl|sg):[a-z0-9_]{1,16}$/.test(id) || COS[id]) return json({ error: 'bad_id' }, 400);
    await env.DB.prepare('DELETE FROM tk_cosdef WHERE id = ?1').bind(id).run();
    cosdCache = null; pubCache = null;
  }
  if (b.dcroles) { // список ролей сервера Discord для привязки
    if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return json({ error: 'no_bot' }, 400);
    try {
      const r = await dcApi(env, 'GET', '/guilds/' + env.DISCORD_GUILD_ID + '/roles');
      if (!r.ok) return json({ error: 'dc_err', status: r.status }, 502);
      const roles = (await r.json()).filter((x) => x.id !== env.DISCORD_GUILD_ID && !x.managed).sort((p, q) => q.position - p.position)
        .map((x) => ({ id: x.id, n: String(x.name).slice(0, 40), c: x.color ? '#' + x.color.toString(16).padStart(6, '0') : '#99aab5' }));
      return json({ ok: true, roles, beta: env.DISCORD_ROLE_BETA || '' });
    } catch (e) { return json({ error: 'dc_err' }, 502); }
  }
  if (b.dcnew) { // создать роль на сервере Discord
    if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return json({ error: 'no_bot' }, 400);
    const nm = String(b.dcnew.name || '').trim().slice(0, 40), col = HEX.test(String(b.dcnew.color || '')) ? parseInt(b.dcnew.color.slice(1), 16) : 0;
    if (!nm) return json({ error: 'no_name' }, 400);
    try {
      const r = await fetch('https://discord.com/api/v10/guilds/' + env.DISCORD_GUILD_ID + '/roles', { method: 'POST', headers: { Authorization: 'Bot ' + env.DISCORD_BOT_TOKEN, 'Content-Type': 'application/json', 'X-Audit-Log-Reason': 'rust-amigos role' }, body: JSON.stringify({ name: nm, color: col, mentionable: false }) });
      if (r.status === 403) return json({ error: 'dc_perm' }, 502);
      if (!r.ok) return json({ error: 'dc_err', status: r.status }, 502);
      const j = await r.json();
      await admLog(env, a.s.sid, '', 'dcrole', nm, 1, 'создана роль Discord');
      return json({ ok: true, id: j.id });
    } catch (e) { return json({ error: 'dc_err' }, 502); }
  }
  if (b.holders || b.takeone || b.takeall) { // у кого роль записана в игре; убрать запись можно без изменений в Discord
    const id = String(b.holders || b.takeone?.id || b.takeall || '');
    const rd = (await cosWork(env))[id];
    if (!id.startsWith('rl:') || !rd) return json({ error: 'bad_item' }, 400);
    const drop = async (sid) => {
      await cosTake(env, sid, id);
      for (const g of rd.d.gives || []) {
        if (await env.DB.prepare("SELECT 1 AS x FROM pf_cos WHERE sid = ?1 AND item = ?2 AND src LIKE 'role:%'").bind(sid, g).first()) await cosTake(env, sid, g);
      }
    };
    if (b.takeone) {
      const one = String(b.takeone.sid || '');
      const dn = await adminTargetDeny(env, one, a.lvl, { admin: 'cos_admin', owner: 'cos_owner' });
      if (dn) return json({ error: dn }, 400);
      await drop(one); await admLog(env, a.s.sid, one, 'cos', id, -1, 'запись убрана, Discord не менялся');
    }
    if (b.takeall) {
      const all = (await env.DB.prepare('SELECT sid FROM pf_cos WHERE item = ?1').bind(id).all()).results || [];
      let skip = 0; // защищённых обладателей оставляем: админа своего уровня и выше убирает только главный
      for (const r of all) {
        if (await adminTargetDeny(env, r.sid, a.lvl, { admin: 1, owner: 1 })) { skip++; continue; }
        await drop(r.sid);
      }
      await admLog(env, a.s.sid, '', 'cos', id, -(all.length - skip), 'убрано у всех, Discord не менялся' + (skip ? '; администраторы пропущены: ' + skip : ''));
    }
    const rows = (await env.DB.prepare('SELECT c.sid, c.src, c.t, p.nick FROM pf_cos c LEFT JOIN pf_prof p ON p.sid = c.sid WHERE c.item = ?1 ORDER BY c.t DESC LIMIT 300').bind(id).all()).results || [];
    return json({ ok: true, holders: rows });
  }
  if (b.betaall) { // роль всем, кто уже получил бета-тестера от бота (в Discord ничего не меняем — она у них уже есть)
    const id = String(b.betaall);
    const bd = (await cosWork(env))[id];
    if (!id.startsWith('rl:') || !bd) return json({ error: 'bad_item' }, 400);
    if (!env.DISCORD_ROLE_BETA || bd.d.dcid !== env.DISCORD_ROLE_BETA) return json({ error: 'not_beta' }, 400); // только роль, связанная с Discord-ролью бета-тестера
    await pfTables(env); await tkTables(env);
    const rows = (await env.DB.prepare('SELECT acc FROM dc_beta').all()).results || [];
    if (bd.d.lock) return json({ error: 'role_locked' }, 400);
    for (const r of rows) await cosGrant(env, r.acc, [id], 'beta', true);
    await admLog(env, a.s.sid, '', 'cos', id, rows.length, 'всем бета-тестерам');
    return json({ ok: true, n: rows.length });
  }
  if (b.log) {
    await admTables(env);
    return json({ ok: true, log: (await env.DB.prepare('SELECT t, adm, sid, nick, kind, item, n, note FROM adm_log ORDER BY id DESC LIMIT 60').all()).results || [] });
  }
  if (b.give || b.take) {
    const g = b.give || b.take, id = String(g.id || '');
    const defs = await cosWork(env);
    if (!(COS[id] || defs[id])) return json({ error: 'bad_item' }, 400);
    const f = await findPlayer(env, g.who);
    if (f.error) return json({ error: f.error }, f.error === 'ambiguous' ? 409 : 404);
    const sid = f.sid;
    if (b.take) { // изъятие — то же наказание: у админа своего уровня и выше забирает только главный
      const dn = await adminTargetDeny(env, sid, a.lvl, { admin: 'cos_admin', owner: 'cos_owner' });
      if (dn) return json({ error: dn }, 400);
    }
    let dc = '', already = false;
    if (b.give) {
      // Украшение и роль — отметка «есть / нет»: второй раз не начисляем и не пишем строку в журнал
      const had = await env.DB.prepare('SELECT src FROM pf_cos WHERE sid = ?1 AND item = ?2').bind(sid, id).first();
      if (had) {
        already = true;
        // пришло от роли — закрепляем за игроком, чтобы предмет не пропал при снятии роли (без записи в журнал)
        if (String(had.src || '').startsWith('role:')) await env.DB.prepare("UPDATE pf_cos SET src = 'admin' WHERE sid = ?1 AND item = ?2").bind(sid, id).run();
      } else {
        dc = (await cosGrant(env, sid, [id], 'admin'))[id] || '';
        if (dc === 'locked' || dc === 'not_reward') return json({ error: 'role_' + dc }, 400);
      }
    }
    else {
      await cosTake(env, sid, id);
      if (id.startsWith('rl:') && defs[id]) {
        for (const g of defs[id].d.gives || []) { // украшения, выданные этой ролью (а не вручную)
          if (await env.DB.prepare("SELECT 1 AS x FROM pf_cos WHERE sid = ?1 AND item = ?2 AND src LIKE 'role:%'").bind(sid, g).first()) await cosTake(env, sid, g);
        }
        if (defs[id].d.dcid && !defs[id].d.lock) dc = await dcSetRole(env, sid, defs[id].d.dcid, false);
      }
    }
    if (already) return json({ ok: true, sid, already: true }); // ничего не изменилось — ни журнала, ни Discord
    await admLog(env, a.s.sid, sid, 'cos', id, b.give ? 1 : -1, dc ? 'Discord: ' + dc : '');
    return json({ ok: true, sid, dc });
  }
  if (b.grant) { // предметы инвентаря: кристаллы, ключи, сундуки, щиты, залпы, двойная стрельба (отрицательное число — забрать)
    const g = b.grant, item = String(g.item || ''), n = Math.trunc(Number(g.n));
    if (!INV_ITEMS.includes(item) || !Number.isFinite(n) || n === 0 || Math.abs(n) > 100000) return json({ error: 'bad_data' }, 400);
    const f = await findPlayer(env, g.who);
    if (f.error) return json({ error: f.error }, f.error === 'ambiguous' ? 409 : 404);
    if (n < 0) { // забрать у админа своего уровня и выше может только главный; выдача разрешена всем
      const dn = await adminTargetDeny(env, f.sid, a.lvl, { admin: 'inv_admin', owner: 'inv_owner' });
      if (dn) return json({ error: dn }, 400);
    }
    await invTables(env);
    const op = 'adm:' + crypto.randomUUID().slice(0, 18);
    if (n > 0) await invAdd(env, f.sid, op, item, n);
    else if (!(await invSpend(env, f.sid, op, item, -n))) return json({ error: 'not_enough', have: (await invBal(env, f.sid))[item] }, 400);
    await admLog(env, a.s.sid, f.sid, 'inv', item, n, '');
    return json({ ok: true, sid: f.sid, nick: f.nick, items: await invBal(env, f.sid) });
  }
  const rlc = {};
  try { for (const r of (await env.DB.prepare("SELECT item, COUNT(*) AS n FROM pf_cos WHERE item LIKE 'rl:%' GROUP BY item").all()).results || []) rlc[r.item] = r.n; } catch (e) { /* нет таблицы */ }
  return json({ ok: true, defs: await cosWork(env), builtin: COS, beta: env.DISCORD_ROLE_BETA || '', rlc });
}
async function apiAdminEvent(req, env, json) { // те же действия, что у ссылки /boss/admin и команды /боссадмин: list, new, set, hp, stop, start, end, del, award
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const b = {};
  for (const k of Object.keys(a.body || {})) b[k] = typeof a.body[k] === 'number' ? String(a.body[k]) : a.body[k];
  return json(await bossAdmin(env, b));
}

// Потолок урона за попытку: урон в секунду танка × множитель (боеприпасы, модули, навыки) × время боя (не больше BOSS_MAX_SEC)
const BOSS_CAP_ON = false; // проверка урона за бой выключена по решению владельца 11.12.2026: легальные правки ТТХ в админке упирались в потолок. Поставить true — включить обратно
async function bossCap(env, tank, sec) {
  if (!BOSS_CAP_ON) return Number.MAX_SAFE_INTEGER; // проверка выключена: потолка нет, дневной лимит BOSS_DAY_CAP работает
  const m = /^([lmh])(\d{1,2})/.exec(tank), base = m && BOSS_TANK[m[1] + m[2]];
  if (!base) return 0;
  const o = (await tsAll(env))[String(tank).toLowerCase()] || {}, st = [o.dm !== undefined ? o.dm / 10 : base[0], o.cd !== undefined ? o.cd : base[1]]; // правки админа учитываются
  const k = Number(env.BOSS_CAP_K) || 1.2, max = Number(env.BOSS_MAX_SEC) || 120;
  return Math.floor((st[0] * 10 / st[1]) * k * Math.min(max, Math.max(0, sec)));
}
async function apiBossFinish(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  const r = await verify(body.run, env.SESSION_SECRET), dmg = Number(body.dmg);
  if (!r || r.k !== 'b' || r.sid !== s.sid) return json({ error: 'bad_run' }, 400);
  if (!Number.isInteger(dmg) || dmg < 0) return json({ error: 'bad_data' }, 400);
  await bossTables(env);
  const claim = await env.DB.prepare('UPDATE tk_boss_run SET fin = 1 WHERE id = ?1 AND sid = ?2 AND fin = 0').bind(r.id, s.sid).run();
  if (!(claim.meta && claim.meta.changes)) return json({ error: 'already_done' }, 400);
  const e = await bossEvent(env, r.eid);
  if (!e) return json({ error: 'no_event' }, 404);
  const day0 = bossDay(), dRow = (await env.DB.prepare('SELECT dmg FROM tk_boss_day WHERE eid = ?1 AND sid = ?2 AND day = ?3').bind(e.id, s.sid, day0).first()) || { dmg: 0 }, dayLeft = Math.max(0, bossDayCap(env, e) - (dRow.dmg || 0));
  const cap = await bossCap(env, r.tank, (Date.now() - r.t) / 1000), want = Math.min(dmg, cap, dayLeft);
  let applied = 0, hpNow = e.hp_now;
  for (let i = 0; i < 4 && want > 0; i++) { // общий пул здоровья: вычитаем по защите от одновременных попаданий
    const cur = await env.DB.prepare('SELECT hp_now, state FROM tk_event WHERE id = ?1').bind(e.id).first();
    if (!cur || cur.hp_now <= 0 || cur.state === 'off') { hpNow = cur ? cur.hp_now : 0; break; }
    const a = Math.min(want, cur.hp_now), u = await env.DB.prepare('UPDATE tk_event SET hp_now = hp_now - ?1 WHERE id = ?2 AND hp_now = ?3').bind(a, e.id, cur.hp_now).run();
    if (u.meta && u.meta.changes) { applied = a; hpNow = cur.hp_now - a; break; }
  }
  let died = false;
  if (hpNow <= 0) { const u2 = await env.DB.prepare("UPDATE tk_event SET state = 'end', dead_t = ?2 WHERE id = ?1 AND hp_now <= 0 AND state <> 'end'").bind(e.id, Date.now()).run(); died = !!(u2.meta && u2.meta.changes); }
  if (applied > 0) {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO tk_boss_dmg (eid, sid, n, a, dmg, runs) VALUES (?1, ?2, ?3, ?4, ?5, 1) ON CONFLICT(eid, sid) DO UPDATE SET dmg = dmg + excluded.dmg, runs = runs + 1, n = excluded.n, a = excluded.a').bind(e.id, s.sid, s.n || '', s.a || '', applied),
      env.DB.prepare('INSERT INTO tk_boss_day (eid, sid, day, used, resets, dmg) VALUES (?1, ?2, ?3, 0, 0, ?4) ON CONFLICT(eid, sid, day) DO UPDATE SET dmg = COALESCE(dmg, 0) + excluded.dmg').bind(e.id, s.sid, day0, applied),
      env.DB.prepare('INSERT OR IGNORE INTO tk_ledger (sid, op, d, t) VALUES (?1, ?2, ?3, ?4)').bind(season(env, 'TANK_PROGRESS_SEASON') + '|' + s.sid, 'boss:' + e.id.slice(0, 20) + ':' + r.id, Math.floor(applied / bossRate(env)), Date.now()),
    ]);
  }
  if (died) { try { await cosAward(env, e.id); } catch (x) { /* можно выдать позже: /boss/admin?do=award */ } }
  const drops = await bossDrops(env, s, e, r.id, applied);
  return json({ drops, dmg, applied, capped: dmg > cap, dayLimited: dmg > dayLeft && dayLeft < cap, reward: Math.floor(applied / bossRate(env)), rate: bossRate(env), hpNow, dead: hpNow <= 0, bal: await bossBalance(env, s), me: await bossMine(env, s, e) });
}
// Платный сброс попыток: возвращает все попытки дня; каждый следующий сброс дороже (цены в prices события)
async function apiBossBuy(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  await bossTables(env); await invTables(env);
  const e = await bossEvent(env, body.id);
  if (!bossLive(e)) return json({ error: 'not_active' }, 400);
  const day = bossDay(), me = await bossMine(env, s, e);
  if (me.gprice === null) return json({ error: 'no_more', me }, 400);
  await env.DB.prepare('INSERT OR IGNORE INTO tk_boss_day (eid, sid, day, used, resets) VALUES (?1, ?2, ?3, 0, 0)').bind(e.id, s.sid, day).run();
  const op = 'bgx:' + e.id.slice(0, 20) + ':' + day + ':' + (me.gx + 1);
  if (!(await invSpend(env, s.sid, op, 'gem', me.gprice))) {
    return json({ error: (await invHas(env, s.sid, op, 'gem')) ? 'busy' : 'no_gems', need: me.gprice, items: await invBal(env, s.sid), me }, 400);
  }
  const u = await env.DB.prepare('UPDATE tk_boss_day SET gx = gx + 1 WHERE eid = ?1 AND sid = ?2 AND day = ?3 AND COALESCE(gx, 0) = ?4').bind(e.id, s.sid, day, me.gx).run();
  if (!(u.meta && u.meta.changes)) {
    await env.DB.prepare("DELETE FROM tk_inv_log WHERE sid = ?1 AND op = ?2 AND item = 'gem'").bind(s.sid, op).run(); // вернуть кристаллы
    return json({ error: 'busy' }, 409);
  }
  return json({ paid: me.gprice, items: await invBal(env, s.sid), me: await bossMine(env, s, e) });
}
async function apiBossReset(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  let body = {};
  try { body = await req.json(); } catch (e) { /* пусто */ }
  await bossTables(env);
  const e = await bossEvent(env, body.id);
  if (!bossLive(e)) return json({ error: 'not_active' }, 400);
  const day = bossDay(), me = await bossMine(env, s, e);
  if (me.price === null) return json({ error: 'no_resets', me }, 400);
  if (me.used <= 0) return json({ error: 'nothing_to_reset', me }, 400);
  const bal = await bossBalance(env, s);
  if (bal < me.price) return json({ error: 'no_gold', need: me.price, bal, me }, 400);
  const u = await env.DB.prepare('UPDATE tk_boss_day SET used = 0, resets = resets + 1 WHERE eid = ?1 AND sid = ?2 AND day = ?3 AND resets = ?4').bind(e.id, s.sid, day, me.resets).run();
  if (!(u.meta && u.meta.changes)) return json({ error: 'busy' }, 409);
  await env.DB.prepare('INSERT OR IGNORE INTO tk_ledger (sid, op, d, t) VALUES (?1, ?2, ?3, ?4)').bind(season(env, 'TANK_PROGRESS_SEASON') + '|' + s.sid, 'bres:' + e.id.slice(0, 20) + ':' + day + ':' + (me.resets + 1), -me.price, Date.now()).run();
  return json({ paid: me.price, bal: await bossBalance(env, s), me: await bossMine(env, s, e) });
}
// Управление событиями: POST /boss/admin (ключ в заголовке X-Admin-Key, do=new|list|stop|start|end) — и то же из Discord (/боссадмин)
const adminKeyOk = (env, key) => !!(env.DISCORD_ADMIN_KEY && key && key.length === env.DISCORD_ADMIN_KEY.length && [...key].reduce((a, c, i) => a | (c.charCodeAt(0) ^ env.DISCORD_ADMIN_KEY.charCodeAt(i)), 0) === 0);
// Ключ админ-ссылок приходит только заголовком X-Admin-Key. В адресе он попадал в историю браузера, Referer и логи,
// а простая ссылка на чужой странице могла запустить GET-действие (например, выдать кристаллы). Адрес больше не принимается.
const adminKeyReq = (req) => String((req && req.headers && req.headers.get('X-Admin-Key')) || '').trim();
async function bossAdmin(env, a) {
  await bossTables(env);
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v !== undefined && v !== null ? Math.max(lo, Math.min(hi, Math.round(n))) : d; };
  await awCol(env);
  const awClean = (v) => { // [{all:true,items:[…]},{rank:[1,1],items:[…]}] или пусто
    if (v === undefined || v === null || String(v).trim() === '') return null;
    let x = v; if (typeof x === 'string') { try { x = JSON.parse(x); } catch (e) { return null; } }
    if (!Array.isArray(x)) return null;
    const out = x.slice(0, 8).map((r) => ({ ...(r.all ? { all: true } : { rank: [Math.max(1, Math.round(+r.rank[0]) || 1), Math.max(1, Math.round(+r.rank[1]) || 1)] }), items: (Array.isArray(r.items) ? r.items : []).map(String).filter((i) => /^(fr|dc|bg|av|rl):[a-z0-9_]{1,16}$/.test(i)).slice(0, 12) })).filter((r) => r.items.length);
    return out.length ? JSON.stringify(out) : null;
  };
  const act = a.do || 'list';
  if (act === 'new') {
    const type = a.type === 'news' ? 'news' : 'boss', now = Date.now();
    let from = a.from ? Date.parse(a.from) : now;
    if (!Number.isFinite(from)) from = now;
    const days = num(a.days, 7, 1, 60), to = a.to ? Date.parse(a.to) : from + days * DAY;
    if (!Number.isFinite(to) || to <= from) return { error: 'bad_dates' };
    const hp = type === 'boss' ? num(a.hp, 100000, 100, 100000000) : 0, id = (type === 'boss' ? 'b' : 'n') + now.toString(36);
    const minl = num(a.min, 8, 1, 10), maxl = num(a.max, 10, 1, 10);
    const prices = a.prices ? JSON.stringify(String(a.prices).split(',').map((v) => Math.round(Number(v))).filter((v) => v > 0).slice(0, 10)) : null;
    await env.DB.prepare('INSERT INTO tk_event (id, type, title, text, img, hp, hp_now, att, rst, prices, from_t, to_t, minl, maxl, state, t, aw, del_h, img_x, img_y, st, skin, skin_z, stl) VALUES (?1,?2,?3,?4,?5,?6,?6,?7,?8,?9,?10,?11,?12,?13,\'on\',?14,?15,?16,?17,?18,?19,?20,?21,?22)')
      .bind(id, type, String(a.title || (type === 'boss' ? 'Мировой босс' : 'Объявление')).slice(0, 60), String(a.text || (type === 'boss' ? 'Общий враг для всего сервера. Каждый удар по боссу снимает часть его здоровья, а за нанесённый урон вы получаете золото.' : '')).slice(0, 600), evImg(a.img), hp, num(a.att, 3, 1, 50), num(a.rst, 3, 0, 10), prices, from, to, Math.min(minl, maxl), Math.max(minl, maxl), now, awClean(a.aw), a.del === undefined || a.del === '' ? null : num(a.del, 24, 0, 720), evCrop(a.x, 0.5), evCrop(a.y, 0.5), type === 'boss' ? (wbStClean(a.st) || '{}') : null, type === 'boss' ? wbSkin(a.skin) || null : null, type === 'boss' ? wbSkinZ(a.skinz) : 1, evStlClean(a.stl)).run(); // стиль текста — у объявлений и боссов одинаково
    return { ok: true, id, type, hp, from, to };
  }
  if (act === 'hp') {
    const row = a.id ? await env.DB.prepare('SELECT id, type, hp, hp_now, state, to_t FROM tk_event WHERE id = ?1').bind(String(a.id)).first() : await env.DB.prepare("SELECT id, type, hp, hp_now, state, to_t FROM tk_event WHERE type = 'boss' ORDER BY t DESC LIMIT 1").first();
    if (!row || row.type !== 'boss') return { error: 'no_event' };
    const v = Number(a.hp);
    if (!Number.isFinite(v) || v < 1) return { error: 'bad_hp' };
    const now = Math.round(Math.min(v, 100000000)), total = Math.max(row.hp, now);
    const st = row.state === 'end' && (!row.to_t || row.to_t > Date.now()) ? 'on' : row.state;
    await env.DB.prepare('UPDATE tk_event SET hp_now = ?1, hp = ?2, state = ?3, dead_t = NULL WHERE id = ?4').bind(now, total, st, row.id).run();
    return { ok: true, id: row.id, hp_now: now, hp: total, state: st };
  }
  if (act === 'award') {
    const row = a.id ? await env.DB.prepare('SELECT id, hp_now FROM tk_event WHERE id = ?1').bind(String(a.id)).first() : null;
    if (!row) return { error: 'no_event' };
    if (row.hp_now > 0) return { error: 'boss_alive' };
    return { ok: true, id: row.id, players: await cosAward(env, row.id) };
  }
  if (act === 'del') { // полное удаление события и всех его данных (урон, попытки, бои)
    const id = String(a.id || '');
    if (!id || !(await env.DB.prepare('SELECT 1 AS x FROM tk_event WHERE id = ?1').bind(id).first())) return { error: 'no_event' };
    for (const t of ['tk_boss_dmg', 'tk_boss_day', 'tk_boss_run']) { try { await env.DB.prepare('DELETE FROM ' + t + ' WHERE eid = ?1').bind(id).run(); } catch (e) { /* таблицы может не быть */ } }
    await env.DB.prepare('DELETE FROM tk_event WHERE id = ?1').bind(id).run();
    return { ok: true, id, deleted: true };
  }
  if (act === 'set') { // изменить параметры события: title, text, att, rst, prices, min, max; days — завершить через N дней от сегодня
    const id = String(a.id || ''), row = id ? await env.DB.prepare('SELECT id, type FROM tk_event WHERE id = ?1').bind(id).first() : null;
    if (!row) return { error: 'no_event' };
    const sets = [], vals = [];
    const add = (col, v) => { vals.push(v); sets.push(col + ' = ?' + vals.length); };
    if (a.title !== undefined) add('title', String(a.title).slice(0, 60) || (row.type === 'boss' ? 'Мировой босс' : 'Объявление'));
    if (a.text !== undefined) add('text', String(a.text).slice(0, 400));
    if (a.img !== undefined) add('img', evImg(a.img)); // путь в img/events или старая https-ссылка; пусто — убрать картинку
    if (a.x !== undefined && a.x !== '') add('img_x', evCrop(a.x, 0.5));
    if (a.y !== undefined && a.y !== '') add('img_y', evCrop(a.y, 0.5));
    if (a.att !== undefined && a.att !== '') add('att', num(a.att, 3, 1, 50));
    if (a.rst !== undefined && a.rst !== '') add('rst', num(a.rst, 3, 0, 50));
    if (a.min !== undefined && a.min !== '') add('minl', num(a.min, 8, 1, 10));
    if (a.max !== undefined && a.max !== '') add('maxl', num(a.max, 10, 1, 10));
    if (a.prices !== undefined) add('prices', String(a.prices).trim() ? JSON.stringify(String(a.prices).split(',').map((v) => Math.round(Number(v))).filter((v) => v > 0).slice(0, 10)) : null);
    if (a.aw !== undefined) add('aw', awClean(a.aw));
    if (a.del !== undefined) add('del_h', a.del === '' ? null : num(a.del, 24, 0, 720));
    if (a.st !== undefined) add('st', wbStClean(a.st)); // ТТХ этого босса; пустой набор — '{}', заводские значения
    if (a.skin !== undefined) add('skin', wbSkin(a.skin) || null); // скин этого босса (пусто — boss/world)
    if (a.skinz !== undefined) add('skin_z', wbSkinZ(a.skinz));
    if (a.stl !== undefined) add('stl', evStlClean(a.stl)); // стиль текста: {'t':…,'b':…} или пусто (как раньше)
    if (a.days !== undefined && a.days !== '') add('to_t', Date.now() + num(a.days, 7, 1, 60) * DAY);
    if (!sets.length) return { error: 'nothing' };
    vals.push(id);
    await env.DB.prepare('UPDATE tk_event SET ' + sets.join(', ') + ' WHERE id = ?' + vals.length).bind(...vals).run();
    return { ok: true, id };
  }
  if (act === 'stop' || act === 'start' || act === 'end') {
    const st = act === 'stop' ? 'off' : act === 'end' ? 'end' : 'on';
    const row = a.id ? await env.DB.prepare('SELECT id FROM tk_event WHERE id = ?1').bind(String(a.id)).first() : await env.DB.prepare('SELECT id FROM tk_event ORDER BY t DESC LIMIT 1').first();
    if (!row) return { error: 'no_event' };
    await env.DB.prepare('UPDATE tk_event SET state = ?1 WHERE id = ?2').bind(st, row.id).run();
    return { ok: true, id: row.id, state: st };
  }
  const rows = (await env.DB.prepare('SELECT id, type, title, text, img, img_x, img_y, hp, hp_now, att, rst, prices, minl, maxl, state, from_t, to_t, aw, del_h, dead_t, st, skin, skin_z, stl FROM tk_event ORDER BY t DESC LIMIT 25').all()).results || [];
  return { events: rows };
}
async function bossAdminHttp(req, url, env) {
  if (req.method !== 'POST') return new Response('method', { status: 405 }); // GET менял события одним открытием ссылки
  if (!adminKeyOk(env, adminKeyReq(req))) return new Response('forbidden', { status: 403 });
  if (!env.DB) return new Response('no db', { status: 500 });
  const a = {};
  for (const [k, v] of url.searchParams) a[k] = v; // параметры по-прежнему можно писать в адресе, ключ — нет
  try { // тело POST важнее адреса: так действия не выглядят как ссылки
    const b = await req.json();
    if (b && typeof b === 'object' && !Array.isArray(b)) for (const k of Object.keys(b)) a[k] = typeof b[k] === 'number' ? String(b[k]) : b[k];
  } catch (e) { /* без тела */ }
  return new Response(JSON.stringify(await bossAdmin(env, a), null, 1), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

// ===== Инвентарь: предметы, кристаллы, ключи, сундуки =====
// Хранится на сервере журналом tk_inv_log (аккаунт, операция, предмет, ±количество); остаток = сумма. Одна и та же операция второй раз не засчитывается.
// Предметы общие для всех сезонов (кристаллы могут быть куплены за деньги, их нельзя сбрасывать).
const INV_ITEMS = ['gem', 'key', 'chest', 'shield', 'salvo', 'dbl', 'aim', 'repair'];
const INV_USE = ['shield', 'salvo', 'dbl', 'aim', 'repair'];
const CHEST_LOOT = { shield: 4, salvo: 3.5, dbl: 3.5, aim: 3, repair: 3, goldMin: 10, goldMax: 200 }; // шансы в процентах; остальное — золото
const BOSS_DROP = { keyChance: 0.3, keyMax: 6, gemChance: 0.25, gemMin: 1, gemMax: 10 };
async function invTables(env) { await dbEnsure(env); }
const rnd = () => crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
const chestPrice = (env) => Math.max(1, Number(env.CHEST_GEMS) || 30);
const keyPrice = (env) => Math.max(1, Number(env.KEY_GEMS) || 20);
async function invBal(env, sid) {
  const out = {};
  for (const k of INV_ITEMS) out[k] = 0;
  let rows = 0;
  for (const r of (await env.DB.prepare("SELECT item, SUM(d) AS n, COUNT(*) AS c FROM tk_inv_log WHERE sid = ?1 AND item <> 'daily' GROUP BY item").bind(sid).all()).results || []) { rows += Number(r.c) || 0; if (r.item in out) out[r.item] = Math.max(0, Number(r.n) || 0); }
  if (rows > 12) invCompact(env, sid).catch(() => {}); // журнал растёт с каждым использованием предмета: старые записи сворачиваем в одну сводную строку на предмет
  return out;
}
async function invCompact(env, sid) { // записи старше 2 минут (кроме стартового набора и ежедневных) → одна строка 'snap' на предмет; баланс не меняется
  if (!cmpDue('i:' + sid, 20000)) return;
  const lim = Date.now() - 120000, P = "sid = ?1 AND t < ?2 AND item <> 'daily' AND op <> 'starter' AND op <> 'snap'";
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tk_inv_log (sid, op, item, d, t) SELECT ?1, 'snap', item, SUM(d), ?2 FROM tk_inv_log WHERE " + P + " GROUP BY item ON CONFLICT(sid, op, item) DO UPDATE SET d = d + excluded.d, t = excluded.t").bind(sid, lim),
    env.DB.prepare('DELETE FROM tk_inv_log WHERE ' + P).bind(sid, lim),
  ]);
}
async function invAdd(env, sid, op, item, d) {
  const r = await env.DB.prepare('INSERT OR IGNORE INTO tk_inv_log (sid, op, item, d, t) VALUES (?1, ?2, ?3, ?4, ?5)').bind(sid, String(op).slice(0, 80), item, d, Date.now()).run();
  return !!(r.meta && r.meta.changes);
}
// списать n штук, только если хватает (проверка и запись одним запросом)
async function invSpend(env, sid, op, item, n) {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO tk_inv_log (sid, op, item, d, t) SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT COALESCE(SUM(d), 0) FROM tk_inv_log WHERE sid = ?1 AND item = ?3) >= ?6").bind(sid, String(op).slice(0, 80), item, -n, Date.now(), n).run();
  return !!(r.meta && r.meta.changes);
}
async function invHas(env, sid, op, item) {
  return !!(await env.DB.prepare('SELECT 1 AS x FROM tk_inv_log WHERE sid = ?1 AND op = ?2 AND item = ?3').bind(sid, String(op).slice(0, 80), item).first());
}
async function invStarter(env, sid) {
  const n = env.INV_STARTER === undefined ? 3 : Math.max(0, Math.floor(Number(env.INV_STARTER)) || 0);
  if (!n) return;
  if (await invHas(env, sid, 'starter', 'shield')) return;
  for (const k of INV_USE) await invAdd(env, sid, 'starter', k, n);
}
function chestRoll() {
  const r = rnd() * 100;
  if (r < CHEST_LOOT.shield) return { item: 'shield' };
  if (r < CHEST_LOOT.shield + CHEST_LOOT.salvo) return { item: 'salvo' };
  if (r < CHEST_LOOT.shield + CHEST_LOOT.salvo + CHEST_LOOT.dbl) return { item: 'dbl' };
  if (r < CHEST_LOOT.shield + CHEST_LOOT.salvo + CHEST_LOOT.dbl + CHEST_LOOT.aim) return { item: 'aim' };
  if (r < CHEST_LOOT.shield + CHEST_LOOT.salvo + CHEST_LOOT.dbl + CHEST_LOOT.aim + CHEST_LOOT.repair) return { item: 'repair' };
  return { gold: CHEST_LOOT.goldMin + Math.floor(rnd() * (CHEST_LOOT.goldMax - CHEST_LOOT.goldMin + 1)) };
}
async function chestGrant(env, s, id, loot) { // выдать выигрыш (золото — в журнал монет сезона, предмет — в инвентарь)
  if (loot.gold) await env.DB.prepare('INSERT OR IGNORE INTO tk_ledger (sid, op, d, t) VALUES (?1, ?2, ?3, ?4)').bind(season(env, 'TANK_PROGRESS_SEASON') + '|' + s.sid, 'chest:' + id, loot.gold, Date.now()).run();
  else await invAdd(env, s.sid, 'chest:' + id, loot.item, 1);
}
let ymPendAt = 0;
async function ymPendFlush(env) { // зачислить отложенные платежи, если база снова отвечает; проверка не чаще раза в минуту на изолят
  if (Date.now() - ymPendAt < 60000) return;
  ymPendAt = Date.now();
  try {
    const q = await env.RATING.get('ympend', 'json');
    if (!q || !q.length) return;
    const left = [];
    for (const x of q) { try { await invAdd(env, x.sid, x.op, 'gem', x.gems); } catch (e) { left.push(x); } }
    if (left.length) await env.RATING.put('ympend', JSON.stringify(left)); else await env.RATING.delete('ympend');
  } catch (e) { /* позже */ }
}
async function invState(env, s) {
  await ymPendFlush(env);
  await invStarter(env, s.sid);
  const day = bossDay();
  return { items: await invBal(env, s.sid), daily: { claimed: await invHas(env, s.sid, 'daily:' + day, 'daily') }, chestPrice: chestPrice(env), keyPrice: keyPrice(env), coins: await bossBalance(env, s) };
}
async function invAuth(req, env, json) {
  const s = await session(req, env);
  if (!s) return { err: json({ error: 'unauthorized' }, 401) };
  if (!env.DB) return { err: json({ error: 'no_db' }, 503) };
  await invTables(env); await bossTables(env);
  let body = {};
  if (req.method === 'POST') { try { body = await req.json(); } catch (e) { /* пусто */ } }
  return { s, body };
}
async function apiInv(req, env, json) {
  const a = await invAuth(req, env, json);
  if (a.err) return a.err;
  const st = await invState(env, a.s);
  st.pay = { label: 'rm:' + String(a.s.sid).slice(0, 60), rate: gemRate(env), wallet: env.YM_WALLET || '410018619534692', on: !!env.YM_SECRET };
  return json(st, 200, { 'Cache-Control': 'no-store' });
}
// Применение предмета в бою: игра шлёт «я использовал щит» (операция одноразовая)
async function apiInvUse(req, env, json) {
  const a = await invAuth(req, env, json);
  if (a.err) return a.err;
  const op = String(a.body.op || ''), item = String(a.body.item || '');
  if (!INV_USE.includes(item) || op.length < 6 || op.length > 60) return json({ error: 'bad_data' }, 400);
  const full = 'use:' + op;
  if (!(await invHas(env, a.s.sid, full, item)) && !(await invSpend(env, a.s.sid, full, item, 1))) return json({ error: 'no_item', items: await invBal(env, a.s.sid) }, 400);
  return json({ ok: true, items: await invBal(env, a.s.sid) });
}
async function apiInvOpen(req, env, json) {
  const a = await invAuth(req, env, json);
  if (a.err) return a.err;
  const sid = a.s.sid, want = Math.max(1, Math.min(10, Math.floor(Number(a.body.n)) || 1));
  const loots = [];
  let stop = null;
  for (let i = 0; i < want; i++) {
    const id = crypto.randomUUID().slice(0, 16) + i;
    if (!(await invSpend(env, sid, 'open:' + id, 'chest', 1))) { stop = 'no_chest'; break; }
    if (!(await invSpend(env, sid, 'open:' + id, 'key', 1))) {
      await env.DB.prepare("DELETE FROM tk_inv_log WHERE sid = ?1 AND op = ?2 AND item = 'chest'").bind(sid, 'open:' + id).run(); // ключа нет — сундук возвращаем
      stop = 'no_key'; break;
    }
    const loot = chestRoll();
    await chestGrant(env, a.s, id, loot);
    loots.push(loot);
  }
  if (!loots.length) return json({ error: stop || 'no_chest', items: await invBal(env, sid) }, 400);
  return json({ loot: loots[0], loots, opened: loots.length, items: await invBal(env, sid), coins: await bossBalance(env, a.s) });
}
async function apiInvDaily(req, env, json) {
  const a = await invAuth(req, env, json);
  if (a.err) return a.err;
  if (!(await invAdd(env, a.s.sid, 'daily:' + bossDay(), 'daily', 1))) return json({ error: 'already_claimed' }, 400);
  const loot = chestRoll(), id = 'd' + crypto.randomUUID().slice(0, 16);
  await chestGrant(env, a.s, id, loot);
  return json({ loot, items: await invBal(env, a.s.sid), daily: { claimed: true }, coins: await bossBalance(env, a.s) });
}

// ===== Ежедневные задания: 3 в день, одинаковые для всех, прогресс считается по проверенным отчётам боёв =====
const DQ_POOL = [
  { id: 'w10', t: 'w', n: 10, g: 100, name: 'Пройти 10 волн' }, { id: 'w20', t: 'w', n: 20, g: 200, name: 'Пройти 20 волн' }, { id: 'w35', t: 'w', n: 35, g: 320, name: 'Пройти 35 волн' },
  { id: 'k60', t: 'k', n: 60, g: 100, name: 'Уничтожить 60 врагов' }, { id: 'k150', t: 'k', n: 150, g: 200, name: 'Уничтожить 150 врагов' }, { id: 'k300', t: 'k', n: 300, g: 320, name: 'Уничтожить 300 врагов' },
  { id: 'b1', t: 'b', n: 1, g: 150, name: 'Победить 1 босса волны' }, { id: 'b3', t: 'b', n: 3, g: 300, name: 'Победить 3 боссов волны' },
  { id: 'r8', t: 'r', n: 8, g: 120, name: 'Пройти 8 волн за один забег' }, { id: 'r15', t: 'r', n: 15, g: 240, name: 'Пройти 15 волн за один забег' },
];
const DQ_TYPES = ['w', 'k', 'b', 'r'];
async function dqTables(env) {
  await dbEnsure(env);
}
function dqPick(day) { // одинаково для всех в этот день: три разных вида из четырёх, уровень сложности случайный
  let x = (day * 2654435761 + 12345) >>> 0;
  const rn = (m) => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x % m; };
  const types = DQ_TYPES.slice();
  while (types.length > 3) types.splice(rn(types.length), 1);
  return types.map((t) => { const l = DQ_POOL.filter((q) => q.t === t); return l[rn(l.length)]; });
}
const dqBonusKey = (env) => Math.min(1, Math.max(0, env.DQ_KEY_CHANCE === undefined ? 0.5 : Number(env.DQ_KEY_CHANCE) || 0));
async function dqState(env, s) {
  await dqTables(env);
  const day = bossDay(), tasks = dqPick(day);
  const p = (await env.DB.prepare('SELECT COALESCE(SUM(w),0) AS w, COALESCE(SUM(k),0) AS k, COALESCE(SUM(b),0) AS b, COALESCE(MAX(w),0) AS r FROM tk_dq_run WHERE sid = ?1 AND day = ?2').bind(s.sid, day).first()) || {};
  if (Math.random() < 0.05) env.DB.prepare("DELETE FROM tk_inv_log WHERE sid = ?1 AND item = 'daily' AND t < ?2").bind(s.sid, Date.now() - 3 * 86400000).run().catch(() => {}); // отметки прошлых дней больше не нужны
  const cl = new Set(((await env.DB.prepare("SELECT op FROM tk_inv_log WHERE sid = ?1 AND op >= ?2 AND op < ?3 AND item = 'daily'").bind(s.sid, 'dq:' + day + ':', 'dq:' + day + ';').all()).results || []).map((r) => r.op)); // диапазон по ключу вместо LIKE: читает только сегодняшние строки
  const list = tasks.map((q, i) => ({ i, name: q.name, n: q.n, g: q.g, have: Math.min(q.n, Number(p[q.t]) || 0), claimed: cl.has('dq:' + day + ':' + i) }));
  return { tasks: list, bonus: { claimed: cl.has('dq:' + day + ':b'), chance: dqBonusKey(env) }, left: (day + 1) * 86400000 - ((Date.now() + UNTIL_UTC_OFFSET_H * 3600000)) };
}
async function apiDq(req, env, json) {
  const a = await invAuth(req, env, json);
  if (a.err) return a.err;
  return json(await dqState(env, a.s));
}
async function apiDqClaim(req, env, json) {
  const a = await invAuth(req, env, json);
  if (a.err) return a.err;
  const day = bossDay(), st = await dqState(env, a.s), out = {};
  if (a.body.i === 'b') {
    if (st.tasks.some((t) => !t.claimed)) return json({ error: 'not_done' }, 400);
    if (!(await invAdd(env, a.s.sid, 'dq:' + day + ':b', 'daily', 1))) return json({ error: 'already_claimed' }, 400);
    if (rnd() < dqBonusKey(env) && (await invAdd(env, a.s.sid, 'dq:' + day + ':key', 'key', 1))) out.key = 1;
  } else {
    const q = st.tasks[Number(a.body.i)];
    if (!q) return json({ error: 'bad_data' }, 400);
    if (q.have < q.n) return json({ error: 'not_done' }, 400);
    if (!(await invAdd(env, a.s.sid, 'dq:' + day + ':' + q.i, 'daily', 1))) return json({ error: 'already_claimed' }, 400);
    await env.DB.prepare('INSERT OR IGNORE INTO tk_ledger (sid, op, d, t) VALUES (?1, ?2, ?3, ?4)').bind(season(env, 'TANK_PROGRESS_SEASON') + '|' + a.s.sid, 'dq:' + day + ':' + q.i, q.g, Date.now()).run();
    out.gold = q.g;
  }
  return json({ ok: true, ...out, dq: await dqState(env, a.s), items: await invBal(env, a.s.sid), coins: await bossBalance(env, a.s) });
}
async function apiInvBuy(req, env, json) { // сундуки и ключи за кристаллы
  const a = await invAuth(req, env, json);
  if (a.err) return a.err;
  const n = Math.floor(Number(a.body.n) || 1), item = a.body.item;
  if ((item !== 'chest' && item !== 'key') || n < 1 || n > 10) return json({ error: 'bad_data' }, 400);
  const cost = n * (item === 'key' ? keyPrice(env) : chestPrice(env));
  const id = crypto.randomUUID().slice(0, 18);
  if (!(await invSpend(env, a.s.sid, 'buy:' + id, 'gem', cost))) return json({ error: 'no_gems', need: cost, items: await invBal(env, a.s.sid) }, 400);
  await invAdd(env, a.s.sid, 'buy:' + id, item, n);
  return json({ ok: true, items: await invBal(env, a.s.sid) });
}
// Выпадения с босса за завершённую попытку: ключ (шанс, не больше keyMax на босса) и кристаллы (шанс, случайное число)
async function bossDrops(env, s, e, runId, applied) {
  const out = {};
  if (!(applied > 0)) return out;
  await invTables(env);
  const have = Number((await env.DB.prepare("SELECT COUNT(*) AS c FROM tk_inv_log WHERE sid = ?1 AND item = 'key' AND op LIKE ?2").bind(s.sid, 'bk:' + e.id + ':%').first()).c) || 0;
  if (have < BOSS_DROP.keyMax && rnd() < BOSS_DROP.keyChance && (await invAdd(env, s.sid, 'bk:' + e.id + ':' + runId, 'key', 1))) out.key = 1;
  if (rnd() < BOSS_DROP.gemChance) {
    const g = BOSS_DROP.gemMin + Math.floor(rnd() * (BOSS_DROP.gemMax - BOSS_DROP.gemMin + 1));
    if (await invAdd(env, s.sid, 'bg:' + e.id + ':' + runId, 'gem', g)) out.gem = g;
  }
  return out;
}

// ===== Оплата ЮMoney: уведомление приходит на /pay/yoomoney =====
const gemRate = (env) => Math.max(0.01, Number(env.YM_GEMS_PER_RUB) || 5);
const hexOf = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
function sameStr(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
// sign = HMAC-SHA256(secret, "k=v&k=v" по алфавиту, значения через encodeURIComponent, без sign)
async function ymSign(p, secret) {
  const keys = Object.keys(p).filter((k) => k !== 'sign').sort();
  const str = keys.map((k) => k + '=' + encodeURIComponent(String(p[k]))).join('&');
  return hexOf(await crypto.subtle.sign('HMAC', await hkey(secret), enc.encode(str)));
}
async function ymSha1(p, secret) {
  const str = [p.notification_type, p.operation_id, p.amount, p.currency, p.datetime, p.sender, p.codepro, secret, p.label].join('&');
  return hexOf(await crypto.subtle.digest('SHA-1', enc.encode(str)));
}
// ===== Журнал платежей: одна строка на уведомление ЮMoney =====
// Отдельная таблица: tk_inv_log сворачивает старые записи в 'snap', а история платежей должна остаться.
async function payTables(env) { await dbEnsure(env); }
async function payLogWrite(env, rec) { // журнал не должен ломать приём платежа: любые ошибки глотаем
  try {
    await payTables(env);
    await env.DB.prepare('INSERT INTO pay_log (op, sid, label, amount, gems, st, t, fwd, sign_ok) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT(op) DO UPDATE SET sid = excluded.sid, label = excluded.label, amount = excluded.amount, gems = excluded.gems, st = excluded.st, t = excluded.t, fwd = excluded.fwd, sign_ok = excluded.sign_ok')
      .bind(rec.op, rec.sid || '', rec.label || '', rec.amount == null ? null : Number(rec.amount), rec.gems == null ? null : Math.floor(Number(rec.gems) || 0), rec.st || '', Date.now(), rec.fwd || '', rec.sign_ok ? 1 : 0).run();
  } catch (e) { /* запись в журнал не удалась — сам платёж важнее */ }
}
// Повторное начисление по платежу. Защита от двойного: атомарный захват строки (st = 'crediting')
// плюс тот же op 'ym:<номер операции>' в tk_inv_log — повторная запись с существующим ключом невозможна.
// Если начисление оборвалось и строка осталась в 'crediting', через 2 минуты её можно повторить: кристаллы
// второй раз не придут, invAdd вернёт 'duplicate' (ключ тот же).
async function payQueueFind(env, op) { // платёж, который не дошёл до базы, лежит только в KV-очереди 'ympend'
  try { return ((await env.RATING.get('ympend', 'json')) || []).find((x) => x && String(x.op) === op) || null; } catch (e) { return null; }
}
async function payQueueSeed(env, x) { // завести строку журнала из очереди, чтобы начислить её той же кнопкой и тем же защищённым путём
  const op = String((x && x.op) || '').slice(0, 80), sid = String((x && x.sid) || ''), gems = Math.floor(Number(x && x.gems) || 0);
  if (!op || !sid || gems < 1) return null;
  await payTables(env);
  await env.DB.prepare("INSERT OR IGNORE INTO pay_log (op, sid, label, amount, gems, st, t, fwd, sign_ok, note) VALUES (?1, ?2, '', NULL, ?3, 'pending_db_down', ?4, '', 1, 'queue')").bind(op, sid, gems, Number(x.t) || Date.now()).run();
  return await env.DB.prepare('SELECT * FROM pay_log WHERE op = ?1').bind(op).first();
}
async function payRetry(env, adm, op) {
  let r = await env.DB.prepare('SELECT * FROM pay_log WHERE op = ?1').bind(op).first();
  if (!r) { // платёж ещё в очереди: строку журнала делаем из неё, дальше всё как обычно
    const q = await payQueueFind(env, op);
    if (q) r = await payQueueSeed(env, q);
  }
  if (!r) return { e: 'no_pay', code: 404 };
  if (r.st === 'bad_sign') return { e: 'bad_sign', code: 400 };
  if (r.st === 'test') return { e: 'test', code: 400 }; // тестовое уведомление: денег нет, начислять нечего
  if (!r.sid) return { e: 'no_player', code: 400 };
  const gems = Math.floor(Number(r.gems) || 0);
  if (gems < 1) return { e: 'no_gems', code: 400 };
  const now = Date.now(), claim = await env.DB.prepare("UPDATE pay_log SET st = 'crediting', ct = ?2, adm = ?3, tries = COALESCE(tries, 0) + 1 WHERE op = ?1 AND (st NOT IN ('credited', 'duplicate', 'crediting') OR (st = 'crediting' AND COALESCE(ct, 0) < ?4))").bind(op, now, adm, now - 120000).run();
  if (!claim.meta || !claim.meta.changes) return { e: 'not_retryable', st: r.st, code: 409 };
  try {
    await invTables(env);
    const added = await invAdd(env, r.sid, op, 'gem', gems);
    await env.DB.prepare("UPDATE pay_log SET st = ?2, note = 'retry', ct = ?3 WHERE op = ?1").bind(op, added ? 'credited' : 'duplicate', Date.now()).run();
    try { // убрать платёж из отложенной очереди, если он туда попал
      const q = (await env.RATING.get('ympend', 'json')) || [], left = q.filter((x) => x.op !== op);
      if (left.length !== q.length) { if (left.length) await env.RATING.put('ympend', JSON.stringify(left)); else await env.RATING.delete('ympend'); }
    } catch (e) { /* очередь разберётся сама */ }
    await admLog(env, adm, r.sid, 'payretry', op, gems, added ? 'начислено' : 'уже было');
    return { ok: true, result: added ? 'credited' : 'duplicate', gems, sid: r.sid };
  } catch (e) { // база отвалилась — вернуть платёж в «ждёт базу», чтобы кнопка осталась
    try { await env.DB.prepare("UPDATE pay_log SET st = 'pending_db_down', ct = ?2 WHERE op = ?1").bind(op, Date.now()).run(); } catch (e2) { /* пусто */ }
    return { e: 'db', code: 503 };
  }
}
async function apiAdminPay(req, env, json) {
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  await payTables(env);
  const b = a.body || {};
  if (b.list) {
    let list = (await env.DB.prepare('SELECT op, sid, label, amount, gems, st, t, fwd, sign_ok, note, adm, ct FROM pay_log ORDER BY t DESC LIMIT 100').all()).results || [];
    let last = null, pend = 0;
    try { last = await env.RATING.get('ymlast', 'json'); } catch (e) { /* пусто */ }
    try { // платежи, не дошедшие до базы, лежат только в KV: показываем их в списке, чтобы их можно было начислить
      const q = ((await env.RATING.get('ympend', 'json')) || []).filter((x) => x && x.op);
      if (q.length) {
        const known = new Set(), ops = q.map((x) => String(x.op));
        for (let i = 0; i < ops.length; i += 90) { // в D1 ограничено число привязанных параметров, поэтому пачками
          const part = ops.slice(i, i + 90);
          const have = (await env.DB.prepare('SELECT op FROM pay_log WHERE op IN (' + part.map((_, j) => '?' + (j + 1)).join(',') + ')').bind(...part).all()).results || [];
          for (const h of have) known.add(h.op);
        }
        const queued = q.filter((x) => !known.has(String(x.op))).map((x) => ({ op: String(x.op), sid: x.sid || '', label: '', amount: null, gems: Math.floor(Number(x.gems) || 0), st: 'queued', t: Number(x.t) || 0, fwd: '', sign_ok: 1, note: 'queue', adm: '', ct: null }));
        list = list.concat(queued).sort((a, b) => (Number(b.t) || 0) - (Number(a.t) || 0));
        pend = queued.length; // счётчик = ровно те платежи из очереди, что видны в списке
      }
    } catch (e) { /* очередь недоступна — показываем только журнал */ }
    return json({ ok: true, list, last, pend, rate: gemRate(env), on: !!env.YM_SECRET, wallet: env.YM_WALLET || '410018619534692', fwd: !!env.YM_FORWARD_URL });
  }
  if (b.retry) {
    const r = await payRetry(env, a.s.sid, String(b.retry).slice(0, 80));
    if (r.e) return json({ error: r.e, st: r.st }, r.code);
    return json(r);
  }
  return json({ error: 'bad_request' }, 400);
}

// ===== Бэкап базы: основные таблицы одним файлом JSON =====
// Список фиксированный: пользовательские данные и всё, что настраивается в админке (украшения и погоны, цены,
// ТТХ, события и мировой босс), без служебных таблиц (покупки, сохранения, урон босса, привязки входов).
const DUMP_TABLES = ['tk_rate', 'pf_prof', 'pf_cos', 'tk_inv_log', 'tk_ledger', 'pay_log', 'tk_cosdef', 'tk_cfg', 'tk_tstats', 'tk_event'];
// Таблицы, которые админка создаёт сама: импорт заводит их на новой базе, не дожидаясь, пока админ откроет вкладку.
const ADMIN_TABLES = [['tk_cosdef', SQL_COSDEF], ['tk_tstats', SQL_TSTATS], ['tk_cfg', SQL_CFG], ['tk_event', SQL_EVENT]];
// Строк на таблицу: дамп собирается в памяти изолята, поэтому большая таблица читается не целиком.
// Берём на одну строку больше лимита, чтобы честно сказать в файле, что данные обрезаны.
const DUMP_ROWS = 20000;
async function apiAdminDump(req, env, json) {
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const tables = {}, cut = [];
  for (const t of DUMP_TABLES) {
    try {
      const rows = (await env.DB.prepare('SELECT * FROM ' + t + ' LIMIT ' + (DUMP_ROWS + 1)).all()).results || [];
      if (rows.length > DUMP_ROWS) { tables[t] = rows.slice(0, DUMP_ROWS); cut.push(t); }
      else tables[t] = rows;
    } catch (e) { tables[t] = null; } // таблицы может ещё не быть — тогда null, дамп всё равно отдаём
  }
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  const name = 'rust-mahjong-db-' + d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + '-' + p(d.getUTCHours()) + p(d.getUTCMinutes()) + '.json';
  return json({ v: 1, t: d.toISOString(), site: env.SITE_URL || '', limit: DUMP_ROWS, cut, tables }, 200, { 'Content-Disposition': 'attachment; filename="' + name + '"', 'Cache-Control': 'no-store' });
}

// ===== Импорт бэкапа: проверка файла без записи и запись по подтверждённому отпечатку =====
// На free-тарифе D1 на вызов воркера даётся 50 запросов и 100 параметров на запрос, поэтому импорт
// точечный: до 500 строк и 1 МБ за раз. Целый дамп восстанавливается через wrangler (README 5.2).
const RESTORE_ROWS = 500;
const RESTORE_BYTES = 1000000;

// Значение из файла против значения из базы: NULL равен только NULL, числа сравниваем как числа, остальное как текст.
function restoreEq(a, b) {
  const ea = a === null || a === undefined, eb = b === null || b === undefined;
  if (ea || eb) return ea && eb;
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return String(a) === String(b);
}
// Отпечаток содержимого файла: по нему подтверждают запись, чтобы в базу не попал другой файл.
async function restoreHash(tables) {
  const canon = Object.keys(tables).sort().map((t) => [t, tables[t]]);
  const h = await crypto.subtle.digest('SHA-256', enc.encode(JSON.stringify(canon)));
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 16);
}
const restoreParam = (v) => (v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : v);

async function apiAdminRestore(req, env, json) {
  if (Number(req.headers.get('content-length') || 0) > RESTORE_BYTES)
    return json({ error: 'too_big', rows: 0, limit: RESTORE_ROWS, bytes: RESTORE_BYTES }, 413);
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const b = a.body || {};
  if (!b.dump || typeof b.dump !== 'object' || !b.dump.tables || typeof b.dump.tables !== 'object' || Array.isArray(b.dump.tables))
    return json({ error: 'bad_dump' }, 400);

  const tabs = {};
  let total = 0;
  for (const t of Object.keys(b.dump.tables)) {
    if (!DUMP_TABLES.includes(t)) return json({ error: 'bad_table', table: String(t).slice(0, 40), tables: DUMP_TABLES }, 400);
    const list = b.dump.tables[t];
    if (!Array.isArray(list) || !list.length) continue; // null — такой таблицы в дампе не было
    tabs[t] = list;
    total += list.length;
  }
  if (total > RESTORE_ROWS) return json({ error: 'too_big', rows: total, limit: RESTORE_ROWS, bytes: RESTORE_BYTES }, 413);
  // таблицы админки: на новой базе их нет — создаём те, что есть в файле, иначе строки некуда возвращать
  for (const [t, sql] of ADMIN_TABLES)
    if (tabs[t]) { try { await env.DB.prepare(sql).run(); } catch (e) { /* отчёт по таблице скажет no_table */ } }

  const hash = await restoreHash(tabs);
  const report = {}, plan = [];
  let add = 0, replace = 0, same = 0, bad = 0;
  for (const t of Object.keys(tabs)) {
    const list = tabs[t], r = { rows: list.length };
    report[t] = r;
    let info = [];
    try { info = (await env.DB.prepare('PRAGMA table_info(' + t + ')').all()).results || []; } catch (e) { info = []; }
    if (!info.length) { r.error = 'no_table'; r.bad = list.length; bad += list.length; continue; }
    const cols = info.map((c) => String(c.name));
    const pks = info.filter((c) => Number(c.pk) > 0).sort((x, y) => Number(x.pk) - Number(y.pk)).map((c) => String(c.name));
    if (!pks.length) { r.error = 'no_key'; r.bad = list.length; bad += list.length; continue; }
    const keys = list[0] && typeof list[0] === 'object' && !Array.isArray(list[0]) ? Object.keys(list[0]) : [];
    // поля, без которых строку не записать: NOT NULL без значения по умолчанию
    const need = info.filter((c) => Number(c.notnull) > 0 && c.dflt_value === null).map((c) => String(c.name));
    if (!keys.length || keys.some((k) => !cols.includes(k)) || need.some((k) => !keys.includes(k))) {
      r.error = 'bad_columns'; r.columns = keys.slice(0, 40); r.bad = list.length; bad += list.length; continue;
    }
    const keyOf = (row) => JSON.stringify(pks.map((c) => (row[c] === null || row[c] === undefined ? null : String(row[c]))));
    const uniq = new Map(); // одна и та же строка встречается дважды — запишется последняя
    let tbad = 0;
    for (const row of list) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== keys.length || keys.some((k) => !(k in row))) { tbad++; continue; }
      uniq.set(keyOf(row), row);
    }
    if (tbad) { r.bad = tbad; bad += tbad; }
    if (uniq.size < list.length - tbad) r.dup = list.length - tbad - uniq.size;
    let tadd = 0, trep = 0, tsame = 0;
    const rows = [...uniq.values()], per = Math.max(1, Math.floor(99 / pks.length)), have = new Map();
    for (let i = 0; i < rows.length; i += per) { // читаем только те строки, что есть в файле: до 99 параметров на запрос
      const part = rows.slice(i, i + per);
      const where = part.map(() => '(' + pks.map((c) => c + ' = ?').join(' AND ') + ')').join(' OR ');
      const args = [];
      for (const row of part) for (const c of pks) args.push(restoreParam(row[c]));
      const found = (await env.DB.prepare('SELECT * FROM ' + t + ' WHERE ' + where).bind(...args).all()).results || [];
      for (const ex of found) have.set(keyOf(ex), ex);
    }
    const writes = [];
    for (const row of rows) {
      const ex = have.get(keyOf(row));
      if (!ex) { tadd++; writes.push(row); }
      else if (keys.every((c) => restoreEq(row[c], ex[c]))) tsame++;
      else { trep++; writes.push(row); }
    }
    if (writes.length) plan.push({ t, keys, rows: writes });
    r.add = tadd; r.replace = trep; r.same = tsame;
    add += tadd; replace += trep; same += tsame;
  }

  const out = {
    ok: true, dry: !!b.dry, hash, rows: total, add, replace, same, bad, tables: report,
    t: typeof b.dump.t === 'string' ? b.dump.t.slice(0, 40) : null,
    cut: (Array.isArray(b.dump.cut) ? b.dump.cut : []).filter((x) => DUMP_TABLES.includes(x)),
    // отпечаток всего файла считает браузер: возвращаем его же, чтобы в отчёте была одна метка на весь импорт
    file: typeof b.file === 'string' ? b.file.slice(0, 40) : null,
  };
  if (b.dry) return json(out);
  if (!b.expect) return json({ ...out, ok: false, error: 'expect_required' }, 400);
  if (String(b.expect) !== hash) return json({ ...out, ok: false, error: 'stale_dump' }, 409);
  // Запись: только строки из файла, пачками по 40. INSERT OR REPLACE по ключу, поэтому повтор безопасен.
  let wrote = 0;
  for (const p of plan) {
    const sql = 'INSERT OR REPLACE INTO ' + p.t + ' (' + p.keys.join(', ') + ') VALUES (' + p.keys.map(() => '?').join(', ') + ')';
    for (let i = 0; i < p.rows.length; i += 40) {
      const stmts = p.rows.slice(i, i + 40).map((row) => env.DB.prepare(sql).bind(...p.keys.map((c) => restoreParam(row[c]))));
      await env.DB.batch(stmts);
      wrote += stmts.length;
    }
  }
  // админка сразу видит вернувшиеся украшения и настройки; игроки — после «Опубликовать»
  const done = new Set(plan.map((p) => p.t));
  if (done.has('tk_cosdef')) { cosdCache = null; pubCache = null; }
  if (done.has('tk_cfg') || done.has('tk_tstats')) pubCache = null;
  return json({ ...out, dry: false, wrote });
}

const tsIdOk = (id) => /^bt:[lmh]\d{1,2}$/.test(id) || /^bb:([1-9]|10)$/.test(id) || /^ty:[sQnMhZRBWK]$/.test(id) || /^mp:[gtek][23]$/.test(id) || id === 'ec:main' || /^bs:[sQnMhZRBWK]$/.test(id) || /^sd:[lmh]\d{1,2}[a-z]?$/.test(id) || /^[lmh]\d{1,2}[a-z]?$/.test(id);
// \u041F\u0440\u0430\u0432\u043A\u0438 \u043F\u043E\u043B\u0435\u0439 \u043E\u0434\u043D\u043E\u0439 \u0441\u0442\u0440\u043E\u043A\u0438 \u0422\u0422\u0425 \u043F\u043E\u0432\u0435\u0440\u0445 cur: {out} \u0438\u043B\u0438 {error}. \u0422\u0435 \u0436\u0435 \u043F\u0440\u0430\u0432\u0438\u043B\u0430 \u0443 \u0440\u0435\u0434\u0430\u043A\u0442\u043E\u0440\u0430 \u0442\u0430\u043D\u043A\u0430 \u0438 \u0443 \u0437\u0430\u0433\u0440\u0443\u0437\u043A\u0438 config.json.
function tsApplySet(id, cur, set) {
  const isBot = /^bt:[lmh]\d{1,2}$/.test(id) || /^bb:([1-9]|10)$/.test(id), isTy = /^ty:[sQnMhZRBWK]$/.test(id), isMp = /^mp:[gtek][23]$/.test(id), isEc = id === 'ec:main', isBs = /^bs:[sQnMhZRBWK]$/.test(id), isSd = /^sd:[lmh]\d{1,2}[a-z]?$/.test(id); // bt: — ТТХ врагов по классу и ступени, ty: — тип врага или мировой босс; всё отдельно от танков игрока
  const out = { ...cur }, fail = (key) => ({ error: key ? { error: 'bad_value', key } : { error: 'too_many' } });
  for (const k of Object.keys(set)) {
    if (isSd) { // скины танка: set = { <id скина>: { n, c, f, pv, im, p, g, o } | null }; null — удалить созданный скин или вернуть базовому заводские значения
      if (!/^[a-z][a-z0-9]{0,5}$/.test(k)) continue;
      const v = set[k];
      if (!v || typeof v !== 'object') { delete out[k]; continue; }
      const rec = {}, hex = (x) => /^#[0-9a-fA-F]{6}$/.test(String(x || '')), path = (x) => { const s = String(x || '').trim(); return !s || (s.length <= 90 && !s.includes('..') && /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+){0,6}$/.test(s)); };
      const n = String(v.n == null ? '' : v.n).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 24);
      if (n) rec.n = n;
      if (v.c) { if (!hex(v.c)) return fail('c'); rec.c = String(v.c).toLowerCase(); }
      if (v.f) { if (!hex(v.f)) return fail('f'); rec.f = String(v.f).toLowerCase(); }
      for (const f of ['pv', 'hp', 'tp', 'im']) { if (!path(v[f])) return fail(f); const s = String(v[f] || '').trim(); if (s) rec[f] = s; }
      if (v.z !== undefined && v.z !== '' && v.z !== null) { const q = Number(v.z); if (!Number.isFinite(q) || q < 0.3 || q > 3) return fail('z'); if (q !== 1) rec.z = Math.round(q * 100) / 100; }
      if (v.p !== undefined && v.p !== '' && v.p !== null) { const q = Number(v.p); if (!Number.isFinite(q) || q < 0 || q > 1e7) return fail('p'); rec.p = Math.round(q); }
      if (v.g !== undefined && v.g !== '' && v.g !== null) rec.g = Number(v.g) === 1 ? 1 : 0;
      if (v.o !== undefined && v.o !== '' && v.o !== null) rec.o = Number(v.o) === 1 ? 1 : 0;
      if (!['d', 'n', 'b', 'v'].includes(k) && !rec.n) return fail('n'); // у нового скина обязательно название
      if (k === 'g' && (rec.p !== undefined || rec.g !== undefined || rec.o !== undefined)) { delete rec.p; delete rec.g; delete rec.o; } // базовый «Зелёный» всегда бесплатный и виден
      if (Object.keys(rec).length) out[k] = rec; else delete out[k];
      if (Object.keys(out).length > 12) return fail();
      continue;
    }
    if (isBs) { // скин врага по ступеням: t1…t10 = папка с картинками внутри img/tanks/ (например enemy/light/t1)
      const zm = /^z(\d+)$/.exec(k); // zN — множитель размера картинки для ступени/варианта N
      if (zm) {
        if (!(id === 'bs:W' ? /^1$/ : id === 'bs:B' ? /^[1-3]$/ : /^([1-9]|10)$/).test(zm[1])) continue;
        if (set[k] === '' || set[k] === null || set[k] === undefined) { delete out[k]; continue; }
        const q = Number(set[k]); if (!Number.isFinite(q) || q < 0.3 || q > 3) return fail(k);
        if (q === 1) delete out[k]; else out[k] = Math.round(q * 100) / 100;
        continue;
      }
      if (!(id === 'bs:W' ? /^t1$/ : id === 'bs:B' ? /^t[1-3]$/ : /^t([1-9]|10)$/).test(k)) continue; // у босса волны три варианта (Штурмовик, Каратель, Командир), у мирового босса один
      const v = String(set[k] == null ? '' : set[k]).trim();
      if (!v) { delete out[k]; continue; }
      if (v.length > 80 || v.includes('..') || !/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+){0,5}$/.test(v)) return fail(k);
      out[k] = v; continue;
    }
    if (/^gc[1-3]$/.test(k) && !isBot && !isTy && !isMp) { // подпись калибра орудия (уровень 1–3): «76 мм», «76 мм Ф-34»; число в начале — калибр в мм
      const lb = String(set[k] || '').trim().slice(0, 20), mm = parseFloat(lb.replace(',', '.'));
      if (!lb) { delete out[k]; continue; }
      if (!Number.isFinite(mm) || mm < 5 || mm > 500) return fail(k);
      out[k] = lb; continue;
    }
    if (k === 'n' && !isMp) { const n = String(set.n || '').trim().slice(0, 24); if (n) out.n = n; else delete out.n; continue; }
    const rg = isEc ? EC_KEYS[k] : isMp ? MP_KEYS[id[3]][k] : isTy ? TY_KEYS[k] : TS_KEYS[k];
    if (!rg) continue;
    if (set[k] === null || set[k] === '') { delete out[k]; continue; }
    const v = Number(set[k]);
    if (!Number.isFinite(v)) return fail(k);
    out[k] = Math.round(Math.min(rg[1], Math.max(rg[0], v)) * 1000) / 1000;
  }
  return { out };
}
async function apiAdminTank(req, env, json) {
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const raw = String(a.body.id || '');
  const id = raw.startsWith('ty:') || raw.startsWith('bs:') ? raw : raw.toLowerCase(); // \u0443 \u0442\u0438\u043F\u043E\u0432 \u0432\u0440\u0430\u0433\u043E\u0432 \u043A\u043E\u0434 \u0441 \u0437\u0430\u0433\u043B\u0430\u0432\u043D\u043E\u0439 \u0431\u0443\u043A\u0432\u043E\u0439 (ty:Z), \u0443 \u0442\u0430\u043D\u043A\u043E\u0432 \u0441\u0442\u0440\u043E\u0447\u043D\u044B\u0439
  if (!tsIdOk(id)) return json({ error: 'bad_tank' }, 400);
  await tsTables(env);
  if (a.body.reset) {
    await env.DB.prepare('DELETE FROM tk_tstats WHERE id = ?1').bind(id).run();
  } else {
    const r = tsApplySet(id, (await tsWork(env))[id] || {}, a.body.set || {});
    if (r.error) return json(r.error, 400);
    if (Object.keys(r.out).length) await env.DB.prepare('INSERT INTO tk_tstats (id, data, t, by) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET data = excluded.data, t = excluded.t, by = excluded.by').bind(id, JSON.stringify(r.out), Date.now(), a.s.sid).run();
    else await env.DB.prepare('DELETE FROM tk_tstats WHERE id = ?1').bind(id).run();
  }
  pubCache = null;
  return json({ ok: true, stats: await tsWork(env) });
}
// ===== Загрузка config.json из файла: проверка без записи и запись по отпечатку, как у бэкапа =====
// Файл — тот, что отдаёт «Скачать»: {tstats, cfg, cos, ach}. Раздела, которого в файле нет, не трогаем.
const jso = (o) => { // одинаковый порядок ключей: сравниваем содержимое, а не порядок записи
  if (Array.isArray(o)) return '[' + o.map(jso).join(',') + ']';
  if (o && typeof o === 'object') return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + jso(o[k])).join(',') + '}';
  return JSON.stringify(o === undefined ? null : o);
};

function cfgLoadClean(file) { // разделы файла → очищенные значения; null — файл не той формы
  if (!file || typeof file !== 'object' || Array.isArray(file)) return null;
  const parts = {}, bad = [];
  if (file.tstats !== undefined) {
    if (!file.tstats || typeof file.tstats !== 'object' || Array.isArray(file.tstats)) return null;
    const m = {};
    for (const id of Object.keys(file.tstats)) { // те же правила, что у редактора танка
      const v = file.tstats[id], r = tsIdOk(id) && v && typeof v === 'object' && !Array.isArray(v) ? tsApplySet(id, {}, v) : null;
      if (!r || r.error || !Object.keys(r.out).length) { bad.push('ТТХ ' + id + (r && r.error ? ' (' + r.error.key + ')' : '')); continue; }
      m[id] = r.out;
    }
    parts.tstats = m;
  }
  if (file.cfg !== undefined) {
    if (!file.cfg || typeof file.cfg !== 'object' || Array.isArray(file.cfg)) return null;
    const m = {};
    for (const k of Object.keys(file.cfg)) {
      if (!CFG_DEF[k]) continue; // ключ из другой версии — пропускаем
      const raw = file.cfg[k];
      if (raw === null || String(raw).trim() === '') continue; // пусто = значение по умолчанию
      const v = cfgClean(k, raw);
      if (v === null) { bad.push('Цены ' + k); continue; }
      m[k] = v;
    }
    parts.cfg = m;
  }
  if (file.cos !== undefined) {
    if (!file.cos || typeof file.cos !== 'object' || Array.isArray(file.cos)) return null;
    const m = {};
    for (const id of Object.keys(file.cos)) {
      const x = file.cos[id], mm = /^(fr|dc|bg|av|rl|sg):([a-z0-9_]{1,16})$/.exec(id);
      if (!mm || !x || typeof x !== 'object' || Array.isArray(x)) { bad.push('Украшения ' + id); continue; }
      const name = String(x.n == null ? '' : x.n).trim().slice(0, 40);
      if (!name) { bad.push('Украшения ' + id); continue; }
      const src = x.d && typeof x.d === 'object' && !Array.isArray(x.d) ? x.d : x; // в файле данные лежат во вложенном d
      const d = {};
      for (const k of Object.keys(src)) if (k !== 'n' && k !== 'd') d[k] = src[k];
      m[id] = { n: name, d: cosClean(mm[1], d) };
    }
    parts.cos = m;
  }
  if (file.ach !== undefined) {
    if (!Array.isArray(file.ach)) return null;
    const l = [];
    for (const x of file.ach) { const o = achClean(x); if (!o) { bad.push('Достижения ' + String((x && x.id) || '').slice(0, 20)); continue; } l.push(o); }
    parts.ach = achSort(l);
  }
  return { parts, bad };
}
async function rowsPut(env, head, rows, cols) { // D1: не больше 100 параметров на запрос, поэтому строками пачками
  if (!rows.length) return;
  const per = Math.max(1, Math.floor(100 / cols));
  for (let i = 0; i < rows.length; i += per) {
    const part = rows.slice(i, i + per);
    const ph = part.map((r, n) => '(' + r.map((_, q) => '?' + (n * cols + q + 1)).join(',') + ')').join(',');
    await env.DB.prepare(head + ph).bind(...part.flat()).run();
  }
}
async function apiAdminCfgLoad(req, env, json) {
  if (Number(req.headers.get('content-length') || 0) > RESTORE_BYTES) return json({ error: 'too_big', limit: RESTORE_BYTES }, 413);
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const b = a.body || {}, res = cfgLoadClean(b.file);
  if (!res) return json({ error: 'bad_file' }, 400);
  if (res.bad.length) return json({ error: 'bad_file', bad: res.bad.slice(0, 8), more: Math.max(0, res.bad.length - 8) }, 400);
  const f = res.parts;
  if (!Object.keys(f).length) return json({ error: 'empty' }, 400);
  await tsTables(env);
  const cur = { tstats: await tsWork(env), cfg: await cfgWork(env), cos: await cosWork(env), ach: await achWork(env) };
  cur.ach = Object.fromEntries(cur.ach.map((x) => [x.id, x]));
  const diff = {};
  for (const p of Object.keys(f)) {
    const filePart = p === 'ach' ? Object.fromEntries(f.ach.map((x) => [x.id, x])) : f[p], d = { add: 0, chg: 0, del: 0, same: 0 };
    for (const k of Object.keys(filePart)) { if (cur[p][k] === undefined) d.add++; else if (jso(filePart[k]) === jso(cur[p][k])) d.same++; else d.chg++; }
    for (const k of Object.keys(cur[p])) if (filePart[k] === undefined) d.del++;
    diff[p] = d;
  }
  const hash = await restoreHash(f);
  if (b.dry) { // разделы файла заменяются целиком (tstats, cfg, cos, ach): показываем, что именно пропадёт из рабочей копии
    const lost = {}, add = (g, id, n) => { (lost[g] = lost[g] || []).push({ id, n: n || '' }); };
    if (f.tstats) for (const id of Object.keys(cur.tstats)) if (f.tstats[id] === undefined) { // имя танка есть только в игре, панель подставит его по коду
      if (/^bt:[lmh]\d{1,2}$/.test(id)) add('bot', id);
      else if (/^[lmh]\d{1,2}[a-z]?$/.test(id)) add('tank', id);
      else add('other', id);
    }
    if (f.cfg) for (const k of Object.keys(cur.cfg)) if (f.cfg[k] === undefined) add('cfg', k, CFG_DEF[k] ? CFG_DEF[k].l : '');
    if (f.cos) for (const k of Object.keys(cur.cos)) if (f.cos[k] === undefined) add('cos', k, cur.cos[k].n);
    if (f.ach) { const fa = Object.fromEntries(f.ach.map((x) => [x.id, x])); for (const k of Object.keys(cur.ach)) if (fa[k] === undefined) add('ach', k, cur.ach[k].t); }
    return json({ ok: true, dry: true, hash, parts: diff, lost, v: b.file.v || 0 });
  }
  if (String(b.expect || '') !== hash) return json({ error: 'changed', hash }, 409);

  const now = Date.now();
  if (f.tstats) { await env.DB.prepare('DELETE FROM tk_tstats').run(); await rowsPut(env, 'INSERT INTO tk_tstats (id, data, t, by) VALUES ', Object.keys(f.tstats).map((id) => [id, JSON.stringify(f.tstats[id]), now, a.s.sid]), 4); }
  if (f.cfg) { await env.DB.prepare('DELETE FROM tk_cfg').run(); await rowsPut(env, 'INSERT INTO tk_cfg (k, v, t) VALUES ', Object.keys(f.cfg).map((k) => [k, f.cfg[k], now]), 3); }
  if (f.cos) { await cosTable(env); await env.DB.prepare('DELETE FROM tk_cosdef').run(); await rowsPut(env, 'INSERT INTO tk_cosdef (id, name, data, t) VALUES ', Object.keys(f.cos).map((id) => [id, f.cos[id].n, JSON.stringify(f.cos[id].d), now]), 4); }
  if (f.ach) { await achWork(env); await env.DB.prepare('DELETE FROM tk_achdef').run(); await env.DB.prepare("INSERT INTO tk_achdef (id, data, t) VALUES ('_init', '{}', ?1)").bind(now).run(); await rowsPut(env, 'INSERT INTO tk_achdef (id, data, t) VALUES ', f.ach.map((x) => [x.id, JSON.stringify(x), now]), 3); }
  cosdCache = null; achCache = null; pubCache = null; // админка и страницы сразу берут новые значения

  const out = { ok: true, hash, parts: diff, tstats: await tsWork(env), cfg: await cfgWork(env), cos: await cosWork(env), ach: await achWork(env) };
  if (!b.publish) return json(out);
  const p = await publishNow(env);
  if (p.error) return json({ error: p.error }, p.status || 502);
  return json({ ...out, published: true, v: p.v });
}

// ===== Пересылка уведомлений другому магазину =====
// У кошелька один адрес уведомлений, а магазинов может быть два. Чужие платежи (метка не rm:…) пересылаем
// второму магазину как есть: свои метки он не примет. Воркер ничего не хранит: в теле уведомления есть
// контакты плательщика, поэтому текст в KV не пишем. Доставка — три попытки за запрос; если не вышло,
// воркер отвечает 502, и ЮMoney повторяет сам (через 10 минут и через час).
const FWD_TRIES = 3;
// Тестовое уведомление из кабинета ЮMoney (кнопка «Протестировать»): денег нет. ЮMoney помечает его полем
// test_notification=true; старое значение operation_id='test-notification' тоже узнаём. Такое уведомление
// не пересылаем в магазин и не начисляем — только пишем строку в журнал со статусом 'test'.
const ymIsTest = (p) => String((p && p.test_notification) || '').toLowerCase() === 'true' || String((p && p.operation_id) || '') === 'test-notification';
// Ответ магазина на пересланное уведомление: 'ok' — доставлено (2xx и result не "fail");
// 'rej' — магазин не принял метку ("Incorrect label"): повтор бессмыслен, метку не ставим;
// 'retry' — сеть, не 2xx или временный отказ: пробуем ещё раз, затем ЮMoney повторит при 502.
async function ymFwdSend(env, body, ct, tries) {
  for (let i = 0; i < tries; i++) {
    try {
      const fr = await fetch(env.YM_FORWARD_URL, { method: 'POST', headers: { 'Content-Type': ct || 'application/x-www-form-urlencoded' }, body });
      if (fr.status >= 200 && fr.status < 300) {
        let j = null;
        try { j = JSON.parse(await fr.text()); } catch (e) { /* не JSON — считаем доставленным */ }
        const r = j && typeof j === 'object' ? String(j.result || '').toLowerCase() : '';
        if (!r || r === 'success') return 'ok';
        if (r === 'fail' && /incorrect label/i.test(String(j.message || ''))) return 'rej';
      }
    } catch (e) { /* пробуем ещё раз */ }
    if (i + 1 < tries) await new Promise((r) => setTimeout(r, 400 * (i + 1)));
  }
  return 'retry';
}
async function ymFwdMark(env, key) { if (!key) return; try { await env.RATING.put(key, '1', { expirationTtl: 7 * 86400 }); } catch (e) { /* отметка не критична */ } }
async function ymFwd(env, raw, p, ct) { // 'ours' | 'test' | 'ok' | 'rej' | 'sent' | 'fail'; вызывать только после проверки подписи
  const opId = String(p.operation_id || '');
  if (ymIsTest(p)) return 'test'; // кнопка «Протестировать» в ЮMoney: денег нет, магазину не нужна
  if (String(p.label || '').trim().startsWith('rm:')) return 'ours'; // платёж игры: магазину не нужен, начисление ниже
  const op = String(p.operation_id || '').slice(0, 60), key = op ? 'ymf:' + op : '';
  if (key) { try { if (await env.RATING.get(key)) return 'sent'; } catch (e) { /* считаем неотправленным */ } }
  const res = await ymFwdSend(env, raw, ct, FWD_TRIES);
  if (res === 'ok') { await ymFwdMark(env, key); return 'ok'; }
  if (res === 'rej') return 'rej'; // магазин не принял метку: повтор не поможет, метку не ставим
  return 'fail'; // тело не сохраняем: повтор придёт от ЮMoney
}
async function payYoomoney(req, env) {
  if (req.method !== 'POST') return new Response('ok');
  const raw = await req.text();
  const p = {};
  try { for (const [k, v] of new URLSearchParams(raw).entries()) p[k] = String(v); } catch (e) { /* пусто */ }
  const badStatus = env.YM_FORWARD_URL ? 200 : 400;
  const isTest = ymIsTest(p); // тест из кабинета ЮMoney: поле test_notification=true или старая метка test-notification
  let good = false;
  if (env.YM_SECRET) {
    if (p.sign) good = sameStr(await ymSign(p, env.YM_SECRET), String(p.sign).toLowerCase());
    else if (p.sha1_hash) good = sameStr(await ymSha1(p, env.YM_SECRET), String(p.sha1_hash).toLowerCase());
  }
  // Пересылка чужого платежа другому магазину (YM_FORWARD_URL) — только с проверенной подписью и не для теста.
  let fwdSt = isTest ? 'test' : 'off';
  if (good && env.YM_FORWARD_URL && !isTest) fwdSt = await ymFwd(env, raw, p, req.headers.get('Content-Type') || '');
  const fwdFail = fwdSt === 'fail';
  if (!env.YM_SECRET || !env.DB) return new Response(fwdFail ? 'fwd failed' : 'not configured', { status: fwdFail ? 502 : (env.YM_FORWARD_URL ? 200 : 503) });
  const note = async (extra) => {
    // keys — только имена полей запроса (без значений: в них контакты плательщика), чтобы понять, что прислал ЮMoney
    const rec = { t: new Date().toISOString(), type: p.notification_type, op: p.operation_id, label: p.label || '', amount: p.withdraw_amount || p.amount, hasSign: !!p.sign, hasSha1: !!p.sha1_hash, keys: Object.keys(p).sort(), ct: (req.headers.get('Content-Type') || '').slice(0, 60), sign_ok: good, fwd: fwdSt, ...extra };
    try { await env.RATING.put('ymlast', JSON.stringify(rec)); } catch (e) { /* не критично */ }
    const lb = String(p.label || '').trim();
    if (p.operation_id) await payLogWrite( // тест тоже пишем: он виден в журнале со статусом «тест»
      env, { op: 'ym:' + String(p.operation_id).slice(0, 60), sid: lb.startsWith('rm:') ? lb.slice(3, 67) : '', label: p.label || '', amount: rec.amount, gems: extra.gems, st: extra.result, fwd: rec.fwd, sign_ok: good });
  };
  const okRes = () => new Response(fwdFail ? 'fwd failed' : 'ok', { status: fwdFail ? 502 : 200 });
  // Тест из кабинета ЮMoney: только запись в журнал. Ни пересылки, ни кристаллов. Проверяем до подписи:
  // у тестового уведомления подписи может не быть, а вреда от такой записи нет.
  if (isTest) { await note({ result: 'test' }); return okRes(); }
  if (!good) { await note({ result: 'bad_sign' }); return new Response('bad sign', { status: badStatus }); }
  const label = String(p.label || '').trim();
  if (!label.startsWith('rm:')) await note({ result: 'not_ours' });
  if (!label.startsWith('rm:') || p.codepro === 'true' || p.unaccepted === 'true' || (p.currency && p.currency !== '643') || !p.operation_id) return okRes();
  const rub = Number(p.withdraw_amount || p.amount);
  const gems = Math.floor((rub || 0) * gemRate(env) + 1e-9);
  if (!(gems >= 1) || gems > 1000000) return okRes();
  const sid = label.slice(3, 67), op = 'ym:' + String(p.operation_id).slice(0, 60);
  try {
    await invTables(env);
    const added = await invAdd(env, sid, op, 'gem', gems);
    await note({ result: added ? 'credited' : 'duplicate', gems });
  } catch (e) { // база недоступна (например, исчерпан дневной лимит D1): откладываем платёж в KV, кристаллы начислятся сами при первом удачном обращении к инвентарю
    try {
      const q = (await env.RATING.get('ympend', 'json')) || [];
      if (!q.some((x) => x.op === op)) q.push({ sid, op, gems, t: Date.now() });
      await env.RATING.put('ympend', JSON.stringify(q.slice(-200)));
      await note({ result: 'pending_db_down', gems });
    } catch (e2) { return new Response('db down', { status: 503 }); } // ни базы, ни KV: пусть ЮMoney повторит позже
  }
  return okRes();
}

// ===== Профиль игрока: свой ник и украшения (рамки, молнии) =====
// Каталог украшений. Новое украшение = одна строка здесь + описание внешнего вида в frames.js (то же имя).
//   'fr:' — рамка вокруг аватара, 'dc:' — украшение (молнии вокруг рамки), 'bg:' — подложка строки игрока в рейтинге.
const COS = { 'fr:bp': 'Рамка участника боя с боссом', 'dc:bp': 'Грозовое украшение участника', 'bg:bp': 'Грозовая подложка участника' };
// Что получают за победу над мировым боссом. Правила суммируются. Позже добавьте, например:
//   { rank: [1, 1], items: ['fr:t1', 'dc:t1'] }, { rank: [2, 2], items: [...] }, { rank: [3, 3], items: [...] }
const BOSS_AWARDS = [{ all: true, items: ['fr:bp', 'dc:bp', 'bg:bp'] }];
async function pfTables(env) { await dbEnsure(env); }
const nickPrice = (env) => Math.max(0, Math.floor(Number(env.NICK_GEMS === undefined ? 50 : env.NICK_GEMS)) || 0);
const LOOK = { a: 'а', e: 'е', o: 'о', p: 'р', c: 'с', x: 'х', y: 'у', k: 'к', m: 'м', h: 'н', t: 'т', b: 'в', i: 'и', u: 'и', '0': 'о', '3': 'з', '4': 'ч', '6': 'б' };
const nickFold = (n) => String(n).normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/[a-z0-9]/g, (c) => LOOK[c] || c).replace(/[^а-я]/g, (c) => (/[a-z]/.test(c) ? c : '')).replace(/[^\p{L}\p{N}]/gu, '');
const BAD_NICK = /хуй|хуе|хуя|хуи|пизд|еба|ебл|ебу|ебе|ебн|блят|бляд|сука|сучк|мудак|мудил|гандон|залуп|шлюх|пидор|пидар|педик|дроч|манда|говн|сосат|нигер|нигга|чурка|жид|гитлер|нацис/;
const RESERVED_NICK = /admin|админ|модер|moder|support/; // amigos/amigo разрешены всем
function nickCheck(raw, isAdmin) {
  let n = String(raw || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const len = [...n].length;
  if (len < 3 || len > 16) return { error: 'nick_len' };
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.\-]*[\p{L}\p{N}]$/u.test(n)) return { error: 'nick_chars' };
  const f = nickFold(n), plain = n.toLowerCase();
  if (BAD_NICK.test(f) || BAD_NICK.test(plain.replace(/[^а-яa-z]/g, ''))) return { error: 'nick_bad' };
  if (!isAdmin && (RESERVED_NICK.test(f) || RESERVED_NICK.test(plain))) return { error: 'nick_reserved' };
  return { nick: n, lc: f || plain };
}
async function pfRow(env, sid) {
  return (await env.DB.prepare('SELECT nick, nick_n, fr, dc, bg, av FROM pf_prof WHERE sid = ?1').bind(sid).first()) || { nick: null, nick_n: 0, fr: '', dc: '', bg: '', av: '' };
}
// Подмена ника и добавление рамок в строки рейтинга (по полю id — идентификатору аккаунта)
async function pfOverlay(env, list, idKey = 'id') {
  if (!env.DB || !list.length) return list;
  try {
    await pfTables(env);
    const ids = [...new Set(list.map((p) => String(p[idKey])))], map = {};
    for (let i = 0; i < ids.length; i += 50) {
      const part = ids.slice(i, i + 50);
      const rows = (await env.DB.prepare('SELECT sid, nick, fr, dc, bg, av FROM pf_prof WHERE sid IN (' + part.map((x, k) => '?' + (k + 1)).join(',') + ')').bind(...part).all()).results || [];
      for (const r of rows) map[r.sid] = r;
    }
    const defs = await cosDefs(env);
    for (const p of list) {
      const r = map[String(p[idKey])];
      if ('a' in p || (r && r.av)) p.a = avPick(env, defs, r && r.av, p.a);
      if (!r) continue;
      if (r.nick) p.n = r.nick;
      if (r.fr || r.dc || r.bg) p.f = [r.fr || '', r.dc || '', r.bg || ''];
    }
  } catch (e) { /* украшения не должны ломать рейтинг */ }
  return list;
}
async function cosGrant(env, sid, items, src, noDc) {
  await pfTables(env);
  const t = Date.now();
  const defs = await cosDefs(env);
  const dc = {}, ok = [];
  for (const i of items) {
    if (!(COS[i] || defs[i])) continue;
    if (i.startsWith('rl:')) { // роль выдаётся только если разрешено в её настройках
      const d = defs[i].d;
      if (d.lock) { dc[i] = 'locked'; continue; }
      if (!d.reward && src !== 'beta') { dc[i] = 'not_reward'; continue; }
    }
    ok.push(i);
  }
  const pairs = ok.map((i) => [i, src]);
  for (const i of ok) if (i.startsWith('rl:') && defs[i] && defs[i].d.gives) for (const g of defs[i].d.gives) if ((COS[g] || defs[g]) && !ok.includes(g)) pairs.push([g, 'role:' + i]); // роль приносит свои украшения (помечены, чтобы забрать вместе с ролью)
  // выданное вручную или наградой закрепляется за игроком, даже если его раньше дала роль
  await env.DB.batch(pairs.map((x) => env.DB.prepare("INSERT INTO pf_cos (sid, item, src, t) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(sid, item) DO UPDATE SET src = excluded.src WHERE ?5 = 0 AND pf_cos.src LIKE 'role:%'").bind(sid, x[0], x[1], t, String(x[1]).startsWith('role:') ? 1 : 0)));
  for (const i of ok) { // роль с привязкой к Discord — выдаём и там (повтор безопасен)
    const x = defs[i];
    if (i.startsWith('rl:') && x && x.d && x.d.dcid && !noDc) dc[i] = await dcSetRole(env, sid, x.d.dcid, true);
  }
  return dc;
}
// Обладатели роли получают её украшения: роль выдана в игре, есть в Discord или это бета-тестер из базы. Вызывается при открытии профиля
async function roleGifts(env, sid) {
  try {
    const defs = await cosDefs(env), rl = Object.keys(defs).filter((k) => k.startsWith('rl:') && defs[k].d.gives && defs[k].d.gives.length);
    if (!rl.length) return;
    const rows = (await env.DB.prepare('SELECT item, src FROM pf_cos WHERE sid = ?1').bind(sid).all()).results || [];
    const have = new Set(rows.map((x) => x.item));
    const want = new Set(), unsure = new Set(), lost = [];
    let dcr = null;
    for (const k of rl) {
      const d = defs[k].d;
      let holder = have.has(k), sure = true;
      if (!holder && d.dcid) {
        if (d.dcid === env.DISCORD_ROLE_BETA && await env.DB.prepare('SELECT 1 AS x FROM dc_beta WHERE acc = ?1').bind(sid).first()) holder = true;
        else {
          if (!dcr) dcr = await dcRoles(env, sid);
          if (dcr.some((r) => r.id === d.dcid)) holder = true;
          else if (dcr.fail) sure = false; // Discord не ответил — ничего не отнимаем
        }
      }
      if (holder) for (const g of d.gives) want.add(g);
      else if (sure) lost.push(k); else for (const g of d.gives) unsure.add(g);
    }
    const add = [...want].filter((g) => !have.has(g));
    if (add.length) await cosGrant(env, sid, add, 'role:auto', true);
    // роль потеряна — забираем то, что выдано именно ролями, если другая роль того же не даёт
    const drop = new Set();
    for (const k of lost) for (const g of defs[k].d.gives) if (!want.has(g) && !unsure.has(g)) drop.add(g);
    for (const r of rows) if (drop.has(r.item) && String(r.src || '').startsWith('role:')) await cosTake(env, sid, r.item);
  } catch (e) { /* подарки роли не должны ломать профиль */ }
}
async function cosTake(env, sid, id) { // забрать украшение и снять его с игрока, если оно надето
  await env.DB.prepare('DELETE FROM pf_cos WHERE sid = ?1 AND item = ?2').bind(sid, id).run();
  await env.DB.prepare("UPDATE pf_prof SET fr = CASE WHEN fr = ?2 THEN '' ELSE fr END, dc = CASE WHEN dc = ?2 THEN '' ELSE dc END, bg = CASE WHEN bg = ?2 THEN '' ELSE bg END, av = CASE WHEN av = ?2 THEN '' ELSE av END WHERE sid = ?1").bind(sid, id).run();
}
// Выдача наград за побеждённого босса (повторный запуск безопасен)
async function cosAward(env, eid) {
  await pfTables(env);
  let rules = BOSS_AWARDS;
  if (env.BOSS_AWARDS) { try { rules = JSON.parse(env.BOSS_AWARDS); } catch (e) { /* оставляем по умолчанию */ } }
  try { // награды, заданные у самого события в админке, важнее общих правил
    const ev = await env.DB.prepare('SELECT aw FROM tk_event WHERE id = ?1').bind(eid).first();
    if (ev && ev.aw) { const a = JSON.parse(ev.aw); if (Array.isArray(a) && a.length) rules = a; }
  } catch (e) { /* без поля aw — общие правила */ }
  const rows = (await env.DB.prepare('SELECT sid, dmg FROM tk_boss_dmg WHERE eid = ?1 AND dmg > 0 ORDER BY dmg DESC, sid').bind(eid).all()).results || [];
  let n = 0;
  for (let i = 0; i < rows.length; i++) {
    const items = [];
    for (const r of rules) if (r.all || (r.rank && i + 1 >= r.rank[0] && i + 1 <= r.rank[1])) items.push(...r.items);
    if (items.length) { await cosGrant(env, rows[i].sid, items, 'boss:' + String(eid).slice(0, 20)); n++; }
  }
  return n;
}
async function apiProfile(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  await pfTables(env); await invTables(env);
  const r = await pfRow(env, s.sid);
  // тем, кто уже получил молнии за босса (до появления подложек), подложка выдаётся автоматически
  if ((await env.DB.prepare("SELECT 1 AS x FROM pf_cos WHERE sid = ?1 AND item = 'dc:bp'").bind(s.sid).first()) && !(await env.DB.prepare("SELECT 1 AS x FROM pf_cos WHERE sid = ?1 AND item = 'bg:bp'").bind(s.sid).first())) await cosGrant(env, s.sid, ['bg:bp'], 'boss:bundle');
  await roleGifts(env, s.sid);
  const owned = ((await env.DB.prepare('SELECT item FROM pf_cos WHERE sid = ?1 ORDER BY t').bind(s.sid).all()).results || []).map((x) => x.item);
  const defs = await cosDefs(env);
  for (const f of avFree(defs)) if (!owned.includes(f)) owned.push(f); // бесплатные аватары есть у всех
  const av = r.av && avUrl(env, defs, r.av) ? r.av : '';
  return json({ n: r.nick || s.n || '', a: avPick(env, defs, av, s.a || ''), avStub: avFree(defs)[0] || '', nick: r.nick || '', nickFree: !(r.nick_n > 0), nickPrice: nickPrice(env), fr: r.fr || '', dc: r.dc || '', bg: r.bg || '', av, admin: await nickIsAdmin(env, s.sid), owned, gems: (await invBal(env, s.sid)).gem }, 200, { 'Cache-Control': 'no-store' });
}
// Карточка игрока: открытые данные для всех, ID аккаунта — только админу
async function apiPlayer(req, url, env, json) {
  if (!env.DB) return json({ error: 'no_db' }, 503);
  const id = String(url.searchParams.get('id') || '');
  if (!/^[A-Za-z0-9_.:-]{3,64}$/.test(id)) return json({ error: 'bad_id' }, 400);
  await tkTables(env); await bossTables(env); await pfTables(env);
  const s = await session(req, env);
  const admin = !!s && (await nickIsAdmin(env, s.sid));
  const t = await env.DB.prepare('SELECT * FROM tk_rate WHERE ss = ?1 AND id = ?2').bind(season(env, 'TANK_RATING_SEASON'), id).first();
  let mj = null, sp = null;
  try {
    const u = await env.RATING.getWithMetadata(pfx(env, 'MJ_SEASON', 'u') + id);
    if (u && u.metadata && u.metadata.c > 0) mj = u.metadata;
    const q = await env.RATING.getWithMetadata(pfx(env, 'MJ_SEASON', 't') + id);
    if (q && q.metadata && q.metadata.ms > 0) sp = q.metadata;
  } catch (e) { /* пусто */ }
  const bd = await env.DB.prepare('SELECT COUNT(*) AS e, COALESCE(SUM(dmg), 0) AS d FROM tk_boss_dmg WHERE sid = ?1 AND dmg > 0').bind(id).first();
  const cn = await env.DB.prepare('SELECT COUNT(*) AS c FROM pf_cos WHERE sid = ?1').bind(id).first();
  const pr = await env.DB.prepare('SELECT nick FROM pf_prof WHERE sid = ?1').bind(id).first();
  if (!t && !mj && !sp && !(bd && bd.e) && !pr) return json({ error: 'not_found' }, 404);
  const p = { id, n: (t && t.n) || (mj && mj.n) || (sp && sp.n) || '', a: (t && t.a) || (mj && mj.a) || (sp && sp.a) || '' };
  await pfOverlay(env, [p]);
  const out = { n: p.n || 'Игрок', a: p.a, f: p.f || ['', '', ''], cos: cn ? cn.c : 0, boss: { e: bd ? bd.e : 0, d: bd ? bd.d : 0 }, steam: /^\d{17}$/.test(id) };
  if (t) { out.tk = { x: [t.wl, t.wm, t.wh], k: [t.kl, t.km, t.kh], s: t.s, b: t.b, tn: [t.tl, t.tm, t.th] }; const tt = [{ id }]; await tkTitles(env, tt); if (tt[0].ti) { out.tk.ti = tt[0].ti; out.tk.tv = tt[0].tv; } }
  if (mj) out.mj = { c: mj.c };
  if (sp) out.sp = { ms: sp.ms };
  const roles = [];
  try {
    const defs = await cosDefs(env), byDc = {}, used = new Set();
    for (const k of Object.keys(defs)) if (k.startsWith('rl:') && defs[k].d && defs[k].d.dcid) byDc[defs[k].d.dcid] = k;
    const look = (k) => ({ n: String(defs[k].n).slice(0, 30), c: defs[k].d.color || '#99aab5', i: defs[k].d.icon || '' });
    if ((await adminLevel(env, id)) > 0) roles.push({ n: 'Администратор', c: '#e0a030', i: '🛡️' });
    const beta = byDc[env.DISCORD_ROLE_BETA];
    if (beta) { // бета-тестеры: роль оформлена в админке — показываем её (Discord-роль или запись в базе)
      if (await env.DB.prepare('SELECT 1 AS x FROM dc_beta WHERE acc = ?1').bind(id).first()) { roles.push(look(beta)); used.add(beta); }
    } else if (await env.DB.prepare('SELECT 1 AS x FROM dc_beta WHERE acc = ?1').bind(id).first()) roles.push({ n: 'Бета-тестер', c: '#4fc3f7', i: '🧪' });
    for (const r of await env.DB.prepare("SELECT item FROM pf_cos WHERE sid = ?1 AND item LIKE 'rl:%' ORDER BY t").bind(id).all().then((x) => x.results || [])) {
      if (defs[r.item] && !used.has(r.item) && !(defs[r.item].d.hide)) { used.add(r.item); roles.push(look(r.item)); }
    }
    for (const r of await dcRoles(env, id)) {
      const k = byDc[r.id];
      if (k) { if (used.has(k) || defs[k].d.hide) continue; used.add(k); roles.push(look(k)); continue; }
      if (r.id === env.DISCORD_ROLE_BETA) continue;
      roles.push({ n: r.n, c: r.c, i: r.i });
    }
  } catch (e) { /* без ролей */ }
  if (roles.length) out.roles = roles;
  if (admin) out.id = id;
  return json(out, 200, { 'Cache-Control': 'no-store' });
}
async function nickIsAdmin(env, sid) { // аккаунт из BOSS_ADMIN_IDS (по номеру аккаунта или любому привязанному входу)
  const ids = String(env.BOSS_ADMIN_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!ids.length) return false;
  if (ids.includes(sid)) return true;
  try {
    const rows = (await env.DB.prepare('SELECT subj FROM acc_ident WHERE acc = ?1').bind(sid).all()).results || [];
    return rows.some((r) => ids.includes(String(r.subj)));
  } catch (e) { return false; }
}
// ===== Уровни доступа =====
// 2 — главный админ: только аккаунты и входы из BOSS_ADMIN_IDS; его нельзя забанить никому, в том числе ему самому.
// 1 — админ: Discord-роль DISCORD_ADMIN_ROLE (панель, /выдать, /боссадмин). Права «Администратор»/«Управление сервером» дают этот же уровень только при DISCORD_TRUST_SERVER_ADMINS=1.
// 0 — обычный игрок.
// Если Discord недоступен, уровень 1 не подтверждается (закрыто, а не открыто): панель остаётся только у главного админа.
async function adminLevel(env, sid) {
  if (await nickIsAdmin(env, sid)) return 2;
  const ids = dcRoleIds(env);
  if (!ids.length) return 0;
  const roles = await dcRawRoles(env, sid);
  return roles && roles.some((r) => ids.includes(r)) ? 1 : 0;
}
// Проверка цели перед наказанием или правкой: главного админа не трогает никто, в том числе он сам,
// а админ — админа своего уровня и выше. Возвращает код отказа из code (owner/admin) или пустую строку.
async function adminTargetDeny(env, sid, lvl, code) {
  const tl = await adminLevel(env, sid);
  if (tl >= 2) return code.owner;
  if (tl >= lvl) return code.admin;
  return '';
}
async function apiNick(req, env, json) {
  const a = await invAuth(req, env, json);
  if (a.err) return a.err;
  await pfTables(env);
  const sid = a.s.sid, c = nickCheck(a.body.nick, await nickIsAdmin(env, sid)), op = String(a.body.op || '');
  if (c.error) return json({ error: c.error }, 400);
  if (op.length < 6) return json({ error: 'bad_op' }, 400);
  const row = await pfRow(env, sid), price = row.nick_n > 0 ? nickPrice(env) : 0;
  if (row.nick === c.nick) return json({ error: 'same' }, 400);
  const taken = await env.DB.prepare('SELECT sid FROM pf_prof WHERE nick_lc = ?1 AND sid <> ?2').bind(c.lc, sid).first();
  if (taken) return json({ error: 'taken' }, 409);
  const spendOp = 'nick:' + op.slice(0, 40);
  if (price > 0 && !(await invSpend(env, sid, spendOp, 'gem', price))) {
    return json({ error: (await invHas(env, sid, spendOp, 'gem')) ? 'busy' : 'no_gems', need: price }, 400);
  }
  try {
    await env.DB.prepare("INSERT INTO pf_prof (sid, nick, nick_lc, nick_n) VALUES (?1, ?2, ?3, 1) ON CONFLICT(sid) DO UPDATE SET nick = excluded.nick, nick_lc = excluded.nick_lc, nick_n = nick_n + 1").bind(sid, c.nick, c.lc).run();
  } catch (e) {
    if (price > 0) await env.DB.prepare("DELETE FROM tk_inv_log WHERE sid = ?1 AND op = ?2 AND item = 'gem'").bind(sid, spendOp).run();
    return json({ error: 'taken' }, 409);
  }
  return apiProfile(req, env, json);
}
async function apiCosEquip(req, env, json) {
  const a = await invAuth(req, env, json);
  if (a.err) return a.err;
  await pfTables(env);
  const sid = a.s.sid, cur = await pfRow(env, sid), fr = String(a.body.fr || ''), dc = String(a.body.dc || '');
  const bg = a.body.bg === undefined ? String(cur.bg || '') : String(a.body.bg || ''); // старые версии страницы подложку не присылают — оставляем как есть
  const av = a.body.av === undefined ? String(cur.av || '') : String(a.body.av || '');
  if ((fr && !fr.startsWith('fr:')) || (dc && !dc.startsWith('dc:')) || (bg && !bg.startsWith('bg:')) || (av && !av.startsWith('av:'))) return json({ error: 'bad_item' }, 400);
  const defs = await cosDefs(env);
  for (const it of [fr, dc, bg, av]) {
    if (!it) continue;
    if (it.startsWith('av:') && !(defs[it] && defs[it].d && defs[it].d.img)) return json({ error: 'bad_item' }, 400);
    if (it.startsWith('av:') && defs[it].d.free) continue;
    if (!(await env.DB.prepare('SELECT 1 AS x FROM pf_cos WHERE sid = ?1 AND item = ?2').bind(sid, it).first())) return json({ error: 'not_owned' }, 400);
  }
  await env.DB.prepare("INSERT INTO pf_prof (sid, fr, dc, bg, av) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(sid) DO UPDATE SET fr = excluded.fr, dc = excluded.dc, bg = excluded.bg, av = excluded.av").bind(sid, fr, dc, bg, av).run();
  return apiProfile(req, env, json);
}
// Ручная выдача: Discord /выдать и POST /inv/admin (ключ в заголовке X-Admin-Key, тело {acc,item,n})
async function invGive(env, acc, item, n) {
  if (!INV_ITEMS.includes(item) || !Number.isInteger(n) || n === 0 || Math.abs(n) > 100000) return { error: 'bad_data' };
  await invTables(env);
  if (n < 0 && !(await invSpend(env, acc, 'give:' + crypto.randomUUID().slice(0, 18), item, -n))) return { error: 'not_enough' };
  if (n > 0) await invAdd(env, acc, 'give:' + crypto.randomUUID().slice(0, 18), item, n);
  return { ok: true, items: await invBal(env, acc) };
}
async function invAdminHttp(req, url, env) {
  if (req.method !== 'POST') return new Response('method', { status: 405 }); // выдача предметов не должна запускаться ссылкой
  if (!adminKeyOk(env, adminKeyReq(req))) return new Response('forbidden', { status: 403 });
  if (!env.DB) return new Response('no db', { status: 500 });
  let b = {};
  try { b = await req.json(); } catch (e) { /* параметры можно передать и в адресе */ }
  const q = (k) => (b && b[k] !== undefined && b[k] !== null ? b[k] : (url.searchParams.get(k) || ''));
  const acc = String(q('acc')), item = String(q('item')), n = Math.floor(Number(q('n')));
  if (!acc) return new Response('need acc', { status: 400 });
  return new Response(JSON.stringify(await invGive(env, acc, item, n)), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

const COLOR = 0xe0662a;
const DC_COMMANDS = [
  {
    name: 'рейтинг', description: 'Рейтинг игроков сайта Rust Amigos',
    options: [{
      type: 3, name: 'раздел', description: 'Что показать (по умолчанию — Танчики, волны)',
      choices: [
        { name: 'Танчики — волны', value: 'tw' }, { name: 'Танчики — боссы', value: 'tb' }, { name: 'Танчики — очки', value: 'ts' },
        { name: 'Маджонг — прохождения', value: 'mc' }, { name: 'Маджонг — скорость', value: 'mt' },
      ],
    }],
  },
  { name: 'босс', description: 'Мировой босс в Танчиках: здоровье, срок и лучшие по урону' },
  {
    name: 'боссадмин', description: 'Управление событиями (только для администраторов)', default_member_permissions: '32',
    options: [
      { type: 3, name: 'действие', description: 'Что сделать', required: true, choices: [
        { name: 'Новый босс', value: 'new' }, { name: 'Новое объявление', value: 'news' }, { name: 'Остановить (скрыть)', value: 'stop' },
        { name: 'Возобновить', value: 'start' }, { name: 'Завершить', value: 'end' }, { name: 'Изменить здоровье босса', value: 'hp' }, { name: 'Список', value: 'list' },
      ] },
      { type: 3, name: 'название', description: 'Название события' },
      { type: 3, name: 'текст', description: 'Описание в окне события' },
      { type: 3, name: 'картинка', description: 'Ссылка на картинку https://… (значок на плашке и баннер в окне)' },
      { type: 4, name: 'hp', description: 'Здоровье босса (по умолчанию 100000; для «Изменить здоровье» — новое текущее значение)', min_value: 1 },
      { type: 4, name: 'дней', description: 'Длительность в днях (по умолчанию 7)', min_value: 1, max_value: 60 },
      { type: 4, name: 'мин', description: 'Минимальный уровень танка (по умолчанию 8)', min_value: 1, max_value: 10 },
      { type: 4, name: 'макс', description: 'Максимальный уровень танка (по умолчанию 10)', min_value: 1, max_value: 10 },
      { type: 3, name: 'id', description: 'Номер события (для остановки/возобновления; по умолчанию последнее)' },
    ],
  },
  {
    name: 'выдать', description: 'Выдать или забрать предмет у игрока (только для администраторов)', default_member_permissions: '32',
    options: [
      { type: 6, name: 'игрок', description: 'Игрок (он должен привязать Discord на сайте)', required: true },
      { type: 3, name: 'предмет', description: 'Что выдать', required: true, choices: [
        { name: 'Кристаллы', value: 'gem' }, { name: 'Ключи', value: 'key' }, { name: 'Сундуки', value: 'chest' },
        { name: 'Щиты', value: 'shield' }, { name: 'Залпы', value: 'salvo' }, { name: 'Двойная стрельба', value: 'dbl' }, { name: 'Автоприцел', value: 'aim' }, { name: 'Ремкомплекты', value: 'repair' },
      ] },
      { type: 4, name: 'количество', description: 'Сколько (отрицательное — забрать)', required: true, min_value: -100000, max_value: 100000 },
    ],
  },
  { name: 'steamfree', description: 'Игры Steam, которые сейчас раздают бесплатно' },
  { name: 'epicfree', description: 'Игры Epic Games Store, которые сейчас раздают бесплатно' },
  {
    name: 'steamsale', description: 'Лучшие скидки в Steam (по умолчанию от 80%)',
    options: [{ type: 4, name: 'скидка', description: 'Минимальная скидка в процентах (по умолчанию 80)', min_value: 10, max_value: 99 }],
  },
];
const hex2u8 = (h) => { const a = new Uint8Array(h.length / 2); for (let i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16); return a; };
async function dcVerify(req, env, body) {
  const sig = req.headers.get('X-Signature-Ed25519'), ts = req.headers.get('X-Signature-Timestamp');
  if (!sig || !ts || !env.DISCORD_PUBLIC_KEY) return false;
  try {
    const key = await crypto.subtle.importKey('raw', hex2u8(env.DISCORD_PUBLIC_KEY), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, hex2u8(sig), enc.encode(ts + body));
  } catch (e) { return false; }
}
// Достаём данные тем же кодом, что и сайт, просто без HTTP
const localJson = (d) => new Response(JSON.stringify(d), { headers: { 'Content-Type': 'application/json' } });
const esc = (s) => String(s == null ? '' : s).replace(/[\\*_`~|>]/g, '\\$&').slice(0, 40);
const mmss = (ms) => { const t = Math.round(ms / 1000), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
const medal = (i) => ['🥇', '🥈', '🥉'][i] || '`' + (i + 1) + '.`';
async function cmdRating(env, origin, kind) {
  let title, lines;
  if (kind === 'mc' || kind === 'mt') {
    const r = await (kind === 'mc' ? apiBoard(env, localJson) : apiSpeed(env, localJson)).then((x) => x.json());
    const p = (r.players || []).slice(0, 10);
    title = kind === 'mc' ? '🀄 Маджонг — по прохождениям' : '🀄 Маджонг — по скорости';
    lines = p.map((m, i) => medal(i) + ' **' + esc(m.n) + '** — ' + (kind === 'mc' ? m.c + ' ур.' : mmss(m.ms)));
  } else {
    const by = kind === 'tb' ? 'boss' : kind === 'ts' ? 'score' : 'wave';
    const r = await (await apiTanks(new URL(origin + '/api/tanks?by=' + by), env, localJson)).json();
    const p = (r.players || []).slice(0, 10), cl = { l: 'ЛТ', m: 'СТ', h: 'ТТ' };
    title = '🪖 Танчики — ' + (by === 'boss' ? 'убитые боссы' : by === 'score' ? 'очки' : 'волны');
    lines = p.map((m, i) => medal(i) + ' **' + esc(m.n) + '** — ' + (by === 'boss' ? m.b + ' босс.' : by === 'score' ? m.s + ' оч.' : m.w + ' вол.') + ' · ' + cl[m.tc] + (m.tn ? ' ' + esc(m.tn) : ''));
  }
  return { embeds: [{ title, color: COLOR, description: lines.length ? lines.join('\n') : 'Пока никого в рейтинге нет.', footer: { text: 'Rust Amigos · полный рейтинг на сайте' } }] };
}
// Короткий кэш внешних данных в KV: Cache API на адресе workers.dev не работает, а чужие сайты дёргать на каждую команду незачем
async function cachedFetchJson(env, url, key, sec) {
  const k = 'dcf:' + key, now = Date.now();
  try { const v = await env.RATING.get(k, 'json'); if (v && v.t && now - v.t < sec * 1000) return v.d; } catch (e) { /* кэш не обязателен */ }
  const r = await fetch(url, { headers: { 'User-Agent': 'rust-amigos-bot', Accept: 'application/json' } });
  if (!r.ok) throw new Error('http ' + r.status);
  const data = JSON.parse(await r.text());
  try { await env.RATING.put(k, JSON.stringify({ t: now, d: data }), { expirationTtl: Math.max(60, sec) }); } catch (e) { /* записать не смогли — не страшно */ }
  return data;
}
const tsOf = (d) => Math.floor(d / 1000);
function freeEmbed(g) {
  const old = g.old && g.old !== 'N/A' ? '~~' + g.old + '~~ → ' : '';
  const when = g.end ? 'до <t:' + tsOf(g.end) + ':f> (<t:' + tsOf(g.end) + ':R>)' : 'срок не указан';
  const e = { title: g.title.slice(0, 200), color: COLOR, description: old + '**0 — бесплатно**\n⏳ ' + when };
  if (g.url) e.url = g.url;
  if (g.img) e.thumbnail = { url: g.img };
  return e;
}
const freeReply = (name, list, none) => {
  if (!list.length) return { content: none };
  return { content: '🎁 **' + name + ': бесплатные раздачи** · по сроку окончания', embeds: list.slice(0, 8).map(freeEmbed) };
};
async function cmdSteamFree(env) {
  const d = await cachedFetchJson(env, 'https://www.gamerpower.com/api/giveaways?platform=steam&type=game', 'steamfree', 900);
  const list = (Array.isArray(d) ? d : []).filter((x) => x && x.status !== 'Expired' && !/\bkeys?\b/i.test(x.title || '') && !/alienware|key giveaway/i.test((x.title || '') + ' ' + (x.instructions || ''))).map((x) => {
    const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)/.exec(x.end_date || '');
    return { title: x.title, old: x.worth, end: m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null, url: x.open_giveaway_url || x.gamerpower_url, img: x.thumbnail };
  }).sort((a, b) => (a.end || 9e15) - (b.end || 9e15));
  return freeReply('Steam', list, 'Сейчас платных игр Steam, которые раздают бесплатно, не нашёл.');
}
// Скидки Steam: берём страницу поиска магазина (игры со скидкой, лучшие отзывы сверху); ссылки строим сами из номера игры
const decodeHtml = (t) => String(t || '').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/<[^>]*>/g, '').trim();
function parseSteamRows(html) {
  const out = [];
  html.split('<a href="https://store.steampowered.com/app/').slice(1).forEach((chunk) => {
    const id = (/^(\d+)\//.exec(chunk) || [])[1];
    if (!id) return;
    const disc = parseInt((/data-discount="(\d+)"/.exec(chunk) || [])[1], 10) || 0;
    const title = decodeHtml((/<span class="title">([\s\S]*?)<\/span>/.exec(chunk) || [])[1]);
    const old = decodeHtml((/discount_original_price">([\s\S]*?)<\/div>/.exec(chunk) || [])[1]);
    const cur = decodeHtml((/discount_final_price">([\s\S]*?)<\/div>/.exec(chunk) || [])[1]);
    const tip = decodeHtml(((/data-tooltip-html="([^"]*)"/.exec((/search_review_summary[\s\S]*?>/.exec(chunk) || [''])[0]) || [])[1]) || '');
    const rm = /(\d+)% of the ([\d,.\s]+) user reviews/.exec(tip);
    if (!title || !disc) return;
    out.push({ id, title, disc, old, cur, pct: rm ? +rm[1] : 0, rev: rm ? parseInt(rm[2].replace(/\D/g, ''), 10) || 0 : 0 });
  });
  return out;
}
async function cmdSteamSale(env, minDisc) {
  minDisc = Math.min(99, Math.max(10, parseInt(minDisc, 10) || 80));
  const cc = env.STEAM_CC || 'kz', k = 'dcf:steamsale-' + cc + '-' + minDisc, now = Date.now();
  let picks = null;
  try { const v = await env.RATING.get(k, 'json'); if (v && v.t && now - v.t < 900000) picks = v.d; } catch (e) { /* кэш не обязателен */ }
  if (!picks) {
    picks = [];
    for (let start = 0; start < 300 && picks.length < 5; start += 100) { // игры со скидкой, лучшие отзывы сверху; листаем, пока не наберём 5
      const r = await fetch('https://store.steampowered.com/search/results/?query&start=' + start + '&count=100&sort_by=Reviews_DESC&specials=1&category1=998&infinite=1&cc=' + cc + '&l=english', { headers: { 'User-Agent': 'Mozilla/5.0 rust-amigos-bot', Accept: 'application/json' } });
      if (!r.ok) throw new Error('steam ' + r.status);
      const j = await r.json(), rows = parseSteamRows(String(j.results_html || ''));
      if (!rows.length) break;
      rows.forEach((x) => { if (x.disc >= minDisc && x.rev >= 500 && !picks.some((p) => p.id === x.id)) picks.push(x); });
    }
    picks = picks.slice(0, 5);
    if (picks.length) { try { await env.RATING.put(k, JSON.stringify({ t: now, d: picks }), { expirationTtl: 900 }); } catch (e) { /* не страшно */ } }
  }
  if (!picks.length) return { content: 'Не нашёл в Steam игр со скидкой от ' + minDisc + '% и заметным числом отзывов.' };
  return {
    content: '🏷 **Steam: скидки от ' + minDisc + '%** · сначала с лучшими отзывами',
    embeds: picks.map((g) => ({
      title: g.title.slice(0, 200), url: 'https://store.steampowered.com/app/' + g.id + '/', color: COLOR,
      description: (g.old ? '~~' + g.old + '~~ → ' : '') + '**' + (g.cur || '?') + '** · -' + g.disc + '%' + (g.rev ? '\n👍 ' + g.pct + '% · ' + g.rev.toLocaleString('ru-RU') + ' отзывов' : ''),
      thumbnail: { url: 'https://cdn.akamai.steamstatic.com/steam/apps/' + g.id + '/capsule_231x87.jpg' },
    })),
  };
}
async function cmdEpicFree(env) {
  const cc = env.EPIC_COUNTRY || 'KZ';
  const d = await cachedFetchJson(env, 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=ru&country=' + cc + '&allowCountries=' + cc, 'epicfree-' + cc, 900);
  const els = (d && d.data && d.data.Catalog && d.data.Catalog.searchStore && d.data.Catalog.searchStore.elements) || [];
  const now = Date.now(), list = [], soon = [];
  for (const e of els) {
    const tp = e.price && e.price.totalPrice, pr = e.promotions;
    if (!pr || !tp) continue;
    const slug = (e.offerMappings && e.offerMappings[0] && e.offerMappings[0].pageSlug) || e.productSlug || e.urlSlug;
    const img = ((e.keyImages || []).find((k) => k.type === 'Thumbnail') || (e.keyImages || [])[0] || {}).url;
    const base = { title: e.title, old: tp.fmtPrice && tp.fmtPrice.originalPrice, url: slug && !/mystery/i.test(slug) ? 'https://store.epicgames.com/ru/p/' + slug : null, img };
    const cur = ((pr.promotionalOffers || [])[0] || {}).promotionalOffers || [];
    const act = cur.find((o) => o.discountSetting && o.discountSetting.discountPercentage === 0 && Date.parse(o.startDate) <= now && Date.parse(o.endDate) > now);
    if (act && tp.discountPrice === 0 && tp.originalPrice > 0) { list.push({ ...base, end: Date.parse(act.endDate) }); continue; }
    const up = ((pr.upcomingPromotionalOffers || [])[0] || {}).promotionalOffers || [];
    const nx = up.find((o) => o.discountSetting && o.discountSetting.discountPercentage === 0);
    if (nx) soon.push({ ...base, start: Date.parse(nx.startDate), end: Date.parse(nx.endDate) });
  }
  list.sort((a, b) => a.end - b.end);
  const out = freeReply('Epic Games', list, 'Сейчас в Epic Games Store бесплатных раздач нет.');
  if (soon.length) {
    soon.sort((a, b) => a.start - b.start);
    out.embeds = (out.embeds || []).concat(soon.slice(0, 2).map((g) => ({ ...freeEmbed(g), description: (g.old ? '~~' + g.old + '~~ → ' : '') + '**0 — бесплатно**\n🕒 Скоро: с <t:' + tsOf(g.start) + ':f> до <t:' + tsOf(g.end) + ':f>' })));
    if (!list.length) out.content = '🎁 **Epic Games: раздач сейчас нет, но скоро будут**';
  }
  return out;
}
async function dcFollow(payload, data) { // ответить на «думаю…»
  await fetch('https://discord.com/api/v10/webhooks/' + payload.application_id + '/' + payload.token + '/messages/@original', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
}
async function discordInteraction(req, env, ctx, url) {
  const body = await req.text();
  if (!(await dcVerify(req, env, body))) return new Response('bad signature', { status: 401 });
  const p = JSON.parse(body);
  const out = (o) => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
  if (p.type === 1) return out({ type: 1 }); // проверка адреса со стороны Discord
  if (p.type !== 2 || !p.data) return out({ type: 4, data: { content: 'Не понял команду.', flags: 64 } });
  const name = p.data.name, opt = (p.data.options && p.data.options[0] && p.data.options[0].value) || '';
  const run = async () => {
    try {
      let data;
      if (name === 'рейтинг') data = await cmdRating(env, url.origin, opt || 'tw');
      else if (name === 'босс') data = await cmdBoss(env);
      else if (name === 'боссадмин') data = await cmdBossAdmin(env, p);
      else if (name === 'выдать') data = await cmdGive(env, p);
      else if (name === 'steamfree') data = await cmdSteamFree(env);
      else if (name === 'epicfree') data = await cmdEpicFree(env);
      else if (name === 'steamsale') data = await cmdSteamSale(env, opt);
      else data = { content: 'Эта команда больше не поддерживается.' };
      await dcFollow(p, data);
    } catch (e) {
      await dcFollow(p, { content: 'Не удалось получить данные, попробуйте позже.' }).catch(() => {});
    }
  };
  ctx.waitUntil(run());
  return out(name === 'боссадмин' || name === 'выдать' ? { type: 5, data: { flags: 64 } } : { type: 5 }); // «бот думает…», настоящий ответ придёт следом
}

async function cmdBoss(env) {
  await bossTables(env);
  const e = await env.DB.prepare("SELECT * FROM tk_event WHERE type = 'boss' AND state <> 'off' AND to_t > ?1 - 86400000 ORDER BY (state = 'on' AND from_t <= ?1) DESC, from_t DESC LIMIT 1").bind(Date.now()).first();
  if (!e) return { content: 'Сейчас мирового босса нет. Следите за объявлениями!' };
  const top = (await env.DB.prepare('SELECT n, dmg FROM tk_boss_dmg WHERE eid = ?1 ORDER BY dmg DESC LIMIT 5').bind(e.id).all()).results || [];
  const pc = Math.max(0, Math.min(100, Math.round(e.hp_now / e.hp * 100))), n = Math.round(pc / 10), bar = '🟥'.repeat(n) + '⬛'.repeat(10 - n);
  const live = bossLive(e), f = new Intl.NumberFormat('ru-RU');
  const status = e.hp_now <= 0 ? '☠️ Побеждён!' : Date.now() < e.from_t ? '⏳ Начнётся <t:' + tsOf(e.from_t) + ':R>' : live ? '⚔️ Идёт · конец <t:' + tsOf(e.to_t) + ':R>' : '🏁 Завершён';
  return { embeds: [{
    title: '👹 ' + e.title, description: (e.text || '') + '\n\n' + bar + '\n**' + f.format(e.hp_now) + ' / ' + f.format(e.hp) + ' HP** (' + pc + '%)', color: COLOR,
    fields: [
      { name: 'Статус', value: status, inline: true },
      { name: 'Техника', value: e.minl + '–' + e.maxl + ' уровень', inline: true },
      { name: 'Попытки', value: e.att + ' в день', inline: true },
      { name: 'Лучшие по урону', value: top.length ? top.map((r, i) => medal(i) + ' ' + esc(r.n || 'Игрок') + ' — **' + f.format(r.dmg) + '**').join('\n') : 'Пока никто не бил' },
    ],
    footer: { text: 'Награда: 1 монета за ' + bossRate(env) + ' урона' },
  }] };
}
async function cmdGive(env, p) {
  const g = await dcAdminGate(env, p);
  if (g.err) return { content: g.err };
  const o = {};
  for (const x of p.data.options || []) o[x.name] = x.value;
  const acc = await accOf(env, 'discord', String(o['игрок']));
  if (!acc) return { content: 'Этот игрок ещё не входил в игру через Discord (кнопка на сайте).' };
  const r = await invGive(env, acc, String(o['предмет']), Number(o['количество']));
  if (r.error) return { content: 'Ошибка: ' + (r.error === 'not_enough' ? 'у игрока нет столько' : r.error) };
  const T = { gem: '💎', key: '🔑', chest: '📦', shield: '🛡', salvo: '💥', dbl: '⚡', aim: '🎯', repair: '🔧' };
  return { content: '✅ Готово. Теперь у игрока: ' + Object.entries(r.items).map(([k, v]) => T[k] + ' ' + v).join(' · ') };
}
// Права на сервере Discord (ADMINISTRATOR 8, MANAGE_GUILD 32) считаются админскими только при DISCORD_TRUST_SERVER_ADMINS=1:
// иначе /выдать и /боссадмин доступны ровно тем, кто перечислен в BOSS_ADMIN_IDS, и «Управление сервером» не даёт кристаллов.
const dcTrustAdmins = (env) => /^(1|true|on|yes)$/i.test(String(env.DISCORD_TRUST_SERVER_ADMINS || '').trim());
async function dcLevel(env, p) { // уровень в слэш-командах: роли участника Discord приходят в самой интеракции
  const uid = (p.member && p.member.user && p.member.user.id) || (p.user && p.user.id) || '';
  const ids = String(env.BOSS_ADMIN_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (uid && ids.includes(uid)) return 2;
  if (uid && env.DB) { const acc = await accOf(env, 'discord', uid); if (acc && await nickIsAdmin(env, acc)) return 2; } // в списке номер аккаунта, а не Discord
  const rid = dcRoleIds(env);
  if (rid.length && p.member && Array.isArray(p.member.roles) && p.member.roles.some((r) => rid.includes(String(r)))) return 1;
  if (dcTrustAdmins(env)) { try { const pm = BigInt((p.member && p.member.permissions) || '0'); if ((pm & 8n) !== 0n || (pm & 32n) !== 0n) return 1; } catch (e) { /* не число */ } }
  return 0;
}
// Общий вход админских команд бота: уровень и бан. Забаненный админ теряет /выдать и /боссадмин так же, как панель.
async function dcAdminGate(env, p) {
  if (!(await dcLevel(env, p))) return { err: 'Эта команда только для администраторов.' };
  if (!env.DB) return { err: 'База данных недоступна.' };
  const uid = (p.member && p.member.user && p.member.user.id) || (p.user && p.user.id) || '';
  const acc = uid ? await accOf(env, 'discord', uid) : null, bm = acc ? (await banMap(env))[acc] : null;
  if (bm) return { err: 'Аккаунт забанен' + (bm.until ? ' до <t:' + tsOf(bm.until) + ':f>' : '') + (bm.reason ? ': ' + esc(bm.reason) : '') + '. Команды администратора недоступны.' };
  return { acc };
}
async function cmdBossAdmin(env, p) {
  const g = await dcAdminGate(env, p);
  if (g.err) return { content: g.err };
  const o = {};
  for (const x of p.data.options || []) o[x.name] = x.value;
  const act = o['действие'];
  const r = await bossAdmin(env, { do: act === 'news' ? 'new' : act, type: act === 'news' ? 'news' : 'boss', title: o['название'], text: o['текст'], img: o['картинка'], hp: o.hp, days: o['дней'], min: o['мин'], max: o['макс'], id: o.id });
  if (r.error) return { content: 'Ошибка: ' + r.error };
  if (r.events) return { content: r.events.length ? r.events.map((e) => '`' + e.id + '` ' + (e.type === 'boss' ? '👹' : '📣') + ' ' + esc(e.title) + ' · ' + e.state + (e.type === 'boss' ? ' · ' + e.hp_now + '/' + e.hp : '')).join('\n') : 'Событий пока нет.' };
  if (act === 'hp') return { content: '✅ `' + r.id + '` · здоровье ' + r.hp_now + ' / ' + r.hp + ' · ' + r.state };
  return { content: act === 'new' || act === 'news' ? '✅ Создано: `' + r.id + '`' + (r.hp ? ' · HP ' + r.hp : '') + ' · до <t:' + tsOf(r.to) + ':f>' : '✅ `' + r.id + '` → ' + r.state };
}
// Служебная ссылка: заменяет ВСЕ команды бота на наши (старые глобальные и серверные удаляются)
async function discordRegister(req, env) {
  if (!adminKeyOk(env, adminKeyReq(req))) return new Response('forbidden', { status: 403 });
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_CLIENT_ID) return new Response('нет DISCORD_BOT_TOKEN или DISCORD_CLIENT_ID', { status: 500 });
  const h = { Authorization: 'Bot ' + env.DISCORD_BOT_TOKEN, 'Content-Type': 'application/json' }, base = 'https://discord.com/api/v10/applications/' + env.DISCORD_CLIENT_ID;
  const res = {};
  const g = await fetch(base + '/commands', { method: 'PUT', headers: h, body: JSON.stringify(DC_COMMANDS) });
  res.global = g.status; if (!g.ok) res.globalError = (await g.text()).slice(0, 300);
  if (env.DISCORD_GUILD_ID) { // старые команды, прописанные на конкретный сервер
    const s = await fetch(base + '/guilds/' + env.DISCORD_GUILD_ID + '/commands', { method: 'PUT', headers: h, body: '[]' });
    res.guild = s.status; if (!s.ok) res.guildError = (await s.text()).slice(0, 300);
  }
  res.commands = DC_COMMANDS.map((c) => c.name);
  return new Response(JSON.stringify(res, null, 1), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

// ===== Поддержка, баны и сбросы =====
// sup_tk — обращения (st: 0 новое, 1 прочитано); sup_ban — баны (until 0 = навсегда); sup_ep — «эпоха» сброса прогресса (игра по ней сбрасывает локальное сохранение);
// sup_bak — копии данных перед сбросом, чтобы можно было вернуть.
const SUP_SUBJ = { bug: 'Ошибка в игре', report: 'Жалоба на игрока', reward: 'Награда или оплата', question: 'Вопрос', other: 'Другое' };
const SUP_MAX = 300;
async function supTables(env) { await dbEnsure(env); }
// Активные баны держим в памяти на 30 секунд: проверка на каждый запрос не нагружает базу
let banC = null;
async function banMap(env, fresh) {
  if (!env.DB) return {};
  if (!fresh && banC && Date.now() - banC.t < 30000) return banC.m;
  const m = {};
  try {
    await supTables(env);
    const now = Date.now();
    for (const r of (await env.DB.prepare('SELECT acc, until, reason FROM sup_ban').all()).results || []) if (!r.until || r.until > now) m[r.acc] = { until: r.until || 0, reason: r.reason || '' };
  } catch (e) { if (banC) return banC.m; }
  banC = { t: Date.now(), m };
  return m;
}
async function banDrop(env, arr) { // убрать забаненных из списков рейтинга
  const m = await banMap(env);
  return Object.keys(m).length ? arr.filter((x) => !m[x.id]) : arr;
}
function supClean(s, max) { return [...String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()].slice(0, max).join(''); }
async function supCtx(env, acc, n) {
  const l = await accLinks(env, acc);
  return { steam: l.steam || '', google: !!l.google, discord: l.discord || '', n: n || '' };
}
// Обращение — переписка: первое сообщение лежит в sup_tk.msg, остальные в sup_msg.
// st: 0 ждёт администрацию, 1 прочитано, 2 есть ответ (игрок может ответить), 3 закрыто «решено» (архив, только просмотр).
const SUP_ADM_MAX = 500;
async function supThreads(env, rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id), ms = {};
  for (const m of (await env.DB.prepare('SELECT tid, who, msg, t FROM sup_msg WHERE tid IN (' + ids.map((_, i) => '?' + (i + 1)).join(',') + ') ORDER BY id').bind(...ids).all()).results || []) (ms[m.tid] = ms[m.tid] || []).push({ w: m.who, m: m.msg, t: m.t });
  return rows.map((r) => ({ id: r.id, acc: r.acc, nick: r.nick, subj: r.subj, t: r.t, st: r.st, rt: r.rt, ct: r.ct || null, ctx: r.ctx, msgs: [{ w: 'u', m: r.msg, t: r.t }, ...(ms[r.id] || [])] }));
}
async function apiSupport(req, env, json) {
  const s = await session(req, env);
  if (!s) return json({ error: 'unauthorized' }, 401);
  if (!env.DB) return json({ error: 'no_db' }, 503);
  await supTables(env);
  let b = {};
  try { b = await req.json(); } catch (e) { /* пусто */ }
  const open = async () => await env.DB.prepare('SELECT * FROM sup_tk WHERE acc = ?1 AND st < 3 ORDER BY id DESC LIMIT 1').bind(s.sid).first();
  if (b.subj !== undefined || b.msg !== undefined) { // новое обращение
    if (!SUP_SUBJ[b.subj]) return json({ error: 'bad_subj' }, 400);
    const msg = supClean(b.msg, SUP_MAX + 1);
    if ([...msg].length < 1) return json({ error: 'empty' }, 400);
    if ([...msg].length > SUP_MAX) return json({ error: 'too_long' }, 400);
    if (await open()) return json({ error: 'open_exists' }, 409); // одно открытое обращение за раз
    const e = await effLook(env, s.sid, s.n, s.a || '');
    const ctx = await supCtx(env, s.sid, s.n);
    await env.DB.prepare('INSERT INTO sup_tk (acc, nick, subj, msg, t, st, ctx) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)').bind(s.sid, supClean(e.n || s.n, 40), b.subj, msg, Date.now(), JSON.stringify(ctx)).run();
  } else if (b.reply !== undefined) { // ответ игрока: можно только после ответа администрации
    const msg = supClean(b.reply, SUP_MAX + 1);
    if ([...msg].length < 1) return json({ error: 'empty' }, 400);
    if ([...msg].length > SUP_MAX) return json({ error: 'too_long' }, 400);
    const cur = await open();
    if (!cur) return json({ error: 'no_open' }, 400);
    if (cur.st !== 2) return json({ error: 'wait_admin' }, 409);
    await env.DB.prepare('INSERT INTO sup_msg (tid, who, msg, t) VALUES (?1, ?2, ?3, ?4)').bind(cur.id, 'u', msg, Date.now()).run();
    await env.DB.prepare('UPDATE sup_tk SET st = 0, rt = NULL WHERE id = ?1').bind(cur.id).run();
  }
  const cur = await open();
  const arch = (await env.DB.prepare('SELECT * FROM sup_tk WHERE acc = ?1 AND st = 3 ORDER BY COALESCE(ct, t) DESC LIMIT 30').bind(s.sid).all()).results || [];
  const th = await supThreads(env, cur ? [cur, ...arch] : arch), bm = (await banMap(env))[s.sid];
  const cl = (x) => ({ id: x.id, subj: x.subj, t: x.t, st: x.st, rt: x.rt, ct: x.ct, msgs: x.msgs });
  return json({ ok: true, cur: cur ? cl(th[0]) : null, arch: th.slice(cur ? 1 : 0).map(cl), ban: bm || null, subjects: SUP_SUBJ, max: SUP_MAX });
}
// Данные игрока для копии перед сбросом
async function supSnap(env, acc, kind, adm) {
  const sidp = season(env, 'TANK_PROGRESS_SEASON') + '|' + acc;
  const d = {};
  if (kind === 'prog') {
    d.sid = sidp;
    d.parts = (await env.DB.prepare('SELECT k, rev, v FROM tk_part WHERE sid = ?1').bind(sidp).all()).results || [];
    d.ledger = (await env.DB.prepare('SELECT op, d, t FROM tk_ledger WHERE sid = ?1').bind(sidp).all()).results || [];
  } else if (kind === 'rate') {
    d.tk = (await env.DB.prepare('SELECT * FROM tk_rate WHERE id = ?1').bind(acc).all()).results || [];
    d.mj = {};
    for (const t of ['u', 't']) {
      const k = pfx(env, 'MJ_SEASON', t) + acc, r = await env.RATING.getWithMetadata(k);
      if (r && r.value !== null) d.mj[k] = { v: r.value, m: r.metadata || null };
    }
  }
  const r = await env.DB.prepare('INSERT INTO sup_bak (t, acc, kind, data, adm) VALUES (?1, ?2, ?3, ?4, ?5)').bind(Date.now(), acc, kind, JSON.stringify(d), adm).run();
  return r.meta && r.meta.last_row_id;
}
// Выборочный сброс прогресса Танчиков: классы (l, m, h), опыт, монеты, снаряды или всё сразу (all).
// Донатная валюта и инвентарь лежат в других таблицах и не затрагиваются; скины тоже отдельно (what: skins).
async function supResetProg(env, acc, what) {
  const sidp = season(env, 'TANK_PROGRESS_SEASON') + '|' + acc, W = new Set(what), up = env.DB.prepare('INSERT INTO sup_ep (acc, ep) VALUES (?1, 1) ON CONFLICT(acc) DO UPDATE SET ep = ep + 1').bind(acc);
  if (W.has('all')) for (const w of ['l', 'm', 'h', 'xp', 'coins', 'shells']) W.add(w); // «всё» не трогает скины: они как донатная покупка сбрасываются отдельно
  const cls = ['l', 'm', 'h'].filter((c) => W.has(c)), one = new Set(what.filter((w) => w.startsWith('tank:')).map((w) => w.slice(5))), isC = (id) => cls.includes(String(id)[0]) || one.has(String(id));
  const P = {};
  for (const r of (await env.DB.prepare('SELECT k, rev, v FROM tk_part WHERE sid = ?1').bind(sidp).all()).results || []) { try { P[r.k] = JSON.parse(r.v); } catch (e) { /* битая часть пропускается */ } }
  const ch = new Set();
  const dropIds = (o) => { if (o && typeof o === 'object') for (const id of Object.keys(o)) if (isC(id)) delete o[id]; };
  if (cls.length || one.size) {
    if (P.tanks) {
      P.tanks.tk = (P.tanks.tk || []).filter((id) => !isC(id) || id === 'l1');
      if (!P.tanks.tk.includes('l1')) P.tanks.tk.unshift('l1');
      if (P.tanks.tank && !P.tanks.tk.includes(P.tanks.tank)) P.tanks.tank = 'l1';
      if (P.tanks.lt) for (const c of Object.keys(P.tanks.lt)) if (isC(P.tanks.lt[c])) delete P.tanks.lt[c];
      ch.add('tanks');
    }
    if (P.xp) { dropIds(P.xp.xp); ch.add('xp'); }
    if (P.mods) { dropIds(P.mods.mod); dropIds(P.mods.eq); ch.add('mods'); }
    if (P.skills) { dropIds(P.skills.sk); ch.add('skills'); }
    if (P.ammo) { dropIds(P.ammo.am); dropIds(P.ammo.brk); ch.add('ammo'); }
    if (P.waves && cls.length) { for (const f of ['mw', 'kl']) if (P.waves[f]) for (const c of cls) P.waves[f][c] = 0; ch.add('waves'); }
  }
  if (W.has('skins') && P.skills) { P.skills.sks = {}; ch.add('skills'); }
  for (const w of what) { // отдельные скины: skin:<танк> — все скины танка, skin:<танк>:<скин> — один
    const m = /^skin:([lmh]\d{1,2}[a-z]?)(?::([a-z][a-z0-9]{0,5}))?$/.exec(w);
    if (!m || !P.skills || !P.skills.sks || !P.skills.sks[m[1]]) continue;
    const o = P.skills.sks[m[1]];
    if (!m[2]) delete P.skills.sks[m[1]];
    else { o.own = (o.own || []).filter((k) => k !== m[2]); if (o.sel === m[2]) o.sel = 'g'; }
    ch.add('skills');
  }
  if (W.has('xp') && P.xp) { P.xp.xp = {}; P.xp.fx = 0; ch.add('xp'); }
  if ((W.has('shells') || cls.length === 3) && P.ammo) { // «Все танки» забирает и склад снарядов; склад общий по калибру, поэтому при сбросе одного класса он остаётся
    P.ammo.st = {}; P.ammo.am = {}; delete P.ammo.lg; ch.add('ammo'); }
  const st = [];
  for (const k of ch) st.push(env.DB.prepare('UPDATE tk_part SET rev = rev + 1, v = ?3 WHERE sid = ?1 AND k = ?2').bind(sidp, k, JSON.stringify(P[k])));
  if (W.has('coins')) st.push(env.DB.prepare('DELETE FROM tk_ledger WHERE sid = ?1').bind(sidp));
  st.push(up);
  await env.DB.batch(st);
}
async function apiAdminSup(req, env, json) {
  const a = await adminAuth(req, env, json);
  if (a.err) return a.err;
  const b = a.body || {}, adm = a.s.sid;
  await supTables(env);
  await admTables(env);
  // «me» — только свой аккаунт: главный админ может сбросить, скачать, записать и откатить свой прогресс.
  // Цель берётся из входа, ввести чужой номер нельзя. Забаннить или сбросить рейтинг себя по-прежнему нельзя.
  const selfOf = async (w) => {
    if (String(w) !== 'me') return null;
    if (a.lvl < 2) return { error: 'not_owner' };
    let nick = '';
    try { const r = await env.DB.prepare('SELECT nick FROM pf_prof WHERE sid = ?1').bind(adm).first(); nick = (r && r.nick) || ''; } catch (e) { /* профиля нет */ }
    return { sid: adm, nick, me: true };
  };
  const who = async (w) => { const s = await selfOf(w); return s || findPlayer(env, w); };
  if (b.list) {
    const rows = (await env.DB.prepare(b.arch ? 'SELECT * FROM sup_tk WHERE st = 3 ORDER BY COALESCE(ct, t) DESC LIMIT 100' : 'SELECT * FROM sup_tk WHERE st < 3 ORDER BY (st = 0) DESC, id DESC LIMIT 100').all()).results || [];
    const nw = await env.DB.prepare('SELECT COUNT(*) AS c FROM sup_tk WHERE st = 0').first();
    const bm = await banMap(env, true);
    return json({ ok: true, new: (nw && nw.c) || 0, list: (await supThreads(env, rows)).map((r) => { let c = {}; try { c = JSON.parse(r.ctx || '{}'); } catch (e) { /* пусто */ } return { ...r, ctx: c, ban: bm[r.acc] || null }; }) });
  }
  if (b.count) { const nw = await env.DB.prepare('SELECT COUNT(*) AS c FROM sup_tk WHERE st = 0').first(); return json({ ok: true, new: (nw && nw.c) || 0 }); }
  if (b.read) { await env.DB.prepare('UPDATE sup_tk SET st = 1, rt = ?2 WHERE id = ?1 AND st = 0').bind(Number(b.read) || 0, Date.now()).run(); return json({ ok: true }); }
  if (b.reply || b.close) { // ответ игроку; закрытие с пометкой «решено» отправляет обращение в архив
    const x = b.reply || b.close, id = Number(x.id) || 0, msg = supClean(x.msg, SUP_ADM_MAX + 1), tk = await env.DB.prepare('SELECT * FROM sup_tk WHERE id = ?1').bind(id).first();
    if (!tk) return json({ error: 'no_ticket' }, 404);
    if (tk.st === 3) return json({ error: 'closed' }, 409);
    if ([...msg].length > SUP_ADM_MAX) return json({ error: 'too_long' }, 400);
    if (b.reply && !msg) return json({ error: 'empty' }, 400);
    const now = Date.now();
    if (msg) await env.DB.prepare('INSERT INTO sup_msg (tid, who, msg, t) VALUES (?1, ?2, ?3, ?4)').bind(id, 'a', msg, now).run();
    if (b.close) { await env.DB.prepare('UPDATE sup_tk SET st = 3, ct = ?2, rt = COALESCE(rt, ?2) WHERE id = ?1').bind(id, now).run(); await admLog(env, adm, tk.acc, 'supclose', '№' + id, id, supClean(msg, 60)); }
    else await env.DB.prepare('UPDATE sup_tk SET st = 2, rt = COALESCE(rt, ?2) WHERE id = ?1').bind(id, now).run();
    return json({ ok: true });
  }
  if (b.reopen) { // вернуть из архива в работу, если у игрока нет другого открытого обращения
    const tk = await env.DB.prepare('SELECT * FROM sup_tk WHERE id = ?1 AND st = 3').bind(Number(b.reopen) || 0).first();
    if (!tk) return json({ error: 'no_ticket' }, 404);
    if (await env.DB.prepare('SELECT 1 AS x FROM sup_tk WHERE acc = ?1 AND st < 3').bind(tk.acc).first()) return json({ error: 'open_exists' }, 409);
    await env.DB.prepare('UPDATE sup_tk SET st = 1, ct = NULL WHERE id = ?1').bind(tk.id).run();
    return json({ ok: true });
  }
  if (b.del) { const id = Number(b.del) || 0; await env.DB.prepare('DELETE FROM sup_msg WHERE tid = ?1').bind(id).run(); await env.DB.prepare('DELETE FROM sup_tk WHERE id = ?1').bind(id).run(); return json({ ok: true }); }
  if (b.bans) {
    const bm = await banMap(env, true), out = [];
    for (const [acc, x] of Object.entries(bm)) { const r = await env.DB.prepare('SELECT nick FROM pf_prof WHERE sid = ?1').bind(acc).first(); out.push({ acc, nick: (r && r.nick) || '', until: x.until, reason: x.reason }); }
    return json({ ok: true, bans: out });
  }
  if (b.pinfo) { // сводка по игроку перед наказанием или сбросом
    const p = await who(b.pinfo);
    if (p.error) return json({ error: p.error }, 404);
    const sidp = season(env, 'TANK_PROGRESS_SEASON') + '|' + p.sid;
    const rate = (await env.DB.prepare('SELECT ss, wl, wm, wh, s, b FROM tk_rate WHERE id = ?1 ORDER BY ss DESC LIMIT 3').bind(p.sid).all()).results || [];
    const pc = await env.DB.prepare('SELECT COUNT(*) AS c FROM tk_part WHERE sid = ?1').bind(sidp).first();
    const bal = await env.DB.prepare('SELECT COALESCE(SUM(d), 0) AS b FROM tk_ledger WHERE sid = ?1').bind(sidp).first();
    const bm = (await banMap(env, true))[p.sid] || null;
    const baks = (await env.DB.prepare('SELECT id, t, kind FROM sup_bak WHERE acc = ?1 ORDER BY id DESC LIMIT 6').bind(p.sid).all()).results || [];
    const pr = {};
    for (const q of (await env.DB.prepare('SELECT k, v FROM tk_part WHERE sid = ?1').bind(sidp).all()).results || []) { try { pr[q.k] = JSON.parse(q.v); } catch (e) { /* пусто */ } }
    const sks = {};
    for (const [tk, o] of Object.entries((pr.skills && pr.skills.sks) || {})) if (o && Array.isArray(o.own) && o.own.length) sks[tk] = o.own;
    return json({ ok: true, tk: (pr.tanks && pr.tanks.tk) || [], sks, me: !!p.me, sid: p.sid, nick: p.nick, ctx: await supCtx(env, p.sid, ''), admin: (await adminLevel(env, p.sid)) > 0, rate, parts: (pc && pc.c) || 0, bal: (bal && bal.b) || 0, ban: bm, baks });
  }
  if (b.ban) {
    const p = await who(b.ban.who);
    if (p.error) return json({ error: p.error }, 404);
    const dn = await adminTargetDeny(env, p.sid, a.lvl, { admin: 'is_admin', owner: 'is_owner' });
    if (dn) return json({ error: dn }, 400);
    const days = Math.max(0, Math.min(3650, Math.floor(Number(b.ban.days) || 0))), until = days ? Date.now() + days * 86400000 : 0, reason = supClean(b.ban.reason, 120);
    await env.DB.prepare('INSERT INTO sup_ban (acc, t, until, reason, adm) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(acc) DO UPDATE SET t = excluded.t, until = excluded.until, reason = excluded.reason, adm = excluded.adm').bind(p.sid, Date.now(), until, reason, adm).run();
    banC = null; cacheDrop(env);
    await admLog(env, adm, p.sid, 'ban', days ? days + ' дн.' : 'навсегда', days, reason);
    return json({ ok: true, sid: p.sid, nick: p.nick, until });
  }
  if (b.unban) {
    const p = await who(b.unban);
    if (p.error) return json({ error: p.error }, 404);
    const bn = await env.DB.prepare('SELECT adm FROM sup_ban WHERE acc = ?1').bind(p.sid).first();
    // Свой бан снять можно; чужой — только если ты выше автора: бан админа своего уровня и главного снимает главный админ
    if (bn && bn.adm && bn.adm !== adm) {
      const dn = await adminTargetDeny(env, bn.adm, a.lvl, { admin: 'unban_peer', owner: 'unban_owner' });
      if (dn) return json({ error: dn }, 400);
    }
    await env.DB.prepare('DELETE FROM sup_ban WHERE acc = ?1').bind(p.sid).run();
    banC = null;
    await admLog(env, adm, p.sid, 'unban', '', 0, '');
    return json({ ok: true, sid: p.sid, nick: p.nick });
  }
  if (b.rrate || b.rprog) { // сбросы: необратимое действие, поэтому нужно подтверждение; перед этим сохраняется копия
    const x = b.rrate || b.rprog;
    if (!x.confirm) return json({ error: 'no_confirm' }, 400);
    const p = await who(x.who);
    if (p.error) return json({ error: p.error }, 404);
    const dn = p.me ? '' : await adminTargetDeny(env, p.sid, a.lvl, { admin: 'res_admin', owner: 'res_owner' });
    if (dn) return json({ error: dn }, 400);
    if (b.rrate) {
      const scope = x.scope === 'mj' || x.scope === 'tk' ? x.scope : 'all';
      const bid = await supSnap(env, p.sid, 'rate', adm);
      if (scope !== 'mj') { await tkTables(env); await env.DB.prepare('DELETE FROM tk_rate WHERE id = ?1').bind(p.sid).run(); }
      if (scope !== 'tk') for (const t of ['u', 't']) await env.RATING.delete(pfx(env, 'MJ_SEASON', t) + p.sid);
      cacheDrop(env);
      await admLog(env, adm, p.sid, 'resetrate', scope, bid, 'копия №' + bid);
      return json({ ok: true, sid: p.sid, nick: p.nick, bid });
    }
    await tkTables(env);
    const what = (Array.isArray(x.what) && x.what.length ? x.what : ['all']).filter((w) => ['l', 'm', 'h', 'xp', 'coins', 'shells', 'skins', 'all'].includes(w) || /^skin:[lmh]\d{1,2}[a-z]?(:[a-z][a-z0-9]{0,5})?$/.test(w) || /^tank:[lmh]\d{1,2}[a-z]?$/.test(w));
    if (!what.length) return json({ error: 'bad_request' }, 400);
    const bid = await supSnap(env, p.sid, 'prog', adm);
    await supResetProg(env, p.sid, what);
    await admLog(env, adm, p.sid, 'resetprog', what.join(','), bid, 'копия №' + bid);
    return json({ ok: true, sid: p.sid, nick: p.nick, bid });
  }
  if (b.pexp) { // \u043F\u0440\u043E\u0433\u0440\u0435\u0441\u0441 \u0438\u0433\u0440\u043E\u043A\u0430 \u043E\u0434\u043D\u0438\u043C \u0444\u0430\u0439\u043B\u043E\u043C: \u0447\u0430\u0441\u0442\u0438 \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u0438\u044F, \u0431\u0430\u043B\u0430\u043D\u0441 \u043C\u043E\u043D\u0435\u0442 \u0438 \u043F\u0440\u0435\u0434\u043C\u0435\u0442\u043E\u0432, \u044D\u043F\u043E\u0445\u0430
    const pl = await who(b.pexp);
    if (pl.error) return json({ error: pl.error }, 404);
    const dn = pl.me ? '' : await adminTargetDeny(env, pl.sid, a.lvl, { admin: 'exp_admin', owner: 'exp_owner' });
    if (dn) return json({ error: dn }, 400);
    await tkTables(env);
    await invTables(env);
    await supTables(env);
    const sn = season(env, 'TANK_PROGRESS_SEASON'), sidp = sn + '|' + pl.sid;
    const parts = (await env.DB.prepare('SELECT k, v FROM tk_part WHERE sid = ?1').bind(sidp).all()).results || [];
    const led = await env.DB.prepare('SELECT COALESCE(SUM(d), 0) AS b FROM tk_ledger WHERE sid = ?1').bind(sidp).first();
    const inv = (await env.DB.prepare("SELECT item, SUM(d) AS n FROM tk_inv_log WHERE sid = ?1 AND item <> 'daily' GROUP BY item").bind(sidp).all()).results || [];
    const er = await env.DB.prepare('SELECT ep FROM sup_ep WHERE acc = ?1').bind(pl.sid).first();
    const d = new Date(), pad = (x) => String(x).padStart(2, '0'), items = {};
    for (const r of inv) if (Number(r.n) > 0) items[r.item] = Math.round(Number(r.n));
    const out = {
      v: 1, t: d.toISOString(), site: env.SITE_URL || '', acc: pl.sid, nick: pl.nick || '', season: sn, ep: (er && er.ep) || 0,
      coins: Number(led && led.b) || 0, items,
      parts: parts.map((r) => { let v = r.v; try { v = JSON.parse(r.v); } catch (e) { /* \u043F\u0443\u0441\u0442\u043E */ } return { k: r.k, v }; }),
    };
    const name = 'rust-mahjong-progress-' + pl.sid + '-' + d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + '.json';
    return json(out, 200, { 'Content-Disposition': 'attachment; filename="' + name + '"', 'Cache-Control': 'no-store' });
  }
  if (b.pimp) { // \u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u044C \u043F\u0440\u043E\u0433\u0440\u0435\u0441\u0441: \u043F\u0440\u043E\u0432\u0435\u0440\u043A\u0430 \u043E\u0442\u043F\u0435\u0447\u0430\u0442\u043A\u043E\u043C, \u0437\u0430\u0442\u0435\u043C \u0437\u0430\u043C\u0435\u043D\u0430 \u0447\u0430\u0441\u0442\u0435\u0439, \u043C\u043E\u043D\u0435\u0442 \u0438 \u043F\u0440\u0435\u0434\u043C\u0435\u0442\u043E\u0432 \u0438 \u044D\u043F\u043E\u0445\u0430 +1
    if (Number(req.headers.get('content-length') || 0) > 400000) return json({ error: 'too_big', bytes: 400000 }, 413);
    await tkTables(env);
    await invTables(env);
    await supTables(env);
    const f = b.pimp, bad = [];
    if (!f || typeof f !== 'object' || Array.isArray(f) || !Array.isArray(f.parts)) return json({ error: 'bad_progress' }, 400);
    if (f.parts.length > 20) return json({ error: 'bad_progress', bad: ['\u0447\u0430\u0441\u0442\u0435\u0439 \u0431\u043E\u043B\u044C\u0448\u0435 20'] }, 400);
    const parts = [];
    for (const x of f.parts) {
      const k = String((x && x.k) || '');
      if (!TK_PARTS.includes(k) && k !== 'ach') { bad.push(k || '?'); continue; }
      let v = x && x.v;
      if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { bad.push(k); continue; } }
      if (!v || typeof v !== 'object' || Array.isArray(v)) { bad.push(k); continue; }
      const s = JSON.stringify(v);
      if (s.length > 30000) { bad.push(k + ' (\u0431\u043E\u043B\u044C\u0448\u043E\u0439)'); continue; }
      if (parts.some((q) => q.k === k)) { bad.push(k + ' (\u043F\u043E\u0432\u0442\u043E\u0440)'); continue; }
      parts.push({ k, v: s });
    }
    const coins = Math.max(0, Math.min(1e12, Math.round(Number(f.coins) || 0))), items = [];
    const fi = f.items && typeof f.items === 'object' && !Array.isArray(f.items) ? f.items : {};
    for (const k of Object.keys(fi)) {
      if (!INV_ITEMS.includes(k)) { bad.push('\u043F\u0440\u0435\u0434\u043C\u0435\u0442 ' + k.slice(0, 16)); continue; }
      const q = Math.max(0, Math.min(1e9, Math.round(Number(fi[k]) || 0)));
      if (q) items.push({ item: k, n: q });
    }
    if (!parts.length && !coins && !items.length) bad.push('\u0432 \u0444\u0430\u0439\u043B\u0435 \u043D\u0435\u0442 \u043D\u0438 \u0447\u0430\u0441\u0442\u0435\u0439, \u043D\u0438 \u043C\u043E\u043D\u0435\u0442, \u043D\u0438 \u043F\u0440\u0435\u0434\u043C\u0435\u0442\u043E\u0432');
    if (bad.length) return json({ error: 'bad_progress', bad: bad.slice(0, 8) }, 400);
    const pl = await who(b.who || f.acc);
    if (pl.error) return json({ error: pl.error }, 404);
    const dn = pl.me ? '' : await adminTargetDeny(env, pl.sid, a.lvl, { admin: 'imp_admin', owner: 'imp_owner' });
    if (dn) return json({ error: dn }, 400);
    if (String(f.acc || '') && String(f.acc) !== pl.sid) return json({ error: 'acc_mismatch', acc: pl.sid }, 409);
    const sn = season(env, 'TANK_PROGRESS_SEASON'), sidp = sn + '|' + pl.sid;
    const led = await env.DB.prepare('SELECT COALESCE(SUM(d), 0) AS b FROM tk_ledger WHERE sid = ?1').bind(sidp).first();
    const inv = (await env.DB.prepare("SELECT item, SUM(d) AS n FROM tk_inv_log WHERE sid = ?1 AND item <> 'daily' GROUP BY item").bind(sidp).all()).results || [];
    const pc = await env.DB.prepare('SELECT COUNT(*) AS c FROM tk_part WHERE sid = ?1').bind(sidp).first();
    const er = await env.DB.prepare('SELECT ep FROM sup_ep WHERE acc = ?1').bind(pl.sid).first();
    const now = {}, have = {};
    for (const r of inv) if (Number(r.n) > 0) now[r.item] = Math.round(Number(r.n));
    for (const x of items) have[x.item] = x.n;
    const hash = await restoreHash({ acc: pl.sid, parts, coins, items });
    const rep = {
      ok: true, dry: !!b.dry, hash, sid: pl.sid, nick: pl.nick || '',
      from: typeof f.season === 'string' ? f.season.slice(0, 20) : '', season: sn,
      ep: (er && er.ep) || 0, epFile: Math.max(0, Math.round(Number(f.ep) || 0)),
      parts: parts.map((x) => x.k), partsNow: (pc && pc.c) || 0,
      coins, coinsNow: Number(led && led.b) || 0, items: have, itemsNow: now,
    };
    if (b.dry) return json(rep);
    if (!b.expect) return json({ ...rep, ok: false, error: 'expect_required' }, 400);
    if (String(b.expect) !== hash) return json({ ...rep, ok: false, error: 'stale_progress' }, 409);
    // \u0417\u0430\u043C\u0435\u043D\u0430, \u0430 \u043D\u0435 \u043D\u0430\u0447\u0438\u0441\u043B\u0435\u043D\u0438\u0435: \u043F\u043E\u0432\u0442\u043E\u0440\u043D\u0430\u044F \u0437\u0430\u0433\u0440\u0443\u0437\u043A\u0430 \u0442\u043E\u0433\u043E \u0436\u0435 \u0444\u0430\u0439\u043B\u0430 \u0434\u0430\u0451\u0442 \u0442\u043E\u0442 \u0436\u0435 \u0440\u0435\u0437\u0443\u043B\u044C\u0442\u0430\u0442 \u0438 \u0441\u043D\u043E\u0432\u0430 \u043F\u043E\u0434\u043D\u0438\u043C\u0430\u0435\u0442 \u044D\u043F\u043E\u0445\u0443
    const st = [
      env.DB.prepare('DELETE FROM tk_part WHERE sid = ?1').bind(sidp),
      env.DB.prepare('DELETE FROM tk_ledger WHERE sid = ?1').bind(sidp),
      env.DB.prepare('DELETE FROM tk_inv_log WHERE sid = ?1').bind(sidp),
    ];
    if (parts.length) st.push(env.DB.prepare('INSERT INTO tk_part (sid, k, rev, v) VALUES ' + parts.map((_, i) => '(?1, ?' + (i * 2 + 2) + ', 1, ?' + (i * 2 + 3) + ')').join(', ')).bind(sidp, ...parts.flatMap((x) => [x.k, x.v])));
    if (coins > 0) st.push(env.DB.prepare("INSERT INTO tk_ledger (sid, op, d, t) VALUES (?1, 'snap', ?2, ?3)").bind(sidp, coins, Date.now()));
    for (const x of items) st.push(env.DB.prepare("INSERT INTO tk_inv_log (sid, op, item, d, t) VALUES (?1, 'snap', ?2, ?3, ?4)").bind(sidp, x.item, x.n, Date.now()));
    st.push(env.DB.prepare('INSERT INTO sup_ep (acc, ep) VALUES (?1, 1) ON CONFLICT(acc) DO UPDATE SET ep = ep + 1').bind(pl.sid));
    await env.DB.batch(st);
    await admLog(env, adm, pl.sid, 'progress', rep.from || sn, parts.length, '\u043C\u043E\u043D\u0435\u0442 ' + coins + ', \u043F\u0440\u0435\u0434\u043C\u0435\u0442\u043E\u0432 ' + items.length);
    return json({ ...rep, dry: false, wrote: { parts: parts.length, coins, items: items.length, ep: rep.ep + 1 } });
  }
  if (b.restore) { // вернуть данные из копии
    const r = await env.DB.prepare('SELECT * FROM sup_bak WHERE id = ?1').bind(Number(b.restore) || 0).first();
    if (!r) return json({ error: 'no_backup' }, 404);
    const dn = (r.acc === adm && a.lvl >= 2) ? '' : await adminTargetDeny(env, r.acc, a.lvl, { admin: 'back_admin', owner: 'back_owner' });
    if (dn) return json({ error: dn }, 400);
    let d = {};
    try { d = JSON.parse(r.data); } catch (e) { return json({ error: 'bad_backup' }, 500); }
    await tkTables(env);
    if (r.kind === 'prog') {
      const st = [env.DB.prepare('DELETE FROM tk_part WHERE sid = ?1').bind(d.sid), env.DB.prepare('DELETE FROM tk_ledger WHERE sid = ?1').bind(d.sid)];
      for (const x of d.parts || []) st.push(env.DB.prepare('INSERT INTO tk_part (sid, k, rev, v) VALUES (?1, ?2, ?3, ?4)').bind(d.sid, x.k, (x.rev | 0) + 1, x.v));
      for (const x of d.ledger || []) st.push(env.DB.prepare('INSERT OR REPLACE INTO tk_ledger (sid, op, d, t) VALUES (?1, ?2, ?3, ?4)').bind(d.sid, x.op, x.d, x.t));
      st.push(env.DB.prepare('INSERT INTO sup_ep (acc, ep) VALUES (?1, 1) ON CONFLICT(acc) DO UPDATE SET ep = ep + 1').bind(r.acc));
      await env.DB.batch(st);
    } else {
      for (const x of d.tk || []) await env.DB.prepare('INSERT OR REPLACE INTO tk_rate (ss, id, n, a, s, b, wl, wm, wh, kl, km, kh, tl, tm, th, kx) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)').bind(x.ss, x.id, x.n, x.a, x.s, x.b, x.wl, x.wm, x.wh, x.kl, x.km, x.kh, x.tl, x.tm, x.th, x.kx === undefined ? null : x.kx).run();
      for (const [k, x] of Object.entries(d.mj || {})) await env.RATING.put(k, x.v, x.m ? { metadata: x.m } : undefined);
      cacheDrop(env);
    }
    await admLog(env, adm, r.acc, 'restore', r.kind, r.id, 'копия №' + r.id);
    return json({ ok: true });
  }
  return json({ error: 'bad_request' }, 400);
}
function cacheDrop(env) { try { if (env) kvDrop(env, ['tanks:wave', 'tanks:boss', 'tanks:score', 'mjboard', 'mjspeed', 'board']); } catch (e) { /* ничего */ } }

// ===== Все таблицы и колонки в одном месте =====
// tkTables, invTables, bossTables, supTables, tsTables, achWork, cfgWork, cosTable зовут только dbEnsure.
// Новую таблицу добавляем строкой в DDL, новую колонку — строкой в ALTER_COLS. Больше мест нет.
const DDL = [
  'CREATE TABLE IF NOT EXISTS tk_ledger (sid TEXT NOT NULL, op TEXT NOT NULL, d INTEGER NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (sid, op))',
  'CREATE TABLE IF NOT EXISTS tk_part (sid TEXT NOT NULL, k TEXT NOT NULL, rev INTEGER NOT NULL, v TEXT NOT NULL, PRIMARY KEY (sid, k))',
  'CREATE TABLE IF NOT EXISTS tk_rate (ss TEXT NOT NULL, id TEXT NOT NULL, n TEXT, a TEXT, s INTEGER DEFAULT 0, b INTEGER DEFAULT 0, wl INTEGER DEFAULT 0, wm INTEGER DEFAULT 0, wh INTEGER DEFAULT 0, kl INTEGER DEFAULT 0, km INTEGER DEFAULT 0, kh INTEGER DEFAULT 0, tl TEXT, tm TEXT, th TEXT, PRIMARY KEY (ss, id))',
  'CREATE TABLE IF NOT EXISTS acc_ident (prov TEXT NOT NULL, subj TEXT NOT NULL, acc TEXT NOT NULL, PRIMARY KEY (prov, subj))',
  'CREATE INDEX IF NOT EXISTS acc_ident_acc ON acc_ident (acc)',
  'CREATE TABLE IF NOT EXISTS dc_beta (acc TEXT PRIMARY KEY, did TEXT NOT NULL, t INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS tk_run (id TEXT PRIMARY KEY, bosses INTEGER DEFAULT 0, kills INTEGER DEFAULT 0, t INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS tk_live (ss TEXT PRIMARY KEY, live TEXT NOT NULL, tank TEXT, wave INTEGER, t INTEGER NOT NULL, hold INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS tk_inv_log (sid TEXT NOT NULL, op TEXT NOT NULL, item TEXT NOT NULL, d INTEGER NOT NULL, t INTEGER, PRIMARY KEY (sid, op, item))',
  'CREATE INDEX IF NOT EXISTS tk_inv_log_sid ON tk_inv_log (sid, item)',
  SQL_EVENT,
  'CREATE TABLE IF NOT EXISTS tk_boss_dmg (eid TEXT NOT NULL, sid TEXT NOT NULL, n TEXT, a TEXT, dmg INTEGER DEFAULT 0, runs INTEGER DEFAULT 0, PRIMARY KEY (eid, sid))',
  'CREATE INDEX IF NOT EXISTS tk_boss_dmg_d ON tk_boss_dmg (eid, dmg)',
  'CREATE TABLE IF NOT EXISTS tk_boss_day (eid TEXT NOT NULL, sid TEXT NOT NULL, day INTEGER NOT NULL, used INTEGER DEFAULT 0, resets INTEGER DEFAULT 0, PRIMARY KEY (eid, sid, day))',
  'CREATE TABLE IF NOT EXISTS tk_boss_run (id TEXT PRIMARY KEY, eid TEXT NOT NULL, sid TEXT NOT NULL, t INTEGER NOT NULL, tank TEXT, fin INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS sup_tk (id INTEGER PRIMARY KEY AUTOINCREMENT, acc TEXT NOT NULL, nick TEXT, subj TEXT, msg TEXT, t INTEGER, st INTEGER DEFAULT 0, rt INTEGER, ctx TEXT)',
  'CREATE INDEX IF NOT EXISTS sup_tk_acc ON sup_tk (acc, st)',
  'CREATE TABLE IF NOT EXISTS sup_msg (id INTEGER PRIMARY KEY AUTOINCREMENT, tid INTEGER NOT NULL, who TEXT, msg TEXT, t INTEGER)',
  'CREATE INDEX IF NOT EXISTS sup_msg_tid ON sup_msg (tid)',
  'CREATE TABLE IF NOT EXISTS sup_ban (acc TEXT PRIMARY KEY, t INTEGER, until INTEGER DEFAULT 0, reason TEXT, adm TEXT)',
  'CREATE TABLE IF NOT EXISTS sup_ep (acc TEXT PRIMARY KEY, ep INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS sup_bak (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, acc TEXT, kind TEXT, data TEXT, adm TEXT)',
  SQL_TSTATS,
  SQL_CFG,
  SQL_COSDEF,
  'CREATE TABLE IF NOT EXISTS tk_achdef (id TEXT PRIMARY KEY, data TEXT, t INTEGER)',
  'CREATE TABLE IF NOT EXISTS adm_log (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, adm TEXT, sid TEXT, nick TEXT, kind TEXT, item TEXT, n INTEGER, note TEXT)',
  'CREATE TABLE IF NOT EXISTS tk_dq_run (sid TEXT NOT NULL, day INTEGER NOT NULL, run TEXT NOT NULL, w INTEGER, k INTEGER, b INTEGER, PRIMARY KEY (sid, day, run))',
  'CREATE TABLE IF NOT EXISTS pay_log (op TEXT PRIMARY KEY, sid TEXT, label TEXT, amount REAL, gems INTEGER, st TEXT, t INTEGER, fwd TEXT, sign_ok INTEGER, tries INTEGER DEFAULT 0, note TEXT, adm TEXT, ct INTEGER)',
  "CREATE TABLE IF NOT EXISTS pf_prof (sid TEXT PRIMARY KEY, nick TEXT, nick_lc TEXT, nick_n INTEGER DEFAULT 0, fr TEXT DEFAULT '', dc TEXT DEFAULT '')",
  'CREATE UNIQUE INDEX IF NOT EXISTS pf_nick_lc ON pf_prof (nick_lc) WHERE nick_lc IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS pf_cos (sid TEXT NOT NULL, item TEXT NOT NULL, src TEXT, t INTEGER, PRIMARY KEY (sid, item))',
];
const ALTER_COLS = [ // колонки, добавленные позже схемы: ошибка «такая колонка уже есть» — норма
  'ALTER TABLE tk_rate ADD COLUMN kx TEXT', // убито врагов по типам (JSON) — для достижений
  'ALTER TABLE tk_run ADD COLUMN kx TEXT', // что по типам уже учтено в этом забеге
  'ALTER TABLE tk_live ADD COLUMN hold INTEGER DEFAULT 0', // 1 — вкладка в фоне: блокировка держится до 15:30
  'ALTER TABLE sup_tk ADD COLUMN ct INTEGER',
  "ALTER TABLE pf_prof ADD COLUMN bg TEXT DEFAULT ''",
  "ALTER TABLE pf_prof ADD COLUMN av TEXT DEFAULT ''",
  'ALTER TABLE tk_boss_day ADD COLUMN dmg INTEGER DEFAULT 0',
  'ALTER TABLE tk_boss_day ADD COLUMN gx INTEGER DEFAULT 0',
  'ALTER TABLE tk_event ADD COLUMN aw TEXT',
  'ALTER TABLE tk_event ADD COLUMN del_h INTEGER', // срок показа после победы/окончания, часов (пусто = 24)
  'ALTER TABLE tk_event ADD COLUMN dead_t INTEGER', // когда босса победили
  'ALTER TABLE tk_event ADD COLUMN img_x REAL', // кадр картинки плашки: точка по горизонтали, 0–1
  'ALTER TABLE tk_event ADD COLUMN img_y REAL', // то же по вертикали
  'ALTER TABLE tk_event ADD COLUMN st TEXT', // ТТХ мирового босса: JSON ar/he/hit/cd1/cd2/dm/sp/cdm
  'ALTER TABLE tk_event ADD COLUMN skin TEXT', // папка скина босса в img/tanks (пусто — boss/world)
  'ALTER TABLE tk_event ADD COLUMN skin_z REAL', // множитель размера картинки скина, 0.3–3
  'ALTER TABLE tk_event ADD COLUMN stl TEXT', // стиль текста события: JSON {'t':…,'b':…}
];
let dbReady = false;
async function dbEnsure(env) {
  if (!env.DB || dbReady) return;
  await env.DB.batch(DDL.map((s) => env.DB.prepare(s)));
  for (const s of ALTER_COLS) { try { await env.DB.prepare(s).run(); } catch (e) { /* колонка уже есть */ } }
  dbReady = true;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // Адрес сайта запоминаем до подмешивания настроек: содержимое config.json не должно менять проверку источника запроса
    const gameOrigin = String(env.GAME_ORIGIN || '').replace(/\/+$/, '');
    if (env.DB && req.method !== 'OPTIONS') { // правки экономики из игры: только ключи из CFG_DEF, иначе config.json подменил бы GAME_ORIGIN, SESSION_SECRET и прочие переменные воркера
      const c = await cfgAll(env), safe = {};
      for (const k of Object.keys(c || {})) if (CFG_DEF[k]) safe[k] = c[k];
      if (Object.keys(safe).length) env = { ...env, ...safe, __base: env };
    }
    const cors = {
      'Access-Control-Allow-Origin': env.GAME_ORIGIN,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      Vary: 'Origin',
    };
    const json = (data, status = 200, extra = {}) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { ...cors, 'Content-Type': 'application/json', ...extra },
      });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!env.SESSION_SECRET || !env.GAME_URL || !env.GAME_ORIGIN || !env.RATING)
      return json({ error: 'not_configured' }, 500);

    try {
      if (env.DB && url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/admin/') && !PUBLIC_API.has(url.pathname)) { // забаненному закрыт весь сайт, кроме входа, поддержки и публичных списков
        const h = req.headers.get('Authorization') || '', sp = await verify(h.startsWith('Bearer ') ? h.slice(7) : '', env.SESSION_SECRET), bm = sp && sp.k === 's' ? (await banMap(env))[sp.sid] : null;
        if (bm) return json({ error: 'banned', until: bm.until, reason: bm.reason }, 403);
      }
      // Админка: только POST (кроме /api/admin/me) и только со своего сайта — чужая страница не дёрнет её от имени вошедшего админа
      if (url.pathname.startsWith('/api/admin/')) {
        const me = url.pathname === '/api/admin/me';
        if (req.method !== 'POST' && !(me && req.method === 'GET')) return json({ error: 'method' }, 405, { Allow: me ? 'GET, POST' : 'POST' });
        if (req.method === 'POST' && String(req.headers.get('Origin') || '').replace(/\/+$/, '') !== gameOrigin) return json({ error: 'bad_origin' }, 403);
      }
      switch (url.pathname) {
        case '/auth/steam': return steamStart(url);
        case '/auth/callback': return await steamCallback(url, env);
        case '/auth/google': return await authGoogle(req, env, json);
        case '/auth/discord': return await discordAuth(url, env);
        case '/discord': return req.method === 'POST' ? await discordInteraction(req, env, ctx, url) : json({ error: 'method' }, 405);
        case '/discord/register': return await discordRegister(req, env);
        case '/api/me': return await apiMe(req, env, json);
        case '/api/link-google': return await apiLinkGoogle(req, env, json);
        case '/api/discord-role': return await apiDiscordRole(req, env, json);
        case '/api/link-start': return await apiLinkStart(req, env, json);
        case '/api/start': return await apiStart(req, env, json);
        case '/api/complete': return await apiComplete(req, env, json);
        case '/api/promos': return await apiPromos(req, env, json);
        case '/api/leaderboard': return await apiBoard(env, json);
        case '/api/speed': return await apiSpeed(env, json);
        case '/api/tank': return await apiTank(req, env, json);
        case '/api/tanks': return await apiTanks(url, env, json);
        case '/api/board': return await apiBoardAll(env, json);
        case '/api/tkp': return await apiTkp(req, env, json);
        case '/api/boss': return await apiBoss(req, env, json);
        case '/api/boss/start': return await apiBossStart(req, env, json);
        case '/api/boss/finish': return await apiBossFinish(req, env, json);
        case '/api/boss/buy': return await apiBossBuy(req, env, json);
        case '/api/boss/reset': return await apiBossReset(req, env, json);
        case '/boss/admin': return await bossAdminHttp(req, url, env);
        case '/inv/admin': return await invAdminHttp(req, url, env);
        case '/pay/last': {
          if (!adminKeyOk(env, adminKeyReq(req))) return new Response('forbidden', { status: 403 });
          return new Response((await env.RATING.get('ymlast')) || 'нет уведомлений', { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
        }
        case '/api/profile': return await apiProfile(req, env, json);
        case '/api/player': return await apiPlayer(req, url, env, json);
        case '/api/tstats': return await apiTStats(req, env, json);
        case '/api/admin/me': return await apiAdminMe(req, env, json);
        case '/api/admin/tank': return await apiAdminTank(req, env, json);
        case '/api/admin/event': return await apiAdminEvent(req, env, json);
        case '/api/admin/cfg': return await apiAdminCfg(req, env, json);
        case '/api/admin/config': return await apiAdminConfig(req, env, json);
        case '/api/admin/publish': return await apiAdminPublish(req, env, json);
        case '/api/admin/cos': return await apiAdminCos(req, env, json);
        case '/api/admin/ach': return await apiAdminAch(req, env, json);
        case '/api/admin/sup': return await apiAdminSup(req, env, json);
        case '/api/admin/pay': return await apiAdminPay(req, env, json);
        case '/api/admin/dump': return await apiAdminDump(req, env, json);
        case '/api/admin/restore': return await apiAdminRestore(req, env, json);
        case '/api/admin/cfgload': return await apiAdminCfgLoad(req, env, json);
        case '/api/support': return await apiSupport(req, env, json);
        case '/api/tk/skin': return await apiTkSkin(req, env, json);
        case '/api/tk/ach': return await apiTkAch(req, env, json);
        case '/api/cosdefs': return await apiCosDefs(req, env, json);
        case '/api/nick': return await apiNick(req, env, json);
        case '/api/cos/equip': return await apiCosEquip(req, env, json);
        case '/pay/yoomoney': return await payYoomoney(req, env);
        case '/api/inv': return await apiInv(req, env, json);
        case '/api/inv/use': return await apiInvUse(req, env, json);
        case '/api/inv/open': return await apiInvOpen(req, env, json);
        case '/api/inv/daily': return await apiInvDaily(req, env, json);
        case '/api/dq': return await apiDq(req, env, json);
        case '/api/dq/claim': return await apiDqClaim(req, env, json);
        case '/api/inv/buy': return await apiInvBuy(req, env, json);
        case '/api/seasons': return await apiSeasons(env, json);
        default: return json({ error: 'not_found' }, 404);
      }
    } catch (e) {
      // В журнал Cloudflare (Observability): путь и стек. Тела запросов и секретов здесь нет
      console.error('worker_error', url.pathname, (e && e.stack) || String(e));
      return json({ error: 'server_error' }, 500);
    }
  },
};

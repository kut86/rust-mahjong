/* Сервис-воркер: игра открывается быстро и работает без сети (кроме рейтинга и сохранений).
   Версию вручную править больше не нужно: html и скрипты при каждом запуске берутся с сервера,
   а кеш используется только если сети нет (или она не ответила за NET мс). Поэтому любая правка
   на сайте доезжает до игрока при следующем запуске игры. Картинки по-прежнему берутся из кеша.
   API игры сюда не попадает. */
const CORE = 'rm-core', IMG = 'rm-img';
const FILES = ['index.html', 'tanki.html', 'mahjong.html', 'privacy.html', 'shell.js', 'frames.js', 'manifest.json'];
const NET = 4000; // сколько ждём сеть, прежде чем отдать сохранённую копию
const base = self.registration.scope;

function save(key, r) { // удачный ответ сети кладём в кеш — им воспользуемся, если сети не будет
  if (!r || !r.ok) return;
  const cl = r.clone();
  caches.open(CORE).then(c => c.put(key, cl)).catch(() => {});
}
// Сначала сеть, потом кеш: правка на сайте видна сразу, без новой версии воркера
function fresh(req, key) {
  return new Promise(resolve => {
    let done = false;
    const ok = r => { if (done) return false; done = true; clearTimeout(tm); resolve(r); return true; };
    const tm = setTimeout(() => {
      caches.open(CORE).then(c => c.match(key)).then(h => {
        if (!h) return fetch(req).then(ok, () => ok(Response.error()));
        ok(h); // медленная сеть: отдаём копию, а сетевой ответ ниже всё равно обновит кеш
      }).catch(() => {});
    }, NET);
    fetch(new Request(req, { cache: 'no-cache' })).then(r => { save(key, r); ok(r); })
      .catch(() => caches.open(CORE).then(c => c.match(key)).then(h => ok(h || Response.error())).catch(() => ok(Response.error())));
  });
}
self.addEventListener('install', e => { // при первой установке и при каждом изменении самого sw.js
  e.waitUntil(caches.open(CORE).then(c => Promise.all(FILES.map(f => fetch(new Request(base + f, { cache: 'reload' })).then(r => { if (r.ok) return c.put(base + f, r) }).catch(() => {})))));
}); // skipWaiting не вызываем: новая версия ждёт, пока игрок нажмёт «Обновить», чтобы не подменить игру посреди боя
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CORE && k !== IMG).map(k => caches.delete(k)))));
});
// Номер версии для кнопки в профиле: дата последнего обновления index.html (03.12.26)
function ver(port) {
  return caches.open(CORE).then(c => c.match(base + 'index.html')).then(h => {
    const d = h && (h.headers.get('last-modified') || h.headers.get('date'));
    const t = d ? new Date(d) : null, p = n => String(n).padStart(2, '0');
    port.postMessage(t && !isNaN(t) ? p(t.getDate()) + '.' + p(t.getMonth() + 1) + '.' + String(t.getFullYear()).slice(2) : '');
  }).catch(() => { try { port.postMessage('') } catch (err) {} });
}
self.addEventListener('message', e => {
  if (e.data === 'SKIP') self.skipWaiting();
  else if (e.data === 'VER' && e.ports && e.ports[0]) e.waitUntil(ver(e.ports[0]));
});
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin !== location.origin || !u.href.startsWith(base)) return; // API и чужие адреса идут напрямую
  const path = u.pathname.slice(new URL(base).pathname.length) || 'index.html';
  if (FILES.includes(path) || r.mode === 'navigate') { // страницы и скрипты: сеть, а без сети — кеш
    e.respondWith(fresh(r, base + (FILES.includes(path) ? path : 'index.html')));
    return;
  }
  if (path === 'config.json') { // настройки игры: сначала сеть, без сети — последняя сохранённая копия
    e.respondWith(fetch(r).then(n => { if (n.ok) { const c = n.clone(); caches.open(IMG).then(x => x.put(base + 'config.json', c)); } return n; }).catch(() => caches.open(IMG).then(c => c.match(base + 'config.json')).then(h => h || Response.error())));
    return;
  }
  if (/^img\//.test(path)) { // картинки: из кеша, если нет — из сети и в кеш (ошибки 404 не кешируем)
    e.respondWith(caches.open(IMG).then(c => c.match(r).then(h => h || fetch(r).then(n => { if (n.ok) c.put(r, n.clone()); return n }))));
  }
});

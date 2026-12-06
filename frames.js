/* frames.js — рамки и украшения аватаров (рейтинг, профиль).
 *
 * КАК ДОБАВИТЬ НОВУЮ РАМКУ ИЛИ УКРАШЕНИЕ
 *  1. В worker.js, в каталоге COS, добавьте строку, например:  'fr:t1': 'Рамка чемпиона'  (рамка — 'fr:…', украшение — 'dc:…').
 *  2. Здесь добавьте запись с тем же именем без префикса: FRAMES.t1 (для 'fr:t1') или DECOS.t1 (для 'dc:t1').
 *     Подложка строки рейтинга — 'bg:…' в COS и PLATES.имя здесь (colors — цвета градиента, glow — свечение, speed — секунд на один блик, edge: true — бегущий ободок и молнии по краю).
 *  3. Если нужно выдавать её за босса — добавьте правило в BOSS_AWARDS в worker.js (например, за 1 место).
 *  Внешний вид задают параметры, рисовать ничего не нужно:
 *    n      — название, которое видит игрок
 *    colors — цвета молний и обводки (любое количество)
 *    bolts  — сколько молний
 *    len    — длина молний (доля радиуса аватара)
 *    width  — толщина молнии
 *    speed  — длительность одного цикла в секундах (меньше = быстрее)
 *    glow   — цвет свечения
 *    ring   — толщина сплошной бегущей обводки в пикселях (0 — без обводки)  [только рамки]
 *    arcs   — молнии, бегущие по кругу вокруг рамки                         [только украшения]
 */

/* Страж масштаба: Ctrl/⌘+колесо, щипок (Safari gesture) и двухпальцевый щипок на Android не меняют зум страницы,
 * а колесо над полем боя (#c) не прокручивает страницу под канвасом. Общий для всех страниц, которые подключают frames.js. */
(function () {
  if (window.__zoomLock) return;
  window.__zoomLock = 1;
  var off = function (e) { e.preventDefault(); };
  addEventListener('wheel', function (e) { if (e.ctrlKey || e.metaKey || (e.target && e.target.id === 'c')) off(e); }, { passive: false });
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(function (t) { addEventListener(t, off, { passive: false }); });
  var pch = function (e) { if (e.touches && e.touches.length > 1) off(e); };
  addEventListener('touchstart', pch, { passive: false });
  addEventListener('touchmove', pch, { passive: false });
  addEventListener('touchend', function (e) { if (e.touches && e.touches.length) off(e); }, { passive: false });
})();

(function () {
  var FRAMES = {
    bp: { n: 'Участник боя с боссом', colors: ['#4fc3ff', '#b07cff', '#ff5fd2', '#ffd24a', '#5cff9d'], bolts: 12, len: 0.32, width: 2.4, speed: 3.2, glow: '#8ab4ff', ring: 3 }
  };
  var DECOS = {
    bp: { n: 'Грозовое украшение', colors: ['#fff27a', '#7af0ff', '#ff7ae6', '#9a7aff'], bolts: 5, arcs: 5, len: 0.5, width: 2, speed: 2.4, glow: '#b07cff' }
  };

  var PLATES = {
    bp: { n: 'Грозовая подложка', colors: ['#4fc3ff', '#b07cff', '#ff5fd2', '#ffd24a'], glow: '#b07cff', speed: 4.5, edge: true }
  };

  var NS = 'http://www.w3.org/2000/svg', CSS_DONE = false;
  function css() {
    if (CSS_DONE) return; CSS_DONE = true;
    var s = document.createElement('style');
    s.textContent =
      '.pfx{position:relative;display:inline-block;vertical-align:middle;width:var(--s,28px);height:var(--s,28px);margin-right:8px;flex:none}' +
      '.pfx>.pfx-av{width:100%;height:100%;border-radius:50%;object-fit:cover;display:block;margin:0;position:relative;z-index:1;background:#2b3035}' +
      '.pfx>.pfx-ph{display:flex;align-items:center;justify-content:center;font:700 calc(var(--s,28px)*.45) sans-serif;color:#fff;text-transform:uppercase}' +
      '.pfx-ring{position:absolute;inset:calc(var(--rw,3px)*-1 - 1px);border-radius:50%;z-index:0;animation:pfx-spin calc(var(--sp,3s)*1.6) linear infinite;' +
      '-webkit-mask:radial-gradient(farthest-side,transparent calc(100% - var(--rw,3px) - 1px),#000 calc(100% - var(--rw,3px)));mask:radial-gradient(farthest-side,transparent calc(100% - var(--rw,3px) - 1px),#000 calc(100% - var(--rw,3px)));filter:drop-shadow(0 0 3px var(--gl,#8ab4ff))}' +
      '.pfx-l{position:absolute;inset:-30%;width:160%;height:160%;z-index:2;pointer-events:none;overflow:visible;filter:drop-shadow(0 0 2.5px var(--gl,#8ab4ff))}' +
      '.pfx-l.d{z-index:3;animation:pfx-spin calc(var(--sp,3s)*5) linear infinite reverse}.pfx-l.f{animation:pfx-spin calc(var(--sp,3s)*9) linear infinite}' +
      '.pfx-b{fill:none;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:1;animation:pfx-shoot var(--sp,3s) linear infinite}' +
      '.pfx-a{fill:none;stroke-linecap:round;stroke-linejoin:round;animation:pfx-flick calc(var(--sp,3s)*.7) steps(1,end) infinite}' +
      '.pfx-pl{background-image:linear-gradient(100deg,transparent 38%,rgba(255,255,255,.16) 50%,transparent 62%),var(--pg);background-size:260% 100%,100% 100%;background-repeat:no-repeat;animation:pfx-sheen var(--sp,4.5s) linear infinite}' +
      '@property --bc{syntax:"<color>";inherits:true;initial-value:#b07cff}' +
      '.pfx-pl td.rk{background-color:var(--p0,transparent)}' +
      '.pfx-pi td{color:#fff;text-shadow:0 1px 3px rgba(0,0,0,.95),0 0 2px rgba(0,0,0,.9)}.pfx-pi td.lab,.pfx-pi td.ab{color:rgba(255,255,255,.82)}.pfx-pi td.ab.hi{color:#ffb070}' +
      '.pfx-pl td.rk,.pfx-pl.pfx-s td:first-child{box-shadow:inset 3px 0 0 var(--pa,#b07cff)}' +
      '.pfx-pl.pfx-e td{--bt:inset 0 0 0 0 transparent;--bb:inset 0 0 0 0 transparent;--br:inset 0 0 0 0 transparent;--bl:inset 0 0 0 0 transparent;--it:none;--ib:none;--il:none;--ir:none;' +
      'box-shadow:var(--bt),var(--bb),var(--br),var(--bl);background-image:var(--it),var(--ib),var(--il),var(--ir);background-repeat:repeat-x,repeat-x,repeat-y,repeat-y;' +
      'background-position:0 0,0 100%,0 0,100% 0;background-size:auto 8px,auto 8px,8px auto,8px auto;animation:pfx-edge var(--sp,4.5s) linear infinite,pfx-run calc(var(--sp,4.5s)*.4) linear infinite}' +
      '.pfx-pl.pfx-t td{--bt:inset 0 2px 0 var(--bc);--it:var(--zh)}.pfx-pl.pfx-b td{--bb:inset 0 -2px 0 var(--bc);--ib:var(--zh)}' +
      '.pfx-pl.pfx-e td.rk{--bb:inset 0 -2px 0 var(--bc);--ib:var(--zh)}' +
      '.pfx-pl.pfx-e td:last-child{--br:inset -2px 0 0 var(--bc);--ir:var(--zv)}' +
      '.pfx-pl.pfx-e td.rk,.pfx-pl.pfx-e.pfx-s td:first-child{--bl:inset 3px 0 0 var(--bc);--il:var(--zv)}' +
      '@keyframes pfx-edge{0%{--bc:var(--c0)}25%{--bc:var(--c1)}50%{--bc:var(--c2)}75%{--bc:var(--c3)}100%{--bc:var(--c0)}}' +
      '@keyframes pfx-run{to{background-position:32px 0,-32px 100%,0 32px,100% -32px}}' +
      '@keyframes pfx-sheen{0%{background-position:160% 0,0 0}100%{background-position:-60% 0,0 0}}' +
      '.pfx-im{position:absolute;z-index:3;pointer-events:none;left:calc((1 - var(--k,1.4))*50%);top:calc((1 - var(--k,1.4))*50%);width:calc(var(--k,1.4)*100%);height:calc(var(--k,1.4)*100%)}' +
      '.pfx-im.d{z-index:4}.pfx-im>img{width:100%;height:100%;object-fit:contain;display:block}' +
      '.pfx-im.sp{animation:pfx-spin var(--is,20s) linear infinite}.pfx-im.pu>img{animation:pfx-pulse 2.2s ease-in-out infinite}' +
      '.pfx-sk{fill:#fff;animation:pfx-flick calc(var(--sp,2.4s)*.8) steps(1,end) infinite}' +
      '@keyframes pfx-pulse{0%,100%{transform:scale(.94);opacity:.85}50%{transform:scale(1.06);opacity:1}}' +
      '@keyframes pfx-sheen4{0%{background-position:160% 0,0 0,0 0,50% 50%}100%{background-position:-60% 0,0 0,0 0,50% 50%}}' +
      '@keyframes pfx-spin{to{transform:rotate(360deg)}}' +
      '@keyframes pfx-shoot{0%{stroke-dashoffset:1;opacity:1}16%{stroke-dashoffset:0;opacity:1}30%{opacity:.9}48%{opacity:0;stroke-dashoffset:0}100%{opacity:0;stroke-dashoffset:0}}' +
      '@keyframes pfx-flick{0%{opacity:1}12%{opacity:.15}24%{opacity:1}38%{opacity:.35}52%{opacity:1}70%{opacity:0}85%{opacity:.8}100%{opacity:1}}' +
      '.pfx-card{position:relative;width:100%;background-size:100% 100%;background-repeat:no-repeat;--lh:100px;overflow:visible}.pfx-ce{position:absolute;transform:translate(-50%,-50%);white-space:nowrap;text-align:center}' +
      '.pfx-c-av{width:100px;height:100px}.pfx-c-av .pfx{margin:0}.pfx-c-name{font-weight:700;color:#fff;line-height:1.1;text-shadow:0 1px 3px #000,0 0 10px rgba(0,0,0,.9)}.pfx-c-name small{display:block;font-size:.62em;font-weight:500;opacity:.9}' +
      '.pfx-chip{display:inline-flex;align-items:center;gap:.4em;padding:.22em .8em .22em .6em;border-radius:999px;font-weight:600;font-size:inherit;color:#fff;border:1px solid rgba(242,193,78,.75);background:linear-gradient(135deg,rgba(242,193,78,.4),rgba(40,34,20,.82));box-shadow:0 0 10px rgba(242,193,78,.4),inset 0 1px 0 rgba(255,255,255,.14);text-shadow:0 1px 2px rgba(0,0,0,.7)}' +
      '.pfx-card.pfx-drag .pfx-ce{cursor:grab;touch-action:none;outline:1px dashed rgba(255,255,255,.7);outline-offset:2px}.pfx-card.pfx-drag .pfx-ce:active{cursor:grabbing}' +
      '@media (prefers-reduced-motion:reduce){.pfx *,.pfx-pl{animation:none!important}.pfx-b{opacity:.85;stroke-dashoffset:0}}';
    document.head.appendChild(s);
  }
  // Детерминированный «случайный» ряд: у одной и той же рамки всегда одинаковый узор
  function rng(seed) { var x = seed >>> 0 || 1; return function () { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; }; }
  function hash(str) { var h = 2166136261; for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function mk(tag, attrs) { var e = document.createElementNS(NS, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); return e; }
  var R0 = 31.25; // радиус аватара в системе svg 100×100 при увеличении 160%

  // Лучи-молнии, расходящиеся от рамки наружу
  function boltsSvg(d, key, cls) {
    var svg = mk('svg', { viewBox: '0 0 100 100', class: 'pfx-l ' + cls }), rnd = rng(hash(key)), n = d.bolts === 0 ? 0 : (d.bolts || 8);
    for (var i = 0; i < n; i++) {
      var a = (i / n) * Math.PI * 2 + (rnd() - 0.5) * 0.35, len = R0 * (d.len || 0.3) * (0.7 + rnd() * 0.6), r = R0 + 1.5, steps = 4, pts = [];
      for (var k = 0; k <= steps; k++) {
        var rr = r + (len * k) / steps, off = k === 0 || k === steps ? 0 : (rnd() - 0.5) * 5, ta = a + off / rr;
        pts.push((50 + Math.cos(ta) * rr).toFixed(1) + ',' + (50 + Math.sin(ta) * rr).toFixed(1));
      }
      var p = mk('polyline', { points: pts.join(' '), pathLength: 1, class: 'pfx-b', stroke: d.colors[i % d.colors.length], 'stroke-width': d.width || 2 });
      p.style.animationDelay = (-rnd() * (d.speed || 3)).toFixed(2) + 's';
      svg.appendChild(p);
    }
    return svg;
  }
  // Молнии, бегущие дугами по кругу вокруг рамки
  function arcsSvg(d, key) {
    var svg = mk('svg', { viewBox: '0 0 100 100', class: 'pfx-l d' }), rnd = rng(hash(key + 'a')), n = d.arcs === 0 ? 0 : (d.arcs || 5);
    for (var i = 0; i < n; i++) {
      var a0 = (i / n) * Math.PI * 2 + rnd() * 0.3, span = 0.5 + rnd() * 0.45, r = R0 + 6 + rnd() * 4, steps = 9, pts = [];
      for (var k = 0; k <= steps; k++) {
        var rr = r + (k === 0 || k === steps ? 0 : (rnd() - 0.5) * 5), ta = a0 + (span * k) / steps;
        pts.push((50 + Math.cos(ta) * rr).toFixed(1) + ',' + (50 + Math.sin(ta) * rr).toFixed(1));
      }
      var p = mk('polyline', { points: pts.join(' '), class: 'pfx-a', stroke: d.colors[i % d.colors.length], 'stroke-width': d.width || 2 });
      p.style.animationDelay = (-rnd() * (d.speed || 2)).toFixed(2) + 's';
      svg.appendChild(p);
    }
    return svg;
  }
  // Картинка из репозитория вокруг аватара (вращение и пульсация по параметрам)
  function imgLayer(d, below) {
    var s = document.createElement('span'); s.className = 'pfx-im' + (below ? '' : ' d') + (d.spin > 0 ? ' sp' : '') + (d.pulse ? ' pu' : '');
    s.style.setProperty('--k', d.imgScale || (below ? 1.35 : 1.7)); if (d.spin > 0) s.style.setProperty('--is', d.spin + 's');
    var im = document.createElement('img'); im.src = d.img; im.alt = ''; im.onerror = function () { s.style.display = 'none'; }; s.appendChild(im);
    return s;
  }
  // Мерцающие искры вокруг аватара
  function sparksSvg(d, key) {
    var svg = mk('svg', { viewBox: '0 0 100 100', class: 'pfx-l f' }), rnd = rng(hash(key + 's')), n = d.sparks || 0, c = d.colors || ['#fff'];
    for (var i = 0; i < n; i++) {
      var a = rnd() * Math.PI * 2, rr = R0 + 3 + rnd() * 14, r = 0.7 + rnd() * 1.3;
      var p = mk('circle', { cx: (50 + Math.cos(a) * rr).toFixed(1), cy: (50 + Math.sin(a) * rr).toFixed(1), r: r.toFixed(2), class: 'pfx-sk', fill: c[i % c.length] });
      p.style.animationDelay = (-rnd() * (d.speed || 2.4)).toFixed(2) + 's'; p.style.fill = c[i % c.length];
      svg.appendChild(p);
    }
    return svg;
  }
  function ident(v, pre) { return v && v.indexOf(pre) === 0 ? v.slice(pre.length) : ''; }

  /* PFX.el(src, name, f, size) — аватар с рамкой.
   *   src  — адрес картинки (https://…) или пустая строка (тогда рисуется кружок с первой буквой)
   *   f    — ['fr:bp','dc:bp','bg:bp'] (рамка, украшение, подложка) или пустое значение
   *   size — размер аватара в пикселях */
  function el(src, name, f, size) {
    css();
    var fr = FRAMES[ident(f && f[0], 'fr:')], dc = DECOS[ident(f && f[1], 'dc:')];
    var w = document.createElement('span'); w.className = 'pfx'; w.style.setProperty('--s', (size || 28) + 'px');
    var av;
    if (src && src.indexOf('https://') === 0) { av = document.createElement('img'); av.src = src; av.alt = ''; av.className = 'pfx-av'; }
    else { av = document.createElement('span'); av.className = 'pfx-av pfx-ph'; av.textContent = String(name || '?').trim().charAt(0) || '?'; }
    w.appendChild(av);
    if (fr) {
      var ring = document.createElement('span'); ring.className = 'pfx-ring';
      ring.style.setProperty('--rw', (fr.ring === undefined ? 3 : fr.ring) + 'px'); ring.style.setProperty('--sp', (fr.speed || 3) + 's'); ring.style.setProperty('--gl', fr.glow || '#8ab4ff');
      ring.style.background = 'conic-gradient(' + fr.colors.concat(fr.colors[0]).join(',') + ')';
      if (fr.ring === 0) ring.style.display = 'none';
      w.appendChild(ring);
      if (fr.bolts !== 0) { var s1 = boltsSvg(fr, f[0], 'f'); s1.style.setProperty('--sp', (fr.speed || 3) + 's'); s1.style.setProperty('--gl', fr.glow || '#8ab4ff'); w.appendChild(s1); }
      if (fr.img) w.appendChild(imgLayer(fr, true));
    }
    if (dc) {
      if (dc.img) w.appendChild(imgLayer(dc, false));
      if (dc.sparks) { var s4 = sparksSvg(dc, f[1]); s4.style.setProperty('--sp', (dc.speed || 2.4) + 's'); w.appendChild(s4); }
      var s2 = arcsSvg(dc, f[1]); s2.style.setProperty('--sp', (dc.speed || 2.4) + 's'); s2.style.setProperty('--gl', dc.glow || '#b07cff'); w.appendChild(s2);
      if (dc.bolts) { var s3 = boltsSvg({ colors: dc.colors, bolts: dc.bolts, len: dc.len, width: dc.width, speed: dc.speed }, f[1] + 'b', 'f'); s3.style.setProperty('--sp', (dc.speed || 2.4) + 's'); s3.style.setProperty('--gl', dc.glow || '#b07cff'); w.appendChild(s3); }
    }
    return w;
  }
  /* PFX.row(tr, f, mode) — подложка всей строки игрока в рейтинге (f[2] = 'bg:bp'). */
  // Бегущая молния по краю: плитка-зигзаг с градиентом цветов подложки (горизонтальная и вертикальная)
  function zig(c, vert) {
    var id = 'g', st = c.concat(c[0]).map(function (x, i, a) { return '<stop offset="' + Math.round(i / (a.length - 1) * 100) + '%" stop-color="' + x + '"/>'; }).join('');
    var pts = vert ? '4,0 1,4 6,9 2,14 6,19 1,25 4,32' : '0,4 4,1 9,6 14,2 19,6 25,1 32,4';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + (vert ? 8 : 32) + '" height="' + (vert ? 32 : 8) + '"><defs><linearGradient id="' + id + '" x1="0" y1="0" x2="' + (vert ? 0 : 1) + '" y2="' + (vert ? 1 : 0) + '">' + st + '</linearGradient></defs>' +
      '<polyline points="' + pts + '" fill="none" stroke="url(#' + id + ')" stroke-opacity=".3" stroke-width="3.5" stroke-linejoin="round"/><polyline points="' + pts + '" fill="none" stroke="url(#' + id + ')" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
  }
  /* PFX.row(tr, f, mode) — подложка строки игрока в рейтинге (f[2] = 'bg:bp').
   *   mode: 1 — строка из одной линии; 't', 'm', 'b' — верхняя, средняя, нижняя строка карточки из нескольких строк. */
  function row(tr, f, mode) {
    var p = PLATES[ident(f && f[2], 'bg:')];
    if (!p || !tr) return;
    css();
    var c = p.colors.length < 2 ? [p.colors[0], p.colors[0]] : p.colors, g = c.map(function (x, i) { return x + (i % 2 ? '24' : '38') + ' ' + Math.round(i / (c.length - 1) * 100) + '%'; });
    tr.classList.add('pfx-pl');
    var single = mode === 1 || mode === true || mode === 'rk', pimg = mode === 'rk' ? '' : p.img; // 'rk' — ячейка с номером места отдельно от карточки
    if (single) tr.classList.add('pfx-s');
    tr.style.setProperty('--pg', 'linear-gradient(90deg,' + g.join(',') + ')');
    tr.style.setProperty('--pa', p.glow || c[0]);
    tr.style.setProperty('--p0', 'color-mix(in srgb,' + c[0] + ' 22%,var(--panel,#23272a))');
    tr.style.setProperty('--sp', (p.speed || 4.5) + 's');
    if (p.edge) {
      tr.classList.add('pfx-e');
      if (single || mode === 't') tr.classList.add('pfx-t');
      if (single || mode === 'b') tr.classList.add('pfx-b');
      for (var i = 0; i < 4; i++) tr.style.setProperty('--c' + i, c[i % c.length]);
      if (p.bolts !== false) { tr.style.setProperty('--zh', zig(c, false)); tr.style.setProperty('--zv', zig(c, true)); }
    }
    // карточка из нескольких строк: картинка рисуется один раз на всю группу строк (tbody), а не на каждую строку отдельно
    var tb = (!single && pimg && tr.parentNode && tr.parentNode.tagName === 'TBODY') ? tr.parentNode : null, useImg = pimg && !tb;
    if (pimg) {
      tr.classList.add('pfx-pi');
      if (tb) {
        var dm0 = p.imgDim === undefined ? 0.55 : p.imgDim;
        tb.style.backgroundImage = 'linear-gradient(rgba(35,39,42,' + dm0 + '),rgba(35,39,42,' + dm0 + ')),url("' + pimg + '")';
        tb.style.backgroundSize = '100% 100%,cover'; tb.style.backgroundPosition = '0 0,50% 50%'; tb.style.backgroundRepeat = 'no-repeat';
      }
    }
    if (p.sheen === false || useImg) { // свой набор слоёв: [блик] + градиент + [затемнение + картинка]
      var L = [], Z = [], sh = p.sheen !== false;
      if (sh) { L.push('linear-gradient(100deg,transparent 38%,rgba(255,255,255,.16) 50%,transparent 62%)'); Z.push('260% 100%'); }
      L.push('var(--pg)'); Z.push('100% 100%');
      if (useImg) { var dm = p.imgDim === undefined ? 0.55 : p.imgDim; L.push('linear-gradient(rgba(35,39,42,' + dm + '),rgba(35,39,42,' + dm + '))'); Z.push('100% 100%'); L.push('url("' + pimg + '")'); Z.push('cover'); }
      tr.style.backgroundImage = L.join(','); tr.style.backgroundSize = Z.join(','); tr.style.backgroundRepeat = 'no-repeat'; tr.style.backgroundPosition = useImg ? (sh ? '160% 0,0 0,0 0,50% 50%' : '0 0,0 0,50% 50%') : '0 0';
      tr.style.animationName = sh ? (useImg ? 'pfx-sheen4' : 'pfx-sheen') : 'none';
      if (!sh) tr.style.animation = 'none';
    }
  }
  /* PFX.define({'fr:имя': {n:'Название', d:{…параметры…}}, …}) — подключить украшения, созданные в админке (приходят с сервера). */
  function define(map) {
    for (var id in map) {
      var t = id.slice(0, 3), k = id.slice(3), v = map[id], o = {}; for (var p in v.d) o[p] = v.d[p]; o.n = v.n; if (!o.colors || !o.colors.length) o.colors = ['#4fc3ff', '#b07cff', '#ff5fd2', '#ffd24a'];
      if (t === 'fr:') FRAMES[k] = o; else if (t === 'dc:') DECOS[k] = o; else if (t === 'bg:') PLATES[k] = o; else if (t === 'av:') AVATARS[k] = o; else if (t === 'sg:') SGB[k] = o;
    }
  }
  /* PFX.preview(kind, d, size) — пробный показ ещё не сохранённого украшения: kind 'fr' | 'dc' | 'bg' | 'sg'. Для 'bg' вернёт строку таблицы, для 'sg' — svg погона. */
  function preview(kind, d, size) {
    define({ [kind + ':__pv']: { n: '…', d: d } });
    if (kind === 'av') { var im = document.createElement('img'); im.src = d.img || ''; im.alt = ''; im.style.cssText = 'width:' + (size || 64) + 'px;height:' + (size || 64) + 'px;border-radius:50%;object-fit:cover;border:2px solid var(--rust,#c4511f)'; return im; }
    if (kind === 'bg') { var t = document.createElement('table'), tr = document.createElement('tr'), td = document.createElement('td'); t.style.cssText = 'width:100%;border-collapse:collapse'; td.style.cssText = 'height:56px;padding:0 12px;text-align:left'; td.appendChild(el('', 'A', ['', '', ''], 32)); td.appendChild(document.createTextNode('Ник игрока')); tr.appendChild(td); t.appendChild(tr); row(tr, ['', '', 'bg:__pv'], 1); return t; }
    if (kind === 'sg') { var b = document.createElement('span'); b.innerHTML = sgSvg(d, size || 64); return b.firstChild || b; }
    return el('', 'A', [kind === 'fr' ? 'fr:__pv' : '', kind === 'dc' ? 'dc:__pv' : '', ''], size || 64);
  }
  /* Карточка-плашка целиком: картинка во всю ширину, аватар / ник / титул стоят в точках, заданных в процентах от картинки (ax, ay, az — размер аватара долей высоты; nx, ny, nz; tx, ty). */
  var LAY = { ax: 0.5, ay: 0.4, az: 0.55, nx: 0.5, ny: 0.78, nz: 1, tx: 0.5, ty: 0.92 }, ARC = {};
  function layOf(p) { var o = {}; for (var k in LAY) { var v = p && p[k] !== undefined && p[k] !== '' && p[k] !== null ? Number(p[k]) : LAY[k]; o[k] = isFinite(v) ? v : LAY[k]; } return o; }
  function useCard(p) { return !!(p && p.img && p.lay !== false); }
  // Погон из админки: форма, цвета, шевроны и верхний элемент. Код 'w3', 'e5'… подменяет стандартный
  // погон этого уровня, 'sg:имя' выбирается отдельному достижению. Пустые поля берут значения ниже.
  var SGB = {}, SGD = { shape: 'strap', bg: '#141c2e', ln: '#4f9dff', lw: 1.6, ch: '#4f9dff', cn: 2, w: 1.9, gap: 4, top: 'dot', st: '#f2c14e', glow: false },
    SGX = { strap: 'M2.5 1.5h15v17l-7.5 7-7.5-7z', plate: 'M4 1.5h12a2.5 2.5 0 0 1 2.5 2.5v19a2.5 2.5 0 0 1-2.5 2.5H4A2.5 2.5 0 0 1 1.5 23V4A2.5 2.5 0 0 1 4 1.5z', rhomb: 'M10 1l8.5 12.5L10 26 1.5 13.5z', medal: 'M10 2.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17z', ribbon: 'M2.5 1.5h15v23.5l-7.5-5-7.5 5z' },
    SGBASE = { strap: 20.5, plate: 21.5, rhomb: 16, medal: 15.5, ribbon: 19.5 }, SGTOP = { strap: 5.6, plate: 5.6, rhomb: 7.4, medal: 8.4, ribbon: 5.6 };
  function sgCol(v, def) { var s = String(v == null ? '' : v); return /^#[0-9a-fA-F]{6}$/.test(s) ? s : def; }
  function sgSvg(d, size) {
    d = d || {};
    var g = function (k) { return d[k] === undefined || d[k] === null || d[k] === '' ? SGD[k] : d[k]; };
    var shape = SGX[g('shape')] ? String(g('shape')) : 'strap', base = SGBASE[shape], ty = SGTOP[shape];
    var ln = sgCol(g('ln'), SGD.ln), bg = sgCol(g('bg'), SGD.bg), ch = sgCol(g('ch'), SGD.ch), st = sgCol(g('st'), SGD.st);
    var lw = Math.max(0.5, Math.min(3, Number(g('lw')) || SGD.lw)), cw = Math.max(0.8, Math.min(3.5, Number(g('w')) || SGD.w)), cg = Math.max(2.5, Math.min(6, Number(g('gap')) || SGD.gap));
    var n = Math.max(0, Math.min(5, Math.round(Number(g('cn')) || 0))), i, y;
    var s = '<path d="' + SGX[shape] + '" fill="' + bg + '" stroke="' + ln + '" stroke-width="' + lw + '" stroke-linejoin="round"/>';
    var step = n > 1 ? Math.min(cg, (base - 8) / (n - 1)) : cg; // даже пять шевронов остаются внутри формы
    for (i = 0; i < n; i++) { y = (base - i * step).toFixed(1); s += '<path d="M5 ' + y + 'l5 3.4 5-3.4" fill="none" stroke="' + ch + '" stroke-width="' + cw + '" stroke-linecap="round" stroke-linejoin="round"/>'; }
    var top = String(g('top') || 'dot');
    if (top !== 'none') {
      var t = top === 'star' ? '<path d="M10-3.2l1.1 2.2 2.4.3-1.8 1.7.5 2.4L10 2.2 7.8 3.4l.5-2.4-1.8-1.7 2.4-.3z"/>'
        : top === 'crown' ? '<path d="M5.6 2.4v-4.4l2.2 1.6L10-2.8l2.2 2.4 2.2-1.6v4.4z"/>'
        : top === 'laurel' ? '<path d="M6.6 2.4C4.9 1.2 4.4-1.2 5.6-3.2M13.4 2.4C15.1 1.2 15.6-1.2 14.4-3.2" fill="none" stroke="' + st + '" stroke-width="1.5" stroke-linecap="round"/>'
        : '<circle cx="10" cy="0" r="1.7"/>';
      s += '<g transform="translate(0 ' + ty + ')" fill="' + st + '">' + t + '</g>';
    }
    var W = Math.max(8, Number(size) || 17), H = Math.round(W * 27 / 20);
    return '<svg class="pfx-bdg" viewBox="0 0 20 27" width="' + W + '" height="' + H + '" aria-hidden="true" style="display:inline-block;vertical-align:middle;flex:none' + (d.glow ? ';filter:drop-shadow(0 0 2px ' + ln + ')' : '') + '">' + s + '</svg>';
  }
  // Погон титула: код «категория + уровень» (w3, e5, b8, s2): цвет по категории, число шевронов и звезда по уровню 1–8
  var BCOL = { w: '#4f9dff', e: '#ff6a4a', b: '#b07cff', s: '#f2c14e' };
  function badge(code, size) {
    var str = String(code || ''), own = str.indexOf('sg:') === 0 ? SGB[str.slice(3)] : SGB[str];
    if (own) return sgSvg(own, size);
    var m = /^([webs])([1-8])$/.exec(str);
    if (!m) return '';
    var col = BCOL[m[1]], lv = +m[2], n = [1, 1, 2, 2, 3, 3, 3, 3][lv - 1], g = '';
    for (var k = 0; k < n; k++) g += '<path d="M5 ' + (10 + k * 4) + 'l5 3.4 5-3.4" fill="none" stroke="' + col + '" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>';
    var top = lv >= 7 ? '<path d="M10 2.4l1.1 2.2 2.4.3-1.8 1.7.5 2.4L10 7.8 7.8 9l.5-2.4-1.8-1.7 2.4-.3z" fill="#f2c14e"/>' : '<circle cx="10" cy="5.6" r="1.7" fill="' + col + '"/>';
    var W = Math.max(8, Number(size) || 17), H = Math.round(W * 27 / 20);
    return '<svg class="pfx-bdg" viewBox="0 0 20 27" width="' + W + '" height="' + H + '" aria-hidden="true" style="display:inline-block;vertical-align:middle;flex:none"><path d="M2.5 1.5h15v17l-7.5 7-7.5-7z" fill="#141c2e" stroke="' + (lv >= 8 ? '#f2c14e' : col) + '" stroke-width="' + (lv >= 8 ? 2.2 : 1.6) + '" stroke-linejoin="round"/>' + top + g + '</svg>';
  }
  function chip(text, tv) { var c = document.createElement('span'); c.className = 'pfx-chip'; var i = document.createElement('i'); i.style.fontStyle = 'normal'; var bg = badge(tv); if (bg) i.innerHTML = bg; else i.textContent = '🏅'; c.appendChild(i); c.appendChild(document.createTextNode(text)); return c; }
  function card(p, parts) {
    css();
    var c = document.createElement('div'), L = layOf(p), els = {};
    c.className = 'pfx-card'; c.style.backgroundImage = 'url("' + p.img + '")';
    c.style.aspectRatio = String(Number(p.ar) || ARC[p.img] || 4);
    [['av', 'a'], ['name', 'n'], ['title', 't']].forEach(function (q) {
      var e = parts[q[0]]; if (!e) return;
      var w = document.createElement('div'); w.className = 'pfx-ce pfx-c-' + q[0]; w.dataset.k = q[1];
      w.style.left = L[q[1] + 'x'] * 100 + '%'; w.style.top = L[q[1] + 'y'] * 100 + '%'; w.appendChild(e); c.appendChild(w); els[q[0]] = w;
    });
    function fit() {
      var H = c.clientHeight || c.getBoundingClientRect().height || 100; c.style.setProperty('--lh', H + 'px');
      if (els.av) els.av.style.transform = 'translate(-50%,-50%) scale(' + (H * L.az / 100) + ')';
      if (els.name) els.name.style.fontSize = (H * 0.16 * L.nz) + 'px';
      if (els.title) els.title.style.fontSize = (H * 0.11) + 'px';
    }
    if (window.ResizeObserver) new ResizeObserver(fit).observe(c);
    setTimeout(fit, 0);
    if (!Number(p.ar) && !ARC[p.img]) { var im = new Image(); im.onload = function () { if (im.naturalWidth && im.naturalHeight) { ARC[p.img] = im.naturalWidth / im.naturalHeight; c.style.aspectRatio = String(ARC[p.img]); fit(); if (c.onar) c.onar(ARC[p.img]); } }; im.src = p.img; }
    else setTimeout(function () { if (c.onar) c.onar(Number(p.ar) || ARC[p.img]); }, 0);
    return c;
  }
  var AVATARS = {}; // аватары из папки img/avatar (создаются в админке)
  window.PFX = { card: card, chip: chip, badge: badge, useCard: useCard, plateOf: function (f) { return PLATES[ident(f && f[2], 'bg:')] || null; }, LAY: LAY, AVATARS: AVATARS, FRAMES: FRAMES, DECOS: DECOS, PLATES: PLATES, define: define, preview: preview, el: el, row: row, has: function (f) { return !!(f && (f[0] || f[1])); },
    name: function (id) { var t = id && id.slice(0, 3), k = id && id.slice(3); return t === 'fr:' ? (FRAMES[k] || {}).n || id : t === 'dc:' ? (DECOS[k] || {}).n || id : t === 'bg:' ? (PLATES[k] || {}).n || id : t === 'av:' ? (AVATARS[k] || {}).n || id : id; } };
})();

/* ===== Поддержка и экран бана (общий для index.html и tanki.html) =====
 * SUP.open(api, logout)  — обращения: текущая переписка (ответ игрока возможен после ответа администрации) и вкладка «Архив» (закрытые, только просмотр).
 * SUP.ban(until, reason, api, logout) — экран бана: закрывает сайт, остаётся только связь с поддержкой. */
(function () {
  var W = window, cur = null;
  function el(t, css, txt) { var e = document.createElement(t); if (css) e.style.cssText = css; if (txt != null) e.textContent = txt; return e; }
  function fmt(t) { var d = new Date(t); return d.toLocaleDateString('ru-RU') + ' ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }); }
  function close() { if (cur) { cur.remove(); cur = null; } }
  // Телефон: кнопки окна плавно проваливаются под пальцем, а когда палец отпускают — мягко отскакивают назад. На компьютере вид не меняется.
  function stl() {
    if (document.getElementById('sup-tap')) return;
    var s = document.createElement('style'); s.id = 'sup-tap';
    s.textContent = '@media (hover:none){.sup-ov button{transition:transform .26s cubic-bezier(.34,1.55,.64,1)}.sup-ov button:active:not(:disabled){transform:translateY(2px) scale(.95);transition:transform .09s ease-out}' +
      '.sup-ov button.sup-up{animation:sup-bnc .32s ease-out}@keyframes sup-bnc{0%{transform:translateY(2px) scale(.95)}55%{transform:translateY(-1px) scale(1.02)}100%{transform:none}}}';
    document.head.appendChild(s);
  }
  var STT = { 0: ['⏳ Ждёт ответа администрации', '#f2c14e'], 1: ['👀 Прочитано, ждите ответа', '#f2c14e'], 2: ['💬 Есть ответ администрации', '#6fe08a'], 3: ['✅ Решено', '#6fe08a'] };
  function open(api, logout, ban) {
    if (cur) cur.remove();
    var ov = el('div', 'position:fixed;inset:0;background:' + (ban ? 'rgba(10,10,12,.97)' : 'rgba(0,0,0,.7)') + ';display:flex;align-items:center;justify-content:center;z-index:100000;padding:16px;overflow:auto;font-family:"Trebuchet MS",Verdana,sans-serif');
    var box = el('div', 'background:#23272a;color:#e9e4d8;border:1px solid #3a4044;border-top:5px solid ' + (ban ? '#c0392b' : '#c2511f') + ';border-radius:12px;padding:20px;max-width:460px;width:100%;max-height:94vh;overflow:auto;text-align:left;box-sizing:border-box;-webkit-user-select:text;user-select:text');
    stl(); ov.className = 'sup-ov'; ov.appendChild(box); document.body.appendChild(ov); cur = ov;
    // палец отпустили — кнопка не просто возвращается, а чуть подпрыгивает (только на телефоне)
    if (W.matchMedia && W.matchMedia('(hover:none)').matches) ov.addEventListener('pointerup', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!b || b.disabled || b.classList.contains('sup-up')) return;
      b.classList.add('sup-up');
      b.addEventListener('animationend', function h() { b.classList.remove('sup-up'); b.removeEventListener('animationend', h); });
    });
    var inp = 'width:100%;box-sizing:border-box;background:#16181a;color:#e9e4d8;border:1px solid #3a4044;border-radius:8px;padding:9px;font:inherit;font-size:15px';
    var btn = 'font:inherit;background:#c2511f;color:#fff;border:0;border-radius:8px;padding:9px 16px;cursor:pointer', grey = btn.replace('#c2511f', '#3a4044');
    var tab = 'c';
    function thread(tk) { // переписка: сообщения игрока и администрации
      var w = el('div', 'margin:6px 0');
      tk.msgs.forEach(function (m) {
        var a = m.w === 'a', b = el('div', 'margin:6px 0;padding:8px 10px;border-radius:8px;background:' + (a ? '#1f3a2a' : '#1b1e20') + ';border:1px solid ' + (a ? '#2f6a47' : '#3a4044') + ';font-size:14px;line-height:1.4');
        b.appendChild(el('div', 'opacity:.7;font-size:12px', (a ? 'Администрация' : 'Вы') + ' · ' + fmt(m.t)));
        b.appendChild(el('div', 'margin-top:2px;word-break:break-word;white-space:pre-wrap', m.m));
        w.appendChild(b);
      });
      return w;
    }
    function draw(st) {
      box.innerHTML = '';
      if (ban) {
        box.appendChild(el('h2', 'margin:0 0 8px;color:#ff7a66;font-size:22px', '⛔ Доступ закрыт'));
        box.appendChild(el('p', 'margin:0 0 6px;color:#c9c9c9;line-height:1.4', ban.until ? 'Блокировка до ' + fmt(ban.until) + '.' : 'Блокировка бессрочная.'));
        if (ban.reason) box.appendChild(el('p', 'margin:0 0 6px;color:#c9c9c9;line-height:1.4', 'Причина: ' + ban.reason));
        box.appendChild(el('p', 'margin:0 0 12px;color:#9aa3a8;line-height:1.4;font-size:14px', 'Сейчас вам доступна только связь с технической поддержкой.'));
      } else box.appendChild(el('h2', 'margin:0 0 10px;font-size:22px', '✉ Техподдержка'));
      var arch = (st && st.arch) || [], row = el('div', 'display:flex;gap:6px;margin-bottom:10px');
      [['c', 'Обращение'], ['a', 'Архив' + (arch.length ? ' (' + arch.length + ')' : '')]].forEach(function (x) {
        var b = el('button', (tab === x[0] ? btn : grey) + ';flex:1', x[1]); b.onclick = function () { tab = x[0]; draw(st); }; row.appendChild(b);
      });
      box.appendChild(row);
      var msg = el('div', 'min-height:1.3em;margin:8px 0;color:#e8743a;font-size:14px');
      var ER = { open_exists: 'Сначала дождитесь решения по прошлому обращению.', too_long: 'Слишком длинное сообщение.', empty: 'Напишите сообщение.', unauthorized: 'Нужно войти в аккаунт.', wait_admin: 'Ждите ответа администрации.', no_open: 'Обращение уже закрыто.' };
      function send(path, body, go) {
        go.disabled = true; msg.textContent = '';
        api('/api/support', body).then(function (j) { draw(j); }).catch(function (e) { go.disabled = false; msg.textContent = ER[e && e.error] || 'Не получилось отправить, попробуйте позже.'; });
      }
      function form(ph, mk) { // поле с счётчиком и кнопкой отправки
        var max = (st && st.max) || 300, ta = el('textarea', inp + ';height:100px;resize:vertical'), cnt = el('div', 'text-align:right;font-size:12px;opacity:.7;margin-top:2px', '0 / ' + max), go = el('button', btn + ';margin-right:8px', 'Отправить');
        ta.placeholder = ph; ta.maxLength = max;
        ta.oninput = function () { cnt.textContent = [...ta.value].length + ' / ' + max; };
        go.onclick = function () { var v = ta.value.trim(); if (!v) { msg.textContent = 'Напишите сообщение.'; return; } mk(v, go); };
        return [ta, cnt, msg, go];
      }
      if (tab === 'a') {
        if (!arch.length) box.appendChild(el('p', 'color:#9aa3a8;font-size:14px', 'Закрытых обращений нет.'));
        arch.forEach(function (tk) {
          var d = el('details', 'margin:6px 0;border:1px solid #3a4044;border-radius:8px;padding:6px 10px;background:#1b1e20'), sm = el('summary', 'cursor:pointer;font-size:14px');
          sm.textContent = '✅ ' + ((st.subjects || {})[tk.subj] || tk.subj) + ' · ' + fmt(tk.t);
          d.appendChild(sm); d.appendChild(thread(tk)); d.appendChild(el('div', 'font-size:12px;color:#6fe08a;margin-bottom:4px', 'Решено ' + (tk.ct ? fmt(tk.ct) : '') + '. Архив — только просмотр.'));
          box.appendChild(d);
        });
      } else {
        var c = st && st.cur;
        if (c) {
          box.appendChild(el('div', 'font-size:13px;opacity:.75', '№' + c.id + ' · ' + ((st.subjects || {})[c.subj] || c.subj)));
          box.appendChild(thread(c));
          box.appendChild(el('div', 'font-weight:700;color:' + STT[c.st][1], STT[c.st][0]));
          if (c.st === 2) {
            var f = form('Ваш ответ', function (v, go) { send('/api/support', { reply: v }, go); });
            f[0].style.marginTop = '8px'; f.forEach(function (x) { box.appendChild(x); });
          } else box.appendChild(el('p', 'margin:8px 0;color:#9aa3a8;font-size:14px', 'Написать ещё можно, когда администрация ответит.'));
        } else {
          var sel = el('select', inp + ';margin-bottom:8px'), subs = (st && st.subjects) || {};
          Object.keys(subs).forEach(function (k) { var o = el('option', '', subs[k]); o.value = k; sel.appendChild(o); });
          box.appendChild(sel);
          var f2 = form('Опишите вопрос или проблему', function (v, go) { send('/api/support', { subj: sel.value, msg: v }, go); });
          f2.forEach(function (x) { box.appendChild(x); });
        }
      }
      if (!ban) { var cl = el('button', grey + ';margin-top:12px', 'Закрыть'); cl.onclick = close; box.appendChild(cl); }
      if (ban && logout) { var lo = el('button', grey + ';margin-top:12px', 'Выйти из аккаунта'); lo.onclick = function () { close(); logout(); }; box.appendChild(lo); }
    }
    draw(null);
    api('/api/support', { get: 1 }).then(draw).catch(function () { box.appendChild(el('p', 'color:#e8743a', 'Нет связи с сервером.')); });
  }
  W.SUP = { open: function (api, logout) { open(api, logout, null); }, ban: function (until, reason, api, logout) { if (cur && cur.dataset.ban) return; open(api, logout, { until: until, reason: reason }); if (cur) cur.dataset.ban = '1'; } };
})();

/* Обновления игры (сервис-воркер): тихая загрузка в фоне, применение по кнопке в профиле */
var UPD=(function(){
  var s={st:'idle',ver:'',reg:null,btn:null,tm:0,busy:function(){return false}},CD=60000,LS='rm-upd-t';
  function ls(k,v){try{if(v===undefined)return localStorage.getItem(k);localStorage.setItem(k,v)}catch(e){}return null}
  function left(){var t=+ls(LS)||0,d=CD-(Date.now()-t);return d>0?Math.ceil(d/1000):0}
  function draw(){
    var b=s.btn;if(!b)return;var L=left(),t;
    if(!('serviceWorker' in navigator)){b.style.display='none';return}
    if(s.st=='ready')t='⬇ Обновить игру (новая версия готова)';
    else if(s.st=='loading')t='⏳ Загружаю обновление…';
    else if(s.st=='checking')t='⏳ Проверяю…';
    else if(s.st=='latest')t='✅ У вас последняя версия'+(s.ver?' ('+s.ver+')':'');
    else t='⟳ Проверить обновления'+(s.ver?' · '+s.ver:'');
    if(L&&s.st!='ready'&&s.st!='loading'&&s.st!='checking')t+=' · через '+L+' с';
    b.textContent=t;b.disabled=s.st=='loading'||s.st=='checking'||(!!L&&s.st!='ready')
  }
  function track(w){
    if(!w)return;s.st='loading';draw();
    w.addEventListener('statechange',function(){if(w.state=='installed'){s.st=navigator.serviceWorker.controller?'ready':'idle'}else if(w.state=='redundant'&&s.st=='loading')s.st='idle';draw()})
  }
  function ver(){
    var c=navigator.serviceWorker.controller;if(!c)return;
    try{var ch=new MessageChannel();ch.port1.onmessage=function(e){s.ver=String(e.data||'').slice(0,8);draw()};c.postMessage('VER',[ch.port2])}catch(e){}
  }
  function check(){
    if(!s.reg||left()||s.st=='loading'||s.st=='checking')return;
    ls(LS,String(Date.now()));if(s.st!='ready')s.st='checking';draw();
    s.reg.update().then(function(){
      if(s.reg.waiting&&navigator.serviceWorker.controller)s.st='ready';
      else if(s.reg.installing)track(s.reg.installing);
      else s.st='latest'
    }).catch(function(){s.st='idle'}).then(function(){draw()})
  }
  function apply(){
    if(!s.reg||!s.reg.waiting)return;
    if(s.busy()){alert('Сначала завершите бой, потом обновите игру.');return}
    navigator.serviceWorker.addEventListener('controllerchange',function(){location.reload()});
    s.reg.waiting.postMessage('SKIP')
  }
  s.init=function(busy){
    if(busy)s.busy=busy;
    if(!('serviceWorker' in navigator)||!/^https?:$/.test(location.protocol))return;
    navigator.serviceWorker.register('sw.js').then(function(r){
      s.reg=r;ver();
      if(r.waiting&&navigator.serviceWorker.controller)s.st='ready';
      r.addEventListener('updatefound',function(){track(r.installing)});
      setTimeout(function(){if(s.st=='idle'&&!s.busy()){try{r.update()}catch(e){}}},4000); // тихая проверка при запуске: файлы скачиваются в фоне, игра не подменяется
      draw()
    }).catch(function(){});
    setInterval(draw,1000)
  };
  s.mount=function(btn){s.btn=btn;btn.onclick=function(){s.st=='ready'?apply():check()};draw()};
  return s
})();

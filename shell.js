/* shell.js — общая оболочка страниц: масштаб страницы зафиксирован.
 * Ctrl/⌘+колесо, щипок (Safari gesture) и двухпальцевый щипок на Android не меняют зум.
 * Подключается первым на index.html, tanki.html и mahjong.html; обычные прокрутка и колесо работают как раньше. */
addEventListener('wheel', function (e) { if (e.ctrlKey || e.metaKey) e.preventDefault(); }, { passive: false });
['gesturestart', 'gesturechange', 'gestureend'].forEach(function (t) {
  addEventListener(t, function (e) { e.preventDefault(); }, { passive: false });
});
addEventListener('touchmove', function (e) { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });

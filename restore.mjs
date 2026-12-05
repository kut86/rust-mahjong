// Восстановление базы из JSON-бэкапа (админка → «Бэкап» → «⬇ Скачать бэкап»).
// Скрипт только читает JSON и печатает SQL: базу он не трогает и никуда не подключается.
//
//   node restore.mjs rust-mahjong-db-2026-12-05-1010.json > restore.sql
//   npx wrangler d1 execute <имя базы> --remote --file=restore.sql --yes
//
// Флаг --wipe: сначала очистить таблицы, чтобы получить ровно состояние из файла.
// Без флага строки добавляются и заменяются по ключу (INSERT OR REPLACE), поэтому повторный
// импорт того же файла ничего не дублирует.
import { readFileSync } from 'node:fs';

const BATCH_ROWS = 40;      // строк в одном INSERT: у D1 не больше 100 параметров на запрос
const BATCH_BYTES = 60000;  // и не больше 100 КБ на запрос — держим запас

const args = process.argv.slice(2);
const wipe = args.includes('--wipe');
const file = args.find((a) => !a.startsWith('--'));
if (!file) {
  console.error('Укажите файл бэкапа: node restore.mjs rust-mahjong-db-....json > restore.sql');
  process.exit(2);
}

let dump;
try { dump = JSON.parse(readFileSync(file, 'utf8')); }
catch (e) { console.error('Не удалось прочитать JSON: ' + e.message); process.exit(2); }
if (!dump || typeof dump !== 'object' || !dump.tables || typeof dump.tables !== 'object') {
  console.error('Это не файл бэкапа: в нём нет поля tables.');
  process.exit(2);
}

const q = (v) => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'object') return "'" + JSON.stringify(v).replace(/'/g, "''") + "'";
  return "'" + String(v).replace(/'/g, "''") + "'";
};

const parts = [];
parts.push('-- Бэкап rust-mahjong от ' + (dump.t || 'без даты') + (dump.site ? ' · ' + dump.site : ''));
if (dump.v !== 1) parts.push('-- ВНИМАНИЕ: версия файла ' + dump.v + ', скрипт рассчитан на версию 1');
if (Array.isArray(dump.cut) && dump.cut.length) {
  parts.push('-- ВНИМАНИЕ: в бэкапе обрезаны таблицы (лимит ' + dump.limit + ' строк): ' + dump.cut.join(', '));
  parts.push('-- в них вернётся только часть строк; полный дамп снимается через wrangler d1 export');
}
parts.push('');

const summary = [];
for (const [t, rows] of Object.entries(dump.tables)) {
  if (!/^[a-z_][a-z0-9_]*$/.test(t)) { console.error('Неожиданное имя таблицы: ' + t); process.exit(2); }
  if (!Array.isArray(rows)) { parts.push('-- ' + t + ': в файле null (таблицы не было) — пропущено'); summary.push(t + ': нет'); continue; }
  if (!rows.length) { parts.push('-- ' + t + ': пусто'); summary.push(t + ': 0'); continue; }
  const cols = Object.keys(rows[0]);
  rows.forEach((r, i) => {
    if (!r || typeof r !== 'object' || cols.some((c) => !(c in r))) {
      console.error(t + ': строка ' + i + ' отличается набором полей — файл повреждён');
      process.exit(2);
    }
  });
  if (wipe) parts.push('DELETE FROM ' + t + ';');
  let batch = [], size = 0;
  const flush = () => {
    if (!batch.length) return;
    parts.push('INSERT OR REPLACE INTO ' + t + ' (' + cols.join(', ') + ') VALUES\n' + batch.join(',\n') + ';');
    batch = []; size = 0;
  };
  for (const r of rows) {
    const vals = '(' + cols.map((c) => q(r[c])).join(', ') + ')';
    if (batch.length && (batch.length >= BATCH_ROWS || size + vals.length > BATCH_BYTES)) flush();
    batch.push(vals); size += vals.length;
  }
  flush();
  parts.push('');
  summary.push(t + ': ' + rows.length);
}

console.error('Таблицы — ' + summary.join(' · '));
process.stdout.write(parts.join('\n') + '\n');

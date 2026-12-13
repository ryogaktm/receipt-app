'use strict';
import * as R from './reader.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const yen = n => '¥' + Math.round(n || 0).toLocaleString('ja-JP');
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const kc = n => Math.round(n || 0).toLocaleString('ja-JP') + 'kcal';
const fmtQty = q => Number.isInteger(+q) ? String(+q) : (+q).toFixed(2).replace(/0+$/, '');
const DOW = ['日', '月', '火', '水', '木', '金', '土'];
const jpDate = s => { const d = new Date(s + 'T00:00'); return `${d.getMonth() + 1}月${d.getDate()}日（${DOW[d.getDay()]}）`; };

async function api(url, opt = {}) {
  let res;
  try {
    res = await fetch(url, {
    ...opt,
    headers: { 'Content-Type': 'application/json' },
    body: opt.body ? (typeof opt.body === 'string' ? opt.body : JSON.stringify(opt.body)) : undefined,
    credentials: 'same-origin',
    });
  } catch {
    throw new Error('通信できませんでした（ログインが切れた場合は、ページを再読み込みしてください）');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || data.error || `エラー (${res.status})`);
  return data;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2400);
}

const state = {
  meta: null,
  calY: new Date().getFullYear(),
  calM: new Date().getMonth() + 1,
  selectedDate: null,
  itemCat: '',
  view: 'calendar',
};

/* ================================================== tabs */
function showView(name) {
  state.view = name;
  $$('.tab').forEach(b => b.classList.toggle('is-active', b.dataset.view === name));
  $$('.view').forEach(v => v.classList.toggle('is-active', v.id === 'view-' + name));
  refreshView();
}
function refreshView() {
  ({ calendar: renderCalendar, list: renderList, items: renderItems, import: renderImport })[state.view]();
}
$$('.tab').forEach(b => b.addEventListener('click', () => showView(b.dataset.view)));

/* ================================================== receipt card (共通) */
const SOURCE_JP = { ocr: '画像から読み取り', word: 'Wordから取り込み（文字認識のまま）', unread: 'その他（読み取れなかった書類）', manual: '手動登録' };
const SOURCE_SHORT = { ocr: '画像', word: 'Word', unread: 'その他', manual: '手動' };
const isImageFile = f => /\.(jpe?g|png|webp|heic|heif)$/i.test(f || '');
const fileUrl = key => '/api/file/' + String(key).split('/').map(encodeURIComponent).join('/');

function receiptCard(r) {
  const rows = r.items.map(i => `
    <tr>
      <td>${esc(i.name)}<span class="cat">${esc(i.category)}</span></td>
      <td class="num">${+i.quantity !== 1 ? '×' + fmtQty(i.quantity) : ''}</td>
      <td class="num kc">${i.kcal_unit != null ? kc(i.kcal_unit * i.quantity) : ''}</td>
      <td class="num">${yen(i.amount)}</td>
    </tr>`).join('');
  return `
    <div class="rc" data-id="${r.id}">
      <div class="rc-head">
        <span class="rc-store">${esc(r.store || '店名なし')}</span>
        <span class="rc-total">${yen(r.total)}</span>
      </div>
      <div class="rc-meta">
        ${r.purchased_time ? `<span>${esc(r.purchased_time)}</span>` : ''}
        <span>${SOURCE_JP[r.source] || '手動登録'}</span>
        ${r.source === 'unread' ? '' : `<span>${r.items.length}品</span>`}
        ${r.needs_review ? '<span class="rc-badge">要確認</span>' : ''}
        ${r.kcal ? `<span>${kc(r.kcal)}</span>` : ''}
      </div>
      ${rows ? `<table class="rc-items">${rows}</table>` : ''}
      <div class="rc-actions">
        <button class="link" data-act="edit">${r.source === 'unread' ? '手入力で登録' : '編集'}</button>
        ${r.needs_review && r.source !== 'unread' ? '<button class="link" data-act="reviewed">確認済みにする</button>' : ''}
        ${r.file_name ? `<a class="link" href="${fileUrl(r.file_name)}" target="_blank">${isImageFile(r.file_name) ? '画像を見る' : 'ファイルを開く'}</a>` : ''}
        ${r.preview ? `<a class="link" href="${fileUrl(r.preview)}" target="_blank">中身を画像で見る</a>` : ''}
        <button class="link danger" data-act="delete">削除</button>
      </div>
    </div>`;
}

// 編集・削除ボタンはどの画面でも同じ動作
const receiptCache = new Map();
function rememberReceipts(list) { list.forEach(r => receiptCache.set(r.id, r)); }

document.addEventListener('click', async e => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const card = btn.closest('[data-id]');
  const r = receiptCache.get(+card.dataset.id);
  if (!r) return;
  if (btn.dataset.act === 'edit') openEditor(r);
  if (btn.dataset.act === 'reviewed') {
    await api(`/api/receipts/${r.id}/reviewed`, { method: 'POST' });
    toast('確認済みにしました');
    refreshView();
  }
  if (btn.dataset.act === 'delete') {
    const note = r.file_name ? '\n（保存してある画像・ファイルも一緒に削除されます）' : '';
    if (!confirm(`${r.purchased_on} ${r.store || ''} ${yen(r.total)} を削除しますか？${note}`)) return;
    await api(`/api/receipts/${r.id}?files=1`, { method: 'DELETE' });
    toast('削除しました');
    refreshView();
  }
});

/* ================================================== calendar */
async function renderCalendar() {
  const { calY: y, calM: m } = state;
  $('#cal-title').textContent = `${y}年${m}月`;
  const data = await api(`/api/calendar?month=${y}-${pad(m)}`);
  $('#cal-month-total').textContent = yen(data.month_total);
  $('#cal-month-kcal').textContent = data.month_kcal ? `食品 ${kc(data.month_kcal)}` : '';

  const max = Math.max(1, ...Object.values(data.days).map(d => d.total));
  const startDow = new Date(y, m - 1, 1).getDay();
  const days = new Date(y, m, 0).getDate();
  const today = ymd(new Date());

  let html = DOW.map((d, i) => `<div class="cal-dow ${i === 0 ? 'sun' : i === 6 ? 'sat' : ''}">${d}</div>`).join('');
  for (let i = 0; i < startDow; i++) html += '<div class="cal-cell is-out"></div>';
  for (let d = 1; d <= days; d++) {
    const date = `${y}-${pad(m)}-${pad(d)}`;
    const info = data.days[date];
    // 月内の最大額を基準に、使った日ほど濃く（少額の日もうっすら色が付く）
    const heat = info ? 0.1 + 0.9 * (info.total / max) : 0;
    const cls = ['cal-cell', heat > 0.5 && 'is-dark', date === today && 'is-today', date === state.selectedDate && 'is-selected']
      .filter(Boolean).join(' ');
    html += `
      <button class="${cls}" style="--heat:${heat.toFixed(3)}" data-date="${date}">
        <span class="d">${d}</span>
        <span>
          ${info ? `<span class="amt">${yen(info.total)}</span>` : ''}
          ${info && info.kcal ? `<span class="kc">${kc(info.kcal)}</span>` : ''}
        </span>
      </button>`;
  }
  const grid = $('#cal-grid');
  grid.innerHTML = html;
  $$('.cal-cell[data-date]', grid).forEach(c => c.addEventListener('click', () => selectDay(c.dataset.date)));
  if (state.selectedDate) loadDay(state.selectedDate);
}

function selectDay(date) {
  state.selectedDate = date;
  $$('.cal-cell').forEach(c => c.classList.toggle('is-selected', c.dataset.date === date));
  loadDay(date);
}

async function loadDay(date) {
  const data = await api(`/api/day?date=${date}`);
  rememberReceipts(data.receipts);
  const panel = $('#day-panel');
  panel.innerHTML = `
    <div class="day-head">
      <h3>${jpDate(date)}</h3>
      <span class="big">${yen(data.total)}${data.kcal ? `<span class="kc">食品 ${kc(data.kcal)}</span>` : ''}</span>
    </div>
    ${data.receipts.length ? data.receipts.map(receiptCard).join('') : '<p class="empty">この日の記録はありません。</p>'}
    <button class="btn btn-ghost" id="day-add" style="margin-top:.75rem">この日に手動で登録</button>`;
  $('#day-add').addEventListener('click', () => openEditor(null, date));
}

function moveMonth(diff) {
  const d = new Date(state.calY, state.calM - 1 + diff, 1);
  state.calY = d.getFullYear(); state.calM = d.getMonth() + 1;
  renderCalendar();
}
$('#cal-prev').addEventListener('click', () => moveMonth(-1));
$('#cal-next').addEventListener('click', () => moveMonth(1));
$('#cal-today').addEventListener('click', () => {
  const n = new Date(); state.calY = n.getFullYear(); state.calM = n.getMonth() + 1;
  selectDay(ymd(n)); renderCalendar();
});

/* ================================================== list */
async function renderList() {
  const p = new URLSearchParams({
    from: $('#list-from').value, to: $('#list-to').value,
    order: $('#list-order').value, q: $('#list-q').value, show: $('#list-show').value,
  });
  const data = await api('/api/receipts?' + p);
  rememberReceipts(data.receipts);
  $('#list-show').options[1].textContent = `要確認のみ（${data.review_count}）`;
  $('#list-show').options[2].textContent = `その他（読み取れなかった書類）のみ（${data.unread_count}）`;
  $('#list-summary').textContent = `${data.receipts.length}件　合計 ${yen(data.total)}`;
  if (!data.receipts.length) {
    $('#list-body').innerHTML = '<p class="empty">レシートがありません。「取り込み」か「手動で登録」から追加できます。</p>';
    return;
  }
  // 月ごとにまとめる
  const groups = new Map();
  data.receipts.forEach(r => {
    const k = r.purchased_on.slice(0, 7);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  });
  $('#list-body').innerHTML = [...groups].map(([k, rs]) => `
    <div class="month-group">
      <h3><span>${+k.slice(0, 4)}年${+k.slice(5)}月</span><span>${yen(rs.reduce((a, r) => a + r.total, 0))}</span></h3>
      ${rs.map(r => `
        <div class="lrow" data-row="${r.id}">
          <span>${jpDate(r.purchased_on)}</span>
          <span>${esc(r.store || '店名なし')}<span class="src">${SOURCE_SHORT[r.source] || '手動'}</span>${r.needs_review ? '<span class="rc-badge">要確認</span>' : ''}</span>
          <span class="num cnt">${r.source === 'unread' ? '' : r.items.length + '品'}</span>
          <span class="num"><strong>${yen(r.total)}</strong></span>
        </div>`).join('')}
    </div>`).join('');
}
$('#list-body').addEventListener('click', e => {
  const row = e.target.closest('.lrow');
  if (!row) return;
  const next = row.nextElementSibling;
  if (next && next.classList.contains('lrow-detail')) { next.remove(); return; }
  const r = receiptCache.get(+row.dataset.row);
  row.insertAdjacentHTML('afterend', `<div class="lrow-detail">${receiptCard(r)}</div>`);
});
['#list-from', '#list-to', '#list-order', '#list-show'].forEach(s => $(s).addEventListener('change', renderList));
$('#list-q').addEventListener('input', debounce(renderList, 300));

/* ================================================== items (よく買うもの) */
function setPreset(name) {
  const n = new Date();
  let from = '', to = '';
  if (name === 'month') { from = ymd(new Date(n.getFullYear(), n.getMonth(), 1)); to = ymd(n); }
  if (name === 'last') { from = ymd(new Date(n.getFullYear(), n.getMonth() - 1, 1)); to = ymd(new Date(n.getFullYear(), n.getMonth(), 0)); }
  if (name === '3m') { from = ymd(new Date(n.getFullYear(), n.getMonth() - 2, 1)); to = ymd(n); }
  if (name === 'year') { from = `${n.getFullYear()}-01-01`; to = ymd(n); }
  $('#item-from').value = from; $('#item-to').value = to;
  $$('#item-presets button').forEach(b => b.classList.toggle('is-active', b.dataset.preset === name));
  renderItems();
}
$$('#item-presets button').forEach(b => b.addEventListener('click', () => setPreset(b.dataset.preset)));
['#item-from', '#item-to'].forEach(s => $(s).addEventListener('change', () => {
  $$('#item-presets button').forEach(b => b.classList.remove('is-active'));
  renderItems();
}));
$('#item-q').addEventListener('input', debounce(renderItems, 300));

function renderCatChips() {
  const cats = ['', ...state.meta.categories];
  $('#item-cats').innerHTML = cats.map(c =>
    `<button class="chip ${c === state.itemCat ? 'is-active' : ''}" data-cat="${esc(c)}">${c || 'すべて'}</button>`).join('');
  $$('#item-cats .chip').forEach(b => b.addEventListener('click', () => {
    state.itemCat = b.dataset.cat; renderCatChips(); renderItems();
  }));
}

async function renderItems() {
  const p = new URLSearchParams({
    from: $('#item-from').value, to: $('#item-to').value,
    category: state.itemCat, q: $('#item-q').value,
  });
  const d = await api('/api/stats/items?' + p);
  $('#item-stats').innerHTML = `
    <div class="stat"><span class="v">${fmtQty(d.total_qty)}<small>点</small></span><span class="k">買ったものの合計数</span></div>
    <div class="stat"><span class="v">${d.items.length}</span><span class="k">品目の種類</span></div>
    <div class="stat"><span class="v">${Math.round(d.total_kcal).toLocaleString('ja-JP')}<small>kcal</small></span><span class="k">食品のカロリー合計</span></div>
    <div class="stat"><span class="v">${yen(d.total_amount)}</span><span class="k">品目の金額合計</span></div>
    <div class="stat"><span class="v">${d.receipt_count}<small>枚</small></span><span class="k">期間内のレシート（${yen(d.receipt_total)}）</span></div>`;

  if (!d.items.length) { $('#item-body').innerHTML = '<p class="empty">この条件で買ったものはありません。期間やカテゴリを変えてみてください。</p>'; return; }

  const order = state.meta.categories.filter(c => d.by_category[c]);
  const maxTimes = Math.max(...d.items.map(i => i.times));
  $('#item-body').innerHTML = order.map(cat => {
    const list = d.items.filter(i => i.category === cat);
    const c = d.by_category[cat];
    return `
      <section class="cat-group">
        <h3>${esc(cat)} <small>${fmtQty(c.qty)}点　${yen(c.amount)}${c.kcal ? '　' + kc(c.kcal) : ''}</small></h3>
        <table class="itable">
          <thead><tr><th>品名</th><th>買った回数</th><th>個数</th><th>金額合計</th><th class="hide-s">カロリー</th><th class="hide-s">最後に買った日</th></tr></thead>
          <tbody>${list.map(i => `
            <tr>
              <td>${esc(i.item)}${i.names.length ? `<span class="alias">${esc(i.names.slice(0, 4).join('、'))}${i.names.length > 4 ? ' ほか' : ''}</span>` : ''}</td>
              <td><span class="bar" style="width:${Math.round(i.times / maxTimes * 60)}px"></span>${i.times}回</td>
              <td>${fmtQty(i.qty)}</td>
              <td>${yen(i.amount)}</td>
              <td class="hide-s">${i.kcal ? kc(i.kcal) : '—'}</td>
              <td class="hide-s">${i.last_date}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </section>`;
  }).join('');
}

/* ================================================== import（Cloudflare 版） */
let pending = [];
let stopFlag = false;
let busy = false;

const isDoc = f => /\.docx$/i.test(f.name || f.key || f);
const OK_EXT = /\.(jpe?g|png|webp|heic|heif|docx)$/i;

function renderImport() {
  $('#imp-key').hidden = state.meta.api_key_set;
  const per = state.meta.receipts_per_image;
  $('#mode-batch-help').textContent = `Batch API で送ります${per > 1 ? `。短いレシートは最大${per}枚を1枚の画像にまとめて、さらに安くします（合計が合わなかったものは自動で1枚ずつ読み直します）` : ''}。結果は数分〜数時間後に届くので、「結果を確認」で取り込みます。`;
  loadUsage();
  loadEnrichMissing();
  renderBatches();
  if (state.meta.api_key_set) checkBatches(true);
  runCleanup();
  if (!busy) scanInbox(true);
}
async function runCleanup() {
  try {
    const d = await api('/api/cleanup', { method: 'POST', body: {} });
    $('#imp-keep').textContent = d.keep_days
      ? `読み取り済みの画像は ${d.keep_days} 日後に自動で削除されます（データは残ります）。いま画像付きのレシートは ${d.kept} 件${d.deleted ? `、今回 ${d.deleted} 件分を削除しました` : ''}。`
      : '読み取り済みの画像は自動削除しません（設定の IMAGE_KEEP_DAYS で日数を決められます）。';
  } catch { /* 表示だけなので無視 */ }
}
async function loadUsage() {
  const u = await api('/api/usage');
  const parts = [];
  if (u.count) parts.push(`画像 ${u.count}枚`);
  if (u.word_count) parts.push(`Word ${u.word_count}件`);
  $('#imp-usage').textContent = parts.length
    ? `これまでに読み取った ${parts.join('、')}　API利用料の目安 約${u.jpy.toLocaleString()}円（$${u.usd}、品目の整理分を含む）`
    : '';
}

/* --- 1. アップロード */
const drop = $('#drop'), fileInput = $('#file-input');
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('is-over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, () => drop.classList.remove('is-over')));
drop.addEventListener('drop', e => { e.preventDefault(); uploadFiles([...e.dataTransfer.files]); });
document.addEventListener('dragover', e => e.preventDefault());  // 枠の外に落としてもブラウザでファイルが開かないように
document.addEventListener('drop', e => e.preventDefault());
drop.addEventListener('click', e => { if (!e.target.closest('label, input')) fileInput.click(); });
drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', () => { uploadFiles([...fileInput.files]); fileInput.value = ''; });

async function uploadFiles(files) {
  const ok = files.filter(f => OK_EXT.test(f.name));
  const skipped = files.length - ok.length;
  if (!ok.length) { $('#upload-status').textContent = '取り込めるファイルがありません（JPEG・PNG・WebP・Word に対応）。'; return; }
  let done = 0, failed = 0;
  for (const f of ok) {
    $('#upload-status').textContent = `アップロード中 ${done + failed + 1} / ${ok.length}　${f.name}`;
    try {
      await uploadBlob(f, f.name);
      done++;
    } catch (err) { failed++; logLine(`${f.name}：アップロードできませんでした（${err.message}）`, 'ng'); }
  }
  $('#upload-status').textContent = `${done}件をアップロードしました${failed ? `（失敗 ${failed}件）` : ''}${skipped ? `。対応していない ${skipped}件は入れませんでした` : ''}。`;
  await scanInbox();
}
async function uploadBlob(blob, name) {
  const res = await fetch('/api/upload?name=' + encodeURIComponent(name), {
    method: 'PUT', body: blob, headers: { 'Content-Type': blob.type || 'application/octet-stream' }, credentials: 'same-origin' });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || `エラー (${res.status})`);
  return d;
}

/* --- 2. 取り込み待ちの確認 → 読み取り */
async function scanInbox(quiet = false) {
  if (!quiet) $('#imp-status').textContent = '確認しています…';
  let d;
  try {
    d = await api('/api/inbox');
    pending = d.pending;
  } catch (err) { $('#imp-status').textContent = '確認できませんでした：' + err.message; return; }
  const nDoc = pending.filter(isDoc).length;
  const notes = [];
  if (d.reading) notes.push(`まとめて読み取りの結果待ちが ${d.reading} 件あります`);
  if (d.duplicates_removed) notes.push(`取り込み済みとまったく同じファイル ${d.duplicates_removed} 件は、重複なので片付けました`);
  $('#imp-status').textContent = (pending.length
    ? `読み取り待ちが ${pending.length} 件あります（画像 ${pending.length - nDoc}、Word ${nDoc}）。`
    : (quiet && !notes.length ? '' : '読み取り待ちのファイルはありません。')) + notes.map(n => n + '。').join('');
  $('#imp-run').disabled = !pending.length || !state.meta.api_key_set || busy;
}
$('#imp-scan').addEventListener('click', () => { $('#imp-log').innerHTML = ''; scanInbox(); });
$('#imp-run').addEventListener('click', async () => {
  const mode = document.querySelector('input[name="imp-mode"]:checked').value;
  busy = true;
  $('#imp-run').disabled = true; $('#imp-scan').disabled = true;
  try { await (mode === 'batch' ? runBatch : runNow)(); }
  finally {
    busy = false; $('#imp-scan').disabled = false; $('#imp-stop').hidden = true;
    await scanInbox(true);
  }
});
$('#imp-stop').addEventListener('click', () => { stopFlag = true; });

function logLine(text, cls) {
  const li = document.createElement('li');
  li.textContent = text; if (cls) li.className = cls;
  $('#imp-log').prepend(li);
  return li;
}
const describe = r => `${r.purchased_on} ${r.store || '店名不明'} ${yen(r.total)}（${r.items.length}品）`;
const claude = params => api('/api/claude/messages', { method: 'POST', body: params });
const save = body => api('/api/import/save', { method: 'POST', body });
async function fetchImage(key) {
  const res = await fetch(fileUrl(key), { credentials: 'same-origin' });
  if (!res.ok) throw new Error('ファイルを取得できませんでした');
  return await R.loadImage(await res.blob());
}
const lineFor = (name, d) => {
  if (d.status === 'unread') return [`${name} → 読み取れませんでした。「その他（読み取れなかった書類）」に残しました`, 'un'];
  const rs = d.receipts || [d.receipt];
  const notes = (d.notes || []).flat();
  if (d.date_guessed) notes.push('日付が読めず、ファイル名（なければ取り込んだ日）を仮に入れました');
  if (d.receipt?.needs_review && !notes.length) notes.push('合計と品目の合計が合いません');
  return [`${name} → ${rs.map(describe).join(' ／ ')}` + (notes.length ? `　※要確認：${notes.join('、')}` : ''), 'ok'];
};

// 1件その場で読み取る（画像・Word 共通）。戻り値 'ok' | 'unread' | 'ng'
async function readOne(f) {
  const li = logLine(f.name + ' …');
  try {
    const d = isDoc(f) ? await readDocx(f) : await readImageNow(f);
    const [text, cls] = lineFor(f.name, d);
    li.textContent = text; li.className = cls;
    return d.status === 'unread' ? 'unread' : 'ok';
  } catch (err) {
    li.className = 'ng'; li.textContent = `${f.name}：読み取れませんでした（${err.message}）`;
    return 'ng';
  }
}
async function readImageNow(f) {
  let img;
  try { img = await fetchImage(f.key); }
  catch { return await save({ key: f.key, hash: f.hash, source: 'unread' }); }  // 画像として開けない → その他に残す
  const msg = await claude(R.readParams(state.meta.model, R.singleJpeg(img, state.meta.image_max_side)));
  const usage = R.usageOf(msg);
  let data;
  try { data = R.parseRead(R.textOf(msg)); }
  catch { return await save({ key: f.key, hash: f.hash, source: 'unread', usage }); }
  return await save({ key: f.key, hash: f.hash, source: 'ocr', data, usage, review: R.totalMismatch(data) ? 1 : 0 });
}
async function readDocx(f) {
  const res = await fetch(fileUrl(f.key), { credentials: 'same-origin' });
  if (!res.ok) throw new Error('ファイルを取得できませんでした');
  let text = '';
  try { text = await R.docxText(await res.blob()); } catch { /* Word として開けない */ }
  if (!text.trim()) return await save({ key: f.key, hash: f.hash, source: 'unread' });
  const msg = await claude(R.docxParams(state.meta.model, text));
  const usage = R.usageOf(msg);
  let found = [];
  try { found = R.parseMulti(R.textOf(msg)); } catch { /* 解釈できない → その他へ */ }
  if (found.length) {
    try { return await save({ key: f.key, hash: f.hash, source: 'word', receipts: found, usage }); }
    catch (err) { if (!/見つかりません/.test(err.message)) throw err; }
  }
  // レシートではなかった → 中身を画像にして、元の Word と一緒に「その他」へ
  let preview_key = null;
  try { preview_key = (await uploadBlob(await R.textToPng(text), '.' + f.name.split('/').pop() + '.png')).key; } catch { /* 画像はなくてもよい */ }
  return await save({ key: f.key, hash: f.hash, source: 'unread', usage, preview_key });
}
const tally = () => ({ ok: 0, unread: 0, ng: 0 });
const summary = r => `読み取り ${r.ok}件${r.unread ? `、その他に保管 ${r.unread}件` : ''}${r.ng ? `、失敗 ${r.ng}件` : ''}`;

async function readList(list) {
  const r = tally();
  stopFlag = false; $('#imp-stop').hidden = false;
  for (let i = 0; i < list.length && !stopFlag; i++) {
    $('#imp-status').textContent = `読み取り中 ${i + 1} / ${list.length}`;
    r[await readOne(list[i])]++;
  }
  $('#imp-stop').hidden = true;
  return r;
}

async function runNow() {
  const r = await readList(pending);
  $('#imp-status').textContent = `${stopFlag ? '途中で止めました。' : '完了しました。'}${summary(r)}`;
  await runEnrich(true); loadUsage(); loadNames();
}

// 画像を下ごしらえして Batch API に送る。files: [{key, hash, name}]、group=false なら1枚ずつ
async function sendBatch(files, group = true) {
  const status = t => { if (group) $('#imp-status').textContent = t; };  // 読み直し（group=false）のときは表示を変えない
  const per = group ? state.meta.receipts_per_image : 1;
  const loaded = [];
  for (let i = 0; i < files.length; i++) {
    status(`画像を準備しています ${i + 1} / ${files.length}`);
    try { loaded.push({ f: files[i], img: await fetchImage(files[i].key) }); }
    catch {
      try { await save({ key: files[i].key, hash: files[i].hash, source: 'unread' }); logLine(`${files[i].name} → 画像として開けないため「その他」に残しました`, 'un'); }
      catch (err) { logLine(`${files[i].name}：${err.message}`, 'ng'); }
    }
  }
  if (!loaded.length) return { count: 0, images: 0 };
  const cells = per > 1 ? loaded.map(x => R.makeCell(x.img, state.meta.group_cell_width)) : null;
  const groups = R.planGroups(loaded.map((_, i) => cells ? [cells[i].width, cells[i].height] : [1, 1]), per);

  // 大きくなりすぎないよう、何回かに分けて送る
  let reqs = [], meta = [], size = 0, sent = 0;
  const flush = async () => {
    if (!reqs.length) return;
    status(`送信しています…（${sent + meta.length} / ${loaded.length}枚）`);
    const b = await api('/api/claude/batches', { method: 'POST', body: JSON.stringify({ requests: reqs }) });
    if (!b.id) throw new Error('Batch API から ID が返りませんでした');
    await api('/api/batches', { method: 'POST', body: { id: b.id, files: meta } });
    sent += meta.length; reqs = []; meta = []; size = 0;
  };
  for (let k = 0; k < groups.length; k++) {
    const g = groups[k], cid = `g${k}`;
    const params = g.length === 1
      ? R.readParams(state.meta.model, R.singleJpeg(loaded[g[0]].img, state.meta.image_max_side))
      : R.groupParams(state.meta.model, R.groupJpeg(g.map(i => cells[i])), g.length);
    reqs.push({ custom_id: cid, params });
    g.forEach((i, slot) => meta.push({ custom_id: cid, key: loaded[i].f.key, hash: loaded[i].f.hash, slot: g.length > 1 ? slot : null }));
    size += params.messages[0].content[0].source.data.length;
    if (size > 15e6 || reqs.length >= 60) await flush();
  }
  await flush();
  return { count: loaded.length, images: groups.length };
}

async function runBatch() {
  const docs = pending.filter(isDoc);          // Word は文字だけで安いので、その場で読み取る
  const imgs = pending.filter(f => !isDoc(f)); // 画像は Batch API（半額）へ
  const msgs = [];
  if (imgs.length) {
    try {
      const d = await sendBatch(imgs);
      if (d.count) msgs.push(`レシート ${d.count}枚を送りました${d.images < d.count ? `（${d.images}枚の画像にまとめて送信）` : ''}。結果が届いたら「結果を確認」で取り込めます（この画面を開いたときにも自動で確認します）`);
    } catch (err) { msgs.push('画像を送れませんでした：' + err.message); }
  }
  if (docs.length) {
    const r = await readList(docs);
    msgs.push(`Word ${docs.length}件はその場で読み取りました（${summary(r)}）`);
    await runEnrich(true); loadUsage(); loadNames();
  }
  $('#imp-status').textContent = msgs.join('。　');
  renderBatches();
}

/* --- まとめて読み取りの状況 */
const STATUS_JP = { in_progress: '読み取り中', done: '取り込み済み' };
async function renderBatches() {
  const d = await api('/api/batches');
  $('#batch-box').hidden = !d.batches.length;
  $('#batch-list').innerHTML = d.batches.map(b => `
    <div class="brow">
      <span class="st ${b.status === 'done' ? 'done' : ''}">${STATUS_JP[b.status] || b.status}</span>
      <span>${esc(b.created_at.slice(0, 16))} 送信</span>
      <span>${b.n}枚${b.status === 'done' ? `（取り込み ${b.done}枚${b.retried ? `、読み直し ${b.retried}枚` : ''}${b.errors ? `、失敗 ${b.errors}枚` : ''}）` : ''}</span>
    </div>`).join('');
  $('#batch-check').disabled = !d.batches.some(b => b.status === 'in_progress') || !state.meta.api_key_set;
  return d;
}

let checking = false;
async function checkBatches(silent = false) {
  if (checking) return;
  checking = true;
  $('#batch-check').disabled = true;
  let imported = 0, waiting = 0, retried = 0;
  try {
    const d = await api('/api/batches');
    for (const b of d.batches.filter(x => x.status === 'in_progress')) {
      const st = await api(`/api/claude/batches/${b.id}`);
      if (st.processing_status !== 'ended') { waiting++; continue; }
      const r = await processBatch(b.id, d.pending_files.filter(f => f.batch_id === b.id));
      imported += r.imported; retried += r.retried;
    }
    if (retried) logLine(`${retried}枚は合計が合わなかったなどのため、1枚ずつ読み直しています。あとでもう一度「結果を確認」を押してください`, 'un');
    if (imported) {
      toast(`${imported}枚を取り込みました`);
      await runEnrich(true); loadUsage(); loadNames();
    } else if (!silent) {
      toast(retried ? '一部を読み直しています。あとでもう一度確認してください' : waiting ? 'まだ処理中です。しばらくしてから確認してください' : '確認する読み取りはありません');
    }
  } catch (err) { if (!silent) toast('確認できませんでした：' + err.message); }
  checking = false;
  renderBatches();
}
$('#batch-check').addEventListener('click', () => checkBatches(false));

// 終わったバッチの結果を取り込む。まとめた画像で読めなかった・合計が合わなかったものは1枚ずつ読み直しに回す
async function processBatch(id, files) {
  const res = await fetch(`/api/claude/batches/${id}/results`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error('結果を取得できませんでした');
  const lines = (await res.text()).split('\n').filter(Boolean).map(l => JSON.parse(l));
  const byCid = new Map();
  files.forEach(f => { if (!byCid.has(f.custom_id)) byCid.set(f.custom_id, []); byCid.get(f.custom_id).push(f); });
  const nameOf = f => f.file_name.replace(/^inbox\//, '');
  let imported = 0;
  const retry = [], lost = [0, 0];

  const store = async (f, body) => {
    try {
      const d = await save({ key: f.file_name, hash: f.file_hash, batch: 1, batch_file_id: f.id, ...body });
      const [text, cls] = lineFor(nameOf(f), d);
      logLine(text, cls);
      if (d.status !== 'unread') imported++;
    } catch (err) {
      logLine(`${nameOf(f)}：取り込めませんでした（${err.message}）`, 'ng');
      await api(`/api/batch_files/${f.id}`, { method: 'POST', body: { status: 'error', message: err.message } }).catch(() => {});
    }
  };

  for (const line of lines) {
    const fs = byCid.get(line.custom_id);
    if (!fs) continue;
    const ok = line.result?.type === 'succeeded';
    const msg = ok ? line.result.message : null;
    const text = ok ? R.textOf(msg) : '', usage = ok ? R.usageOf(msg) : [0, 0];
    if (fs[0].slot !== null && fs[0].slot !== undefined) {  // 何枚かをまとめた画像
      const share = usage.map(n => Math.floor(n / fs.length));
      let data = null;
      try { if (ok) data = R.parseGroup(text, fs.length); } catch { /* 全部読み直し */ }
      for (const f of fs) {
        const dd = data ? data[f.slot] : null;
        if (!dd || R.totalMismatch(dd)) { retry.push(f); lost[0] += share[0]; lost[1] += share[1]; continue; }
        await store(f, { source: 'ocr', data: dd, usage: share, review: 0 });
      }
    } else {
      const f = fs[0];
      if (!ok) {
        const m = `読み取りに失敗しました（${line.result?.type || '不明'}）`;
        logLine(`${nameOf(f)}：${m}`, 'ng');
        await api(`/api/batch_files/${f.id}`, { method: 'POST', body: { status: 'error', message: m } });
        continue;
      }
      let data;
      try { data = R.parseRead(text); }
      catch { await store(f, { source: 'unread', usage }); continue; }
      await store(f, { source: 'ocr', data, usage, review: R.totalMismatch(data) ? 1 : 0 });
    }
  }

  if (lost[0] || lost[1]) await api('/api/usage', { method: 'POST', body: { kind: 'batch_group', input: lost[0], output: lost[1], batch: 1 } });
  let retried = 0;
  if (retry.length) {
    try {
      const r = await sendBatch(retry.map(f => ({ key: f.file_name, hash: f.file_hash, name: nameOf(f) })), false);
      retried = r.count;
      for (const f of retry) await api(`/api/batch_files/${f.id}`, { method: 'POST', body: { status: 'retry', message: '1枚で読み直し中' } });
    } catch (err) {
      for (const f of retry) await api(`/api/batch_files/${f.id}`, { method: 'POST', body: { status: 'error', message: '読み直しを送れませんでした: ' + err.message } });
      logLine(`読み直しを送れませんでした（${err.message}）。取り込み待ちに残っているので、もう一度読み取れます`, 'ng');
    }
  }
  await api(`/api/batches/${id}/done`, { method: 'POST', body: {} });
  return { imported, retried };
}

/* --- 品目の整理 */
async function loadEnrichMissing() {
  const d = await api('/api/items/enrich/missing');
  $('#kcal-status').textContent = d.count ? `未整理の品名が ${d.count} 種類あります。` : '未整理の品目はありません。';
  $('#kcal-run').disabled = !d.count || !state.meta.api_key_set;
}
async function runEnrich(auto = false) {
  const btn = $('#kcal-run');
  btn.disabled = true;
  let total = 0;
  try {
    for (let guard = 0; guard < 40; guard++) {       // 50品ずつ、未整理がなくなるまで
      $('#kcal-status').textContent = `整理しています…（${total}件 済み）`;
      const d = await api('/api/items/enrich', { method: 'POST', body: {} });
      total += d.updated;
      if (!d.remaining || !d.updated) break;
    }
    if (total || !auto) toast(`${total}件の品目を整理しました`);
  } catch (err) {
    toast('整理できませんでした：' + err.message);
  }
  loadEnrichMissing();
}
$('#kcal-run').addEventListener('click', () => runEnrich(false).then(() => { loadUsage(); loadNames(); }));

/* ================================================== editor */
const editor = $('#editor');
let editingId = null;
let nameInfo = new Map();

async function loadNames() {
  const list = await api('/api/items/names');
  nameInfo = new Map(list.map(n => [n.name, n]));
  $('#name-list').innerHTML = list.map(n => `<option value="${esc(n.name)}">`).join('');
}

function itemRow(it = {}) {
  const cats = state.meta.categories.map(c =>
    `<option ${c === (it.category || 'その他') ? 'selected' : ''}>${esc(c)}</option>`).join('');
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><input class="f-name" list="name-list" value="${esc(it.name || '')}" placeholder="例: 牛乳"></td>
    <td><select class="f-cat">${cats}</select></td>
    <td><input class="f-qty w-qty" type="number" step="any" min="0" value="${it.quantity ?? 1}"></td>
    <td><input class="f-unit w-num" type="number" value="${it.unit_price ?? ''}"></td>
    <td><input class="f-amt w-num" type="number" value="${it.amount ?? ''}"></td>
    <td><input class="f-kcal w-kcal" type="number" step="any" min="0" value="${it.kcal_unit != null ? Math.round(it.kcal_unit) : ''}"></td>
    <td><button type="button" class="rm" aria-label="この行を削除">×</button></td>`;
  tr.dataset.norm = it.normalized_name || '';
  const recalc = () => {
    const q = +$('.f-qty', tr).value || 0, u = $('.f-unit', tr).value;
    if (u !== '') $('.f-amt', tr).value = Math.round(q * +u);
    updateEditorKcal();
  };
  $('.f-kcal', tr).addEventListener('input', updateEditorKcal);
  $('.f-qty', tr).addEventListener('input', recalc);
  $('.f-unit', tr).addEventListener('input', recalc);
  // 過去に買った品名を選ぶと、カテゴリと単価を自動で入れる
  $('.f-name', tr).addEventListener('change', e => {
    const info = nameInfo.get(e.target.value);
    tr.dataset.norm = info?.normalized_name || '';
    if (!info) return;
    $('.f-cat', tr).value = info.category;
    if (info.kcal_unit != null && $('.f-kcal', tr).value === '') $('.f-kcal', tr).value = Math.round(info.kcal_unit);
    if (info.unit_price && $('.f-unit', tr).value === '') $('.f-unit', tr).value = info.unit_price;
    recalc();
  });
  $('.rm', tr).addEventListener('click', () => { tr.remove(); updateEditorKcal(); });
  return tr;
}

function openEditor(r = null, date = null) {
  editingId = r?.id ?? null;
  $('#ed-title').textContent = r ? 'レシートを編集' : '手動で登録';
  $('#ed-date').value = r?.purchased_on || date || ymd(new Date());
  $('#ed-time').value = r?.purchased_time || '';
  $('#ed-store').value = r?.store || '';
  $('#ed-total').value = r?.total ?? '';
  $('#ed-error').hidden = true;
  const tbody = $('#ed-items');
  tbody.innerHTML = '';
  (r?.items?.length ? r.items : [{}]).forEach(it => tbody.append(itemRow(it)));
  updateEditorKcal();
  const img = $('#ed-image');
  if (r?.file_name) {
    const shown = isImageFile(r.file_name) ? r.file_name : r.preview;
    img.innerHTML = shown ? `<img src="${fileUrl(shown)}" alt="レシート画像">`
      : `<a class="link" href="${fileUrl(r.file_name)}" target="_blank">ファイルを開く</a>`;
    img.hidden = false;
  } else img.hidden = true;
  editor.showModal();
}

function updateEditorKcal() {
  const sum = $$('#ed-items tr').reduce((a, tr) => a + (+$('.f-kcal', tr).value || 0) * (+$('.f-qty', tr).value || 0), 0);
  $('#ed-kcal').textContent = sum ? `カロリー合計 ${kc(sum)}` : '';
}

function collectEditor() {
  const items = $$('#ed-items tr').map(tr => ({
    name: $('.f-name', tr).value.trim(),
    // 品名を書き換えた場合は集計名もそれに合わせる
    normalized_name: nameInfo.get($('.f-name', tr).value.trim())?.normalized_name || tr.dataset.norm || '',
    category: $('.f-cat', tr).value,
    quantity: $('.f-qty', tr).value,
    unit_price: $('.f-unit', tr).value,
    amount: $('.f-amt', tr).value,
    kcal_unit: $('.f-kcal', tr).value,
  })).filter(i => i.name);
  return {
    date: $('#ed-date').value, time: $('#ed-time').value,
    store: $('#ed-store').value, total: $('#ed-total').value, items,
  };
}

$('#ed-add-row').addEventListener('click', () => {
  const tr = itemRow(); $('#ed-items').append(tr); $('.f-name', tr).focus();
});
$('#ed-sum').addEventListener('click', () => {
  $('#ed-total').value = $$('#ed-items .f-amt').reduce((a, i) => a + (+i.value || 0), 0);
});
$('#ed-cancel').addEventListener('click', () => editor.close());
$('#ed-save').addEventListener('click', async () => {
  try {
    const body = collectEditor();
    if (editingId) await api(`/api/receipts/${editingId}`, { method: 'PUT', body });
    else await api('/api/receipts', { method: 'POST', body });
    editor.close();
    toast(editingId ? '保存しました' : '登録しました');
    loadNames();
    if (state.view === 'calendar') {
      const [y, m] = body.date.split('-').map(Number);
      state.calY = y; state.calM = m; state.selectedDate = body.date;
    }
    refreshView();
  } catch (err) {
    $('#ed-error').textContent = err.message; $('#ed-error').hidden = false;
  }
});
$('#btn-add').addEventListener('click', () => openEditor(null, state.view === 'calendar' ? state.selectedDate : null));

/* ================================================== util / init */
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

(async function init() {
  try {
    state.meta = await api('/api/meta');
  } catch (err) {  // ログイン（Access）の設定がまだ、など
    $('main').innerHTML = `<div class="login-note"><h2>開けませんでした</h2><p>${esc(err.message)}</p></div>`;
    return;
  }
  renderCatChips();
  loadNames();
  state.selectedDate = ymd(new Date());
  renderCalendar();
})();

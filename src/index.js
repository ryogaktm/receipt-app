// レシート帳（Cloudflare 版）— Worker
// 役割: データの保存（D1）、ファイルの保存（R2）、Claude API への中継、ログインの確認、古い画像の自動削除
// 画像の縮小・まとめ・Word の文字の取り出しはブラウザ側（public/）で行う

const CATEGORIES = ["食品", "飲料", "酒類", "お菓子", "外食", "日用品",
  "医薬品・衛生", "衣類", "趣味・娯楽", "交通", "その他"];
const FOOD = ["食品", "飲料", "酒類", "お菓子", "外食"];
const IMPORT_EXT = [".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".docx"];
const INBOX = "inbox/";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT, purchased_on TEXT NOT NULL, purchased_time TEXT,
    total INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'manual', file_name TEXT, preview TEXT,
    file_hash TEXT UNIQUE, raw_json TEXT, api_in INTEGER DEFAULT 0, api_out INTEGER DEFAULT 0,
    api_batch INTEGER DEFAULT 0, needs_review INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','+9 hours')))`,
  `CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
    name TEXT NOT NULL, normalized_name TEXT, category TEXT NOT NULL DEFAULT 'その他',
    quantity REAL NOT NULL DEFAULT 1, unit_price INTEGER, amount INTEGER NOT NULL DEFAULT 0,
    kcal_unit REAL, needs_enrich INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS imported_files (file_hash TEXT PRIMARY KEY, file_name TEXT, receipts INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','+9 hours')))`,
  `CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, status TEXT DEFAULT 'in_progress',
    created_at TEXT DEFAULT (datetime('now','+9 hours')), done_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS batch_files (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL,
    custom_id TEXT NOT NULL, file_name TEXT NOT NULL, file_hash TEXT NOT NULL, slot INTEGER,
    status TEXT DEFAULT 'pending', message TEXT, receipt_id INTEGER)`,
  `CREATE TABLE IF NOT EXISTS api_log (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT,
    api_in INTEGER DEFAULT 0, api_out INTEGER DEFAULT 0, batch INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','+9 hours')))`,
  `CREATE INDEX IF NOT EXISTS idx_receipts_date ON receipts(purchased_on)`,
  `CREATE INDEX IF NOT EXISTS idx_items_receipt ON items(receipt_id)`,
  `CREATE INDEX IF NOT EXISTS idx_items_name ON items(name)`,
  `CREATE INDEX IF NOT EXISTS idx_bf_batch ON batch_files(batch_id)`,
];

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  schemaReady = true;
}

// ------------------------------------------------------------------ helpers
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const cfg = env => ({
  model: env.CLAUDE_MODEL || "claude-haiku-4-5-20251001",
  keepDays: num(env.IMAGE_KEEP_DAYS, 90),
  maxSide: num(env.IMAGE_MAX_SIDE, 1200),
  perImage: Math.max(1, Math.min(6, num(env.RECEIPTS_PER_IMAGE, 4))),
  cellWidth: num(env.GROUP_CELL_WIDTH, 380),
  priceIn: num(env.PRICE_IN_PER_MTOK, 1), priceOut: num(env.PRICE_OUT_PER_MTOK, 5), usdJpy: num(env.USD_JPY, 150),
});

function toInt(v, d = 0) {
  if (v === null || v === undefined || v === "") return d;
  const n = Number(String(v).replace(/[,¥円\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n) : d;
}
function toFloat(v, d = 1) {
  if (v === null || v === undefined || v === "") return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function validDate(s) {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return null;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === s ? s : null;
}
const todayJst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

function cleanPayload(data, fromOcr = false) {
  const items = [];
  for (const it of data.items || []) {
    const name = String(it.name ?? "").trim();
    if (!name) continue;
    const qty = toFloat(it.quantity, 1) || 1;
    const unit = toInt(it.unit_price, null);
    let amount = toInt(it.amount, null);
    if (amount === null) amount = Math.round((unit || 0) * qty);
    const cat = CATEGORIES.includes(it.category) ? it.category : "その他";
    const norm = String(it.normalized_name ?? "").trim() || name;
    const k = it.kcal_unit ?? it.kcal;
    const kcal = k === null || k === undefined || k === "" ? null : toFloat(k, null);
    items.push({ name, normalized_name: norm, category: cat, quantity: qty, unit_price: unit, amount, kcal_unit: kcal,
      needs_enrich: it.needs_enrich || (fromOcr && !("category" in it)) ? 1 : 0 });
  }
  let total = toInt(data.total, null);
  if (total === null || (total === 0 && items.length)) total = items.reduce((a, i) => a + i.amount, 0);
  const t = String(data.time ?? "").trim();
  return {
    store: String(data.store ?? "").trim() || null,
    purchased_on: validDate(data.date),
    purchased_time: /^\d{1,2}:\d{2}$/.test(t) ? t : null,
    total, items,
  };
}

async function saveReceipt(env, d, opt = {}) {
  const { source = "manual", rid = null, file_name = null, preview = null, file_hash = null, raw = null,
    usage = [0, 0], batch = 0, review = 0 } = opt;
  const DB = env.DB;
  let id = rid;
  if (rid) {
    // 編集して保存した = 確認済み。読み取れなかった書類も、金額や品目を入れたら通常のレシートになる
    const st = [DB.prepare("UPDATE receipts SET store=?, purchased_on=?, purchased_time=?, total=?, needs_review=0 WHERE id=?")
      .bind(d.store, d.purchased_on, d.purchased_time, d.total, rid)];
    if (d.total || d.items.length) st.push(DB.prepare("UPDATE receipts SET source='manual' WHERE id=? AND source='unread'").bind(rid));
    st.push(DB.prepare("DELETE FROM items WHERE receipt_id=?").bind(rid));
    await DB.batch(st);
  } else {
    const r = await DB.prepare(`INSERT INTO receipts (store, purchased_on, purchased_time, total, source, file_name, preview,
        file_hash, raw_json, api_in, api_out, api_batch, needs_review) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(d.store, d.purchased_on, d.purchased_time, d.total, source, file_name, preview, file_hash, raw,
        usage[0] || 0, usage[1] || 0, batch ? 1 : 0, review ? 1 : 0).run();
    id = r.meta.last_row_id;
  }
  if (d.items.length) {
    await DB.batch(d.items.map(i => DB.prepare(`INSERT INTO items (receipt_id, name, normalized_name, category, quantity,
        unit_price, amount, kcal_unit, needs_enrich) VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(id, i.name, i.normalized_name, i.category, i.quantity, i.unit_price, i.amount, i.kcal_unit, i.needs_enrich || 0)));
  }
  await reuseKnown(env, id);
  return id;
}

// 過去に整理済みの同じ品名があれば、AIに聞かずに一般名・カテゴリ・カロリーを流用
async function reuseKnown(env, rid = null) {
  const scope = rid ? "AND receipt_id=?" : "";
  const p = rid ? [rid] : [];
  const marks = FOOD.map(() => "?").join(",");
  await env.DB.batch([
    env.DB.prepare(`UPDATE items SET
        normalized_name = (SELECT k.normalized_name FROM items k WHERE k.name=items.name AND k.needs_enrich=0 ORDER BY k.id DESC LIMIT 1),
        category        = (SELECT k.category        FROM items k WHERE k.name=items.name AND k.needs_enrich=0 ORDER BY k.id DESC LIMIT 1),
        kcal_unit       = (SELECT k.kcal_unit       FROM items k WHERE k.name=items.name AND k.needs_enrich=0 ORDER BY k.id DESC LIMIT 1),
        needs_enrich = 0
      WHERE needs_enrich=1 ${scope} AND EXISTS (SELECT 1 FROM items k WHERE k.name=items.name AND k.needs_enrich=0)`).bind(...p),
    env.DB.prepare(`UPDATE items SET kcal_unit = (
        SELECT k.kcal_unit FROM items k WHERE k.name=items.name AND k.kcal_unit IS NOT NULL ORDER BY k.id DESC LIMIT 1)
      WHERE kcal_unit IS NULL AND needs_enrich=0 AND category IN (${marks}) ${scope}`).bind(...FOOD, ...p),
  ]);
}

async function fetchReceipts(env, where = "1=1", params = [], order = "DESC") {
  order = order === "ASC" ? "ASC" : "DESC";
  const { results: rows } = await env.DB.prepare(
    `SELECT id, store, purchased_on, purchased_time, total, source, file_name, preview, needs_review
     FROM receipts WHERE ${where}
     ORDER BY purchased_on ${order}, IFNULL(purchased_time,'') ${order}, id ${order}`).bind(...params).all();
  const out = rows.map(r => ({ ...r, items: [], kcal: 0 }));
  if (out.length) {
    const idx = new Map(out.map(r => [r.id, r]));
    const ids = [...idx.keys()];
    for (let i = 0; i < ids.length; i += 90) {  // D1 のバインド数の上限（100）に収める
      const chunk = ids.slice(i, i + 90);
      const { results } = await env.DB.prepare(
        `SELECT * FROM items WHERE receipt_id IN (${chunk.map(() => "?").join(",")}) ORDER BY id`).bind(...chunk).all();
      for (const it of results) idx.get(it.receipt_id).items.push(it);
    }
    for (const r of out) r.kcal = Math.round(r.items.reduce((a, i) => a + (i.kcal_unit || 0) * i.quantity, 0));
  }
  return out;
}

function dateRange(url, prefix = "r.") {
  const c = [], p = [];
  const f = validDate(url.searchParams.get("from")), t = validDate(url.searchParams.get("to"));
  if (f) { c.push(`${prefix}purchased_on >= ?`); p.push(f); }
  if (t) { c.push(`${prefix}purchased_on <= ?`); p.push(t); }
  return [c, p];
}

// ------------------------------------------------------------------ R2（ファイル）
const extOf = k => (k.match(/\.[^./]+$/) || [""])[0].toLowerCase();
const baseOf = k => k.split("/").pop();
const safeName = s => String(s).replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 60) || "file";

async function uniqueKey(env, key) {
  const ext = extOf(key), stem = key.slice(0, key.length - ext.length);
  let k = key, n = 2;
  while (await env.BUCKET.head(k)) k = `${stem}_${n++}${ext}`;
  return k;
}
async function moveObject(env, from, to) {
  const obj = await env.BUCKET.get(from);
  if (!obj) return null;
  const dest = await uniqueKey(env, to);
  await env.BUCKET.put(dest, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
  await env.BUCKET.delete(from);
  return dest;
}
function sortedKey(d, from) {
  const store = safeName(d.store || "店名不明").slice(0, 30);
  return `receipts/${d.purchased_on.slice(0, 7)}/${d.purchased_on}_${store}_${d.total}円${extOf(from)}`;
}
function dateFromName(key) {
  const m = baseOf(key).match(/(20\d{2})(\d{2})(\d{2})/);
  return m ? validDate(`${m[1]}-${m[2]}-${m[3]}`) : null;
}

// 取り込み済みの中身（同じ中身のファイルは重複として片付けてよい）と、読み取り中のファイル（触らない）
async function importState(env) {
  const done = new Set(), inflight = new Set();
  for (const q of ["SELECT file_hash h FROM receipts WHERE file_hash IS NOT NULL", "SELECT file_hash h FROM imported_files"]) {
    const { results } = await env.DB.prepare(q).all();
    results.forEach(r => done.add(r.h));
  }
  const { results } = await env.DB.prepare("SELECT file_name k FROM batch_files WHERE status='pending'").all();
  results.forEach(r => inflight.add(r.k));
  return { done, inflight };
}
const etag = o => String(o.etag || o.httpEtag || "").replace(/"/g, "");

// ------------------------------------------------------------------ ログイン（Cloudflare Access）の確認
let jwksCache = null;
async function verifyAccess(request, env) {
  if (env.DEV_NO_AUTH === "1") return;  // 手元で試すとき（wrangler dev）だけ
  const team = (env.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
  const aud = env.ACCESS_AUD;
  if (!team || !aud) throw new HttpError(503, "ログイン（Cloudflare Access）の設定がまだです。README の手順で ACCESS_TEAM_DOMAIN と ACCESS_AUD を設定してください");
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) throw new HttpError(401, "ログインしていません");
  const [h, p, s] = token.split(".");
  const dec = x => JSON.parse(new TextDecoder().decode(b64url(x)));
  const header = dec(h), payload = dec(p);
  const now = Date.now() / 1000;
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud) || payload.exp < now || (payload.iss && !payload.iss.includes(team))) throw new HttpError(401, "ログインの情報が正しくありません");
  if (!jwksCache || jwksCache.at < Date.now() - 3600e3) {
    const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
    jwksCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  }
  const jwk = jwksCache.keys.find(k => k.kid === header.kid);
  if (!jwk) { jwksCache = null; throw new HttpError(401, "ログインの鍵が見つかりません。もう一度開き直してください"); }
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new HttpError(401, "ログインの情報が正しくありません");
}
function b64url(s) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, c => c.charCodeAt(0));
}

// ------------------------------------------------------------------ Claude API
const ANTHROPIC = "https://api.anthropic.com/v1";
function claudeHeaders(env) {
  if (!env.ANTHROPIC_API_KEY) throw new HttpError(503, "ANTHROPIC_API_KEY が設定されていません（README の手順でシークレットに登録してください）");
  return { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" };
}
// 画像を含む大きな本文は、Worker で読まずにそのまま流す（CPU をほぼ使わない）
const apiBase = env => env.ANTHROPIC_BASE_URL || ANTHROPIC;  // テスト用に差し替えられるように
async function claudeProxy(env, path, request) {
  const r = await fetch(apiBase(env) + path, {
    method: request.method, headers: claudeHeaders(env),
    body: request.method === "GET" ? undefined : request.body,
  });
  const h = new Headers({ "content-type": r.headers.get("content-type") || "application/json", "cache-control": "no-store" });
  return new Response(r.body, { status: r.status, headers: h });
}

const ENRICH_PROMPT = `次はレシートに印字された品名の一覧です。それぞれについてJSONだけを1行で出力してください。
形式: {"印字品名":["一般名","カテゴリ",kcal],...}
- 一般名: メーカー名・容量・規格を省いた名前（例「明治おいしい牛乳1000ml」→「牛乳」、「Pネピア鼻セレブ」→「ティッシュ」）。集計に使うので同じ物は同じ表記にそろえる。
- カテゴリ: 次のどれか1つ: ${CATEGORIES.join("、")}
- kcal: カテゴリが ${FOOD.join("・")} のときだけ、1個（1パック・1本・1食）あたりの一般的な推定カロリー（整数）。それ以外は null。
品名:
`;
function extractJson(text) {
  const t = text.replace(/```(?:json)?/g, "").trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b < 0) throw new Error("AIの応答からJSONを見つけられませんでした");
  return JSON.parse(t.slice(a, b + 1));
}

// ------------------------------------------------------------------ 画像の自動削除
async function cleanupImages(env) {
  const days = cfg(env).keepDays;
  if (days <= 0) return 0;
  const limit = new Date(Date.now() + 9 * 3600e3 - days * 86400e3).toISOString().slice(0, 19).replace("T", " ");
  const { results } = await env.DB.prepare(
    "SELECT id, file_name, preview FROM receipts WHERE file_name IS NOT NULL AND source != 'unread' AND created_at < ? LIMIT 500")
    .bind(limit).all();
  if (!results.length) return 0;
  const keys = results.flatMap(r => [r.file_name, r.preview]).filter(Boolean);
  for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
  await env.DB.batch(results.map(r => env.DB.prepare("UPDATE receipts SET file_name=NULL, preview=NULL WHERE id=?").bind(r.id)));
  return results.length;
}

// ------------------------------------------------------------------ routes
const routes = [];
const route = (method, pattern, fn) => routes.push([method, new RegExp("^" + pattern + "$"), fn]);

route("GET", "/api/meta", async (req, env) => {
  const c = cfg(env);
  return json({ categories: CATEGORIES, food_categories: FOOD, model: c.model, api_key_set: !!env.ANTHROPIC_API_KEY,
    image_keep_days: c.keepDays, image_max_side: c.maxSide, receipts_per_image: c.perImage, group_cell_width: c.cellWidth,
    extensions: IMPORT_EXT });
});

route("GET", "/api/usage", async (req, env) => {
  const c = cfg(env), DB = env.DB;
  const r = await DB.prepare(`SELECT IFNULL(SUM(source='ocr'),0) n, IFNULL(SUM(api_in),0) i, IFNULL(SUM(api_out),0) o,
      IFNULL(SUM(source IN ('word','unread') AND api_in > 0),0) w,
      IFNULL(SUM(CASE WHEN api_batch=1 THEN api_in END),0) bi, IFNULL(SUM(CASE WHEN api_batch=1 THEN api_out END),0) bo
    FROM receipts WHERE source IN ('ocr','word','unread')`).first();
  const x = await DB.prepare(`SELECT IFNULL(SUM(api_in),0) i, IFNULL(SUM(api_out),0) o,
      IFNULL(SUM(CASE WHEN batch=1 THEN api_in END),0) bi, IFNULL(SUM(CASE WHEN batch=1 THEN api_out END),0) bo FROM api_log`).first();
  const tin = r.i + x.i, tout = r.o + x.o;
  let usd = (tin * c.priceIn + tout * c.priceOut) / 1e6;
  usd -= ((r.bi + x.bi) * c.priceIn + (r.bo + x.bo) * c.priceOut) / 1e6 * 0.5;  // Batch API 分は半額
  return json({ count: r.n, word_count: r.w, input_tokens: tin, output_tokens: tout,
    usd: Math.round(usd * 1e4) / 1e4, jpy: Math.round(usd * c.usdJpy * 10) / 10 });
});

route("POST", "/api/usage", async (req, env) => {  // まとめ読み取りで、レシートに割り当てられなかった分の記録
  const b = await req.json();
  await env.DB.prepare("INSERT INTO api_log (kind, api_in, api_out, batch) VALUES (?,?,?,?)")
    .bind(String(b.kind || "other"), toInt(b.input), toInt(b.output), b.batch ? 1 : 0).run();
  return json({ ok: true });
});

route("GET", "/api/calendar", async (req, env, url) => {
  const month = url.searchParams.get("month") || "";
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, "month が正しくありません");
  const { results: rows } = await env.DB.prepare(`SELECT purchased_on d, SUM(total) total, COUNT(*) n FROM receipts
      WHERE purchased_on LIKE ? AND source != 'unread' GROUP BY purchased_on`).bind(month + "-%").all();
  const { results: kc } = await env.DB.prepare(`SELECT r.purchased_on d, SUM(i.kcal_unit * i.quantity) k FROM items i
      JOIN receipts r ON r.id = i.receipt_id
      WHERE r.purchased_on LIKE ? AND r.source != 'unread' AND i.kcal_unit IS NOT NULL GROUP BY r.purchased_on`).bind(month + "-%").all();
  const days = {};
  rows.forEach(r => { days[r.d] = { total: r.total, count: r.n, kcal: 0 }; });
  kc.forEach(r => { if (days[r.d]) days[r.d].kcal = Math.round(r.k); });
  const vals = Object.values(days);
  return json({ days, month_total: vals.reduce((a, v) => a + v.total, 0), month_kcal: vals.reduce((a, v) => a + v.kcal, 0) });
});

route("GET", "/api/day", async (req, env, url) => {
  const d = validDate(url.searchParams.get("date"));
  if (!d) throw new HttpError(400, "date が正しくありません");
  const recs = await fetchReceipts(env, "purchased_on=? AND source != 'unread'", [d], "ASC");
  return json({ date: d, receipts: recs, total: recs.reduce((a, r) => a + r.total, 0), kcal: recs.reduce((a, r) => a + r.kcal, 0) });
});

route("GET", "/api/receipts", async (req, env, url) => {
  const [c, p] = dateRange(url, "");
  const q = (url.searchParams.get("q") || "").trim();
  if (q) {
    c.push("(store LIKE ? OR id IN (SELECT receipt_id FROM items WHERE name LIKE ? OR normalized_name LIKE ?))");
    p.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const show = url.searchParams.get("show");
  if (show === "review") c.push("needs_review=1");
  else if (show === "unread") c.push("source='unread'");
  const recs = await fetchReceipts(env, c.join(" AND ") || "1=1", p, url.searchParams.get("order") === "asc" ? "ASC" : "DESC");
  const cnt = await env.DB.prepare("SELECT IFNULL(SUM(needs_review=1),0) r, IFNULL(SUM(source='unread'),0) u FROM receipts").first();
  return json({ receipts: recs, total: recs.reduce((a, r) => a + r.total, 0), review_count: cnt.r, unread_count: cnt.u });
});

route("POST", "/api/receipts", async (req, env) => {
  const d = cleanPayload(await req.json());
  if (!d.purchased_on) throw new HttpError(400, "日付を入力してください");
  if (!d.items.length && !d.total) throw new HttpError(400, "品目か合計金額を入力してください");
  const id = await saveReceipt(env, d);
  return json({ receipt: (await fetchReceipts(env, "id=?", [id]))[0] });
});

route("GET|PUT|DELETE", "/api/receipts/(\\d+)", async (req, env, url, m) => {
  const id = +m[1];
  const row = await env.DB.prepare("SELECT file_name, preview FROM receipts WHERE id=?").bind(id).first();
  if (!row) throw new HttpError(404, "見つかりません");
  if (req.method === "DELETE") {
    await env.DB.batch([env.DB.prepare("DELETE FROM items WHERE receipt_id=?").bind(id),
      env.DB.prepare("DELETE FROM receipts WHERE id=?").bind(id)]);
    const keys = [row.file_name, row.preview].filter(Boolean);
    if (keys.length && new URL(req.url).searchParams.get("files") === "1") await env.BUCKET.delete(keys);
    return json({ ok: true });
  }
  if (req.method === "PUT") {
    const d = cleanPayload(await req.json());
    if (!d.purchased_on) throw new HttpError(400, "日付を入力してください");
    await saveReceipt(env, d, { rid: id });
  }
  return json({ receipt: (await fetchReceipts(env, "id=?", [id]))[0] });
});

route("POST", "/api/receipts/(\\d+)/reviewed", async (req, env, url, m) => {
  await env.DB.prepare("UPDATE receipts SET needs_review=0 WHERE id=?").bind(+m[1]).run();
  const r = await fetchReceipts(env, "id=?", [+m[1]]);
  if (!r.length) throw new HttpError(404, "見つかりません");
  return json({ receipt: r[0] });
});

// 読み取り結果の保存（ブラウザが Claude の応答を解釈したあとに呼ぶ）。ファイルは仕分け先へ移動する
// body: {key, hash, source:'ocr'|'word'|'unread', data, receipts:[data...](word), usage:[in,out], batch, review, preview_key, batch_file_id}
route("POST", "/api/import/save", async (req, env) => {
  const b = await req.json();
  const key = String(b.key || "");
  if (!key.startsWith(INBOX)) throw new HttpError(400, "取り込み待ちのファイルではありません");
  const hash = String(b.hash || "");
  const usage = Array.isArray(b.usage) ? b.usage.map(n => toInt(n)) : [0, 0];
  const head = await env.BUCKET.head(key);
  if (!head) throw new HttpError(404, "ファイルが見つかりません（移動または削除されました）");
  const fallback = () => dateFromName(key) || new Date(head.uploaded.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
  const doneBatchFile = async rid => { if (b.batch_file_id) await env.DB.prepare(
    "UPDATE batch_files SET status='done', receipt_id=? WHERE id=?").bind(rid, toInt(b.batch_file_id)).run(); };

  if (b.source === "unread") {  // 読み取れなかった書類 → 捨てずに「その他」へ
    const dest = await moveObject(env, key, "other/" + baseOf(key));
    let preview = null;
    if (b.preview_key && String(b.preview_key).startsWith(INBOX)) preview = await moveObject(env, b.preview_key, dest + ".png");
    const d = { store: baseOf(key).replace(/\.[^.]+$/, ""), purchased_on: fallback(), purchased_time: null, total: 0, items: [] };
    const id = await saveReceipt(env, d, { source: "unread", file_name: dest, preview, file_hash: hash || null, usage, review: 1, batch: b.batch });
    await doneBatchFile(id);
    return json({ status: "unread", receipt: (await fetchReceipts(env, "id=?", [id]))[0] });
  }

  if (b.source === "word") {  // 1つの Word に複数のレシートが入っていてもよい
    const saved = [], notes = [];
    for (const raw of b.receipts || []) {
      const d = cleanPayload(raw, true);
      if (!d.items.length && !d.total) continue;
      const n = [];
      if (!d.purchased_on) { d.purchased_on = fallback(); n.push("日付が読めず、ファイル名（なければ取り込んだ日）から仮に入れました"); }
      const sum = d.items.reduce((a, i) => a + i.amount, 0), rawTotal = toInt(raw.total, null);
      if (!d.items.length) n.push("品目が読めず、合計だけを入れました");
      else if (rawTotal === null || rawTotal === 0) n.push("合計が読めず、品目の合計を入れました");
      else if (rawTotal !== sum) n.push(`合計 ${rawTotal.toLocaleString()}円 と品目の合計 ${sum.toLocaleString()}円 が一致しません（外税・値引きの可能性もあります）`);
      const id = await saveReceipt(env, d, { source: "word", raw: JSON.stringify(raw), usage: saved.length ? [0, 0] : usage, review: n.length ? 1 : 0 });
      saved.push((await fetchReceipts(env, "id=?", [id]))[0]); notes.push(n);
    }
    if (!saved.length) throw new HttpError(422, "レシートが見つかりませんでした");
    await env.DB.prepare("INSERT OR REPLACE INTO imported_files (file_hash, file_name, receipts) VALUES (?,?,?)").bind(hash, key, saved.length).run();
    await moveObject(env, key, "word/" + baseOf(key));
    return json({ status: "ok", receipts: saved, notes });
  }

  // 画像から読み取ったレシート
  const d = cleanPayload(b.data || {}, true);
  let guessed = false;
  if (!d.purchased_on) { d.purchased_on = fallback(); guessed = true; }
  const dest = await moveObject(env, key, sortedKey(d, key));
  const id = await saveReceipt(env, d, { source: "ocr", file_name: dest, file_hash: hash || null, raw: JSON.stringify(b.data || {}),
    usage, batch: b.batch, review: b.review });
  await doneBatchFile(id);
  return json({ status: "ok", receipt: (await fetchReceipts(env, "id=?", [id]))[0], date_guessed: guessed });
});

// ------------------------------------------------------------------ ファイル
route("PUT", "/api/upload", async (req, env, url) => {  // ブラウザからのアップロード → inbox/
  const name = safeName(url.searchParams.get("name") || "upload.jpg");
  if (!IMPORT_EXT.includes(extOf(name)) && !name.endsWith(".png")) throw new HttpError(400, "この種類のファイルは取り込めません");
  const key = await uniqueKey(env, INBOX + name);
  const obj = await env.BUCKET.put(key, req.body, { httpMetadata: { contentType: req.headers.get("content-type") || "application/octet-stream" } });
  return json({ key, hash: etag(obj) });
});

route("GET", "/api/inbox", async (req, env) => {  // 取り込み待ち（アップロード・NAS から同期されたもの）
  const { done, inflight } = await importState(env);
  const pending = [], seen = new Set(), dup = [];
  let cursor, reading = 0;
  do {
    const l = await env.BUCKET.list({ prefix: INBOX, cursor, limit: 1000 });
    for (const o of l.objects) {
      const name = baseOf(o.key);
      if (!IMPORT_EXT.includes(extOf(o.key)) || name.startsWith("~$") || name.startsWith(".")) continue;
      if (inflight.has(o.key)) { reading++; continue; }  // まとめて読み取りの結果待ち
      const h = etag(o);
      if (done.has(h) || seen.has(h)) { dup.push(o.key); continue; }  // 取り込み済みと、まったく同じ中身
      seen.add(h);
      pending.push({ key: o.key, name: o.key.slice(INBOX.length), hash: h, size: o.size });
    }
    cursor = l.truncated ? l.cursor : null;
  } while (cursor);
  if (dup.length) await env.BUCKET.delete(dup.slice(0, 1000));  // 重複は片付ける
  return json({ pending, reading, duplicates_removed: dup.length });
});

route("GET", "/api/file/(.+)", async (req, env, url, m) => {
  const key = decodeURIComponent(m[1]);
  const obj = await env.BUCKET.get(key);
  if (!obj) throw new HttpError(404, "ファイルがありません（自動削除された可能性があります）");
  const h = new Headers();
  obj.writeHttpMetadata(h);
  if (!h.get("content-type")) h.set("content-type", { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }[extOf(key)] || "application/octet-stream");
  h.set("cache-control", "private, max-age=3600");
  return new Response(obj.body, { headers: h });
});

route("POST", "/api/cleanup", async (req, env) => {
  const n = await cleanupImages(env);
  const kept = await env.DB.prepare("SELECT COUNT(*) n FROM receipts WHERE file_name IS NOT NULL").first();
  return json({ deleted: n, kept: kept.n, keep_days: cfg(env).keepDays });
});

// ------------------------------------------------------------------ Claude への中継
route("POST", "/api/claude/messages", (req, env) => claudeProxy(env, "/messages", req));
route("POST", "/api/claude/batches", (req, env) => claudeProxy(env, "/messages/batches", req));
route("GET", "/api/claude/batches/(msgbatch_[A-Za-z0-9_-]+)", (req, env, url, m) => claudeProxy(env, `/messages/batches/${m[1]}`, req));
route("GET", "/api/claude/batches/(msgbatch_[A-Za-z0-9_-]+)/results", (req, env, url, m) => claudeProxy(env, `/messages/batches/${m[1]}/results`, req));

// ------------------------------------------------------------------ まとめて読み取りの記録
route("POST", "/api/batches", async (req, env) => {  // {id, files:[{custom_id, key, hash, slot}]}
  const b = await req.json();
  if (!/^msgbatch_/.test(b.id || "")) throw new HttpError(400, "batch id が正しくありません");
  await env.DB.prepare("INSERT OR IGNORE INTO batches (id) VALUES (?)").bind(b.id).run();
  const st = (b.files || []).map(f => env.DB.prepare(
    "INSERT INTO batch_files (batch_id, custom_id, file_name, file_hash, slot) VALUES (?,?,?,?,?)")
    .bind(b.id, String(f.custom_id), String(f.key), String(f.hash), f.slot ?? null));
  for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  return json({ ok: true });
});
route("GET", "/api/batches", async (req, env) => {
  const { results } = await env.DB.prepare(`SELECT b.id, b.status, b.created_at, b.done_at, COUNT(f.id) n,
      IFNULL(SUM(f.status='done'),0) done, IFNULL(SUM(f.status='error'),0) errors, IFNULL(SUM(f.status='retry'),0) retried
    FROM batches b LEFT JOIN batch_files f ON f.batch_id=b.id GROUP BY b.id ORDER BY b.created_at DESC LIMIT 20`).all();
  const { results: files } = await env.DB.prepare(`SELECT f.id, f.batch_id, f.custom_id, f.file_name, f.file_hash, f.slot
    FROM batch_files f JOIN batches b ON b.id=f.batch_id WHERE b.status='in_progress' AND f.status='pending' ORDER BY f.id`).all();
  return json({ batches: results, pending_files: files });
});
route("POST", "/api/batches/(msgbatch_[A-Za-z0-9_-]+)/done", async (req, env, url, m) => {
  await env.DB.prepare("UPDATE batches SET status='done', done_at=datetime('now','+9 hours') WHERE id=?").bind(m[1]).run();
  return json({ ok: true });
});
route("POST", "/api/batch_files/(\\d+)", async (req, env, url, m) => {  // {status:'error'|'retry', message}
  const b = await req.json();
  const s = ["error", "retry", "done"].includes(b.status) ? b.status : "error";
  await env.DB.prepare("UPDATE batch_files SET status=?, message=? WHERE id=?").bind(s, String(b.message || "").slice(0, 500), +m[1]).run();
  return json({ ok: true });
});

// ------------------------------------------------------------------ よく買うもの・品目
route("GET", "/api/stats/items", async (req, env, url) => {
  const [c, p] = dateRange(url);
  const rc = c.map(x => x.replace("r.", "")), rp = [...p];
  c.push("r.source != 'unread'");
  const cat = url.searchParams.get("category");
  if (CATEGORIES.includes(cat)) { c.push("i.category = ?"); p.push(cat); }
  const q = (url.searchParams.get("q") || "").trim();
  if (q) { c.push("(i.name LIKE ? OR i.normalized_name LIKE ?)"); p.push(`%${q}%`, `%${q}%`); }
  const { results: rows } = await env.DB.prepare(`SELECT COALESCE(NULLIF(TRIM(i.normalized_name),''), i.name) AS item,
      i.category, COUNT(DISTINCT i.receipt_id) times, SUM(i.quantity) qty, SUM(i.amount) amount,
      IFNULL(SUM(i.kcal_unit * i.quantity), 0) kcal, MAX(r.purchased_on) last_date, GROUP_CONCAT(DISTINCT i.name) names
    FROM items i JOIN receipts r ON r.id = i.receipt_id WHERE ${c.join(" AND ")} GROUP BY item, i.category`).bind(...p).all();
  const rs = await env.DB.prepare(`SELECT COUNT(*) n, IFNULL(SUM(total),0) t FROM receipts WHERE source != 'unread' AND ${rc.join(" AND ") || "1=1"}`)
    .bind(...rp).first();
  // 同じ品目が別カテゴリで登録されていても1行にまとめ、多い方のカテゴリを採用
  const merged = new Map();
  for (const r of rows) {
    let m = merged.get(r.item);
    if (!m) merged.set(r.item, m = { item: r.item, category: r.category, times: 0, qty: 0, amount: 0, kcal: 0, last_date: "", names: new Set(), _best: 0 });
    if (r.times > m._best) { m.category = r.category; m._best = r.times; }
    m.times += r.times; m.qty += r.qty; m.amount += r.amount; m.kcal += r.kcal;
    if (r.last_date > m.last_date) m.last_date = r.last_date;
    String(r.names || "").split(",").forEach(n => m.names.add(n));
  }
  const items = [...merged.values()].sort((a, b) => b.times - a.times || b.qty - a.qty || b.amount - a.amount);
  const byCat = {};
  for (const m of items) {
    delete m._best;
    m.names = [...m.names].filter(n => n && n !== m.item).sort();
    m.qty = Math.round(m.qty * 100) / 100; m.kcal = Math.round(m.kcal);
    const cc = byCat[m.category] ||= { qty: 0, amount: 0, kcal: 0 };
    cc.qty += m.qty; cc.amount += m.amount; cc.kcal += m.kcal;
  }
  return json({ items, by_category: byCat,
    total_qty: Math.round(items.reduce((a, m) => a + m.qty, 0) * 100) / 100,
    total_amount: items.reduce((a, m) => a + m.amount, 0), total_kcal: items.reduce((a, m) => a + m.kcal, 0),
    receipt_count: rs.n, receipt_total: rs.t });
});

route("GET", "/api/items/names", async (req, env) => {
  const { results } = await env.DB.prepare(`SELECT name, normalized_name, category, unit_price, kcal_unit, MAX(id) mid FROM items
    GROUP BY name ORDER BY mid DESC LIMIT 3000`).all();
  return json(results.map(({ mid, ...r }) => r));
});

const missingSql = () => `SELECT COUNT(DISTINCT name) n FROM items WHERE needs_enrich=1 OR (kcal_unit IS NULL AND category IN (${FOOD.map(() => "?").join(",")}))`;
route("GET", "/api/items/enrich/missing", async (req, env) => {
  await reuseKnown(env);
  return json({ count: (await env.DB.prepare(missingSql()).bind(...FOOD).first()).n });
});

route("POST", "/api/items/enrich", async (req, env) => {  // 未整理の品目を、テキストだけの安い呼び出しで50品ずつ埋める
  await reuseKnown(env);
  const { results } = await env.DB.prepare(`SELECT DISTINCT name FROM items
      WHERE needs_enrich=1 OR (kcal_unit IS NULL AND category IN (${FOOD.map(() => "?").join(",")})) LIMIT 50`).bind(...FOOD).all();
  const names = results.map(r => r.name);
  if (!names.length) return json({ updated: 0, remaining: 0 });
  const r = await fetch(apiBase(env) + "/messages", { method: "POST", headers: claudeHeaders(env), body: JSON.stringify({
    model: cfg(env).model, max_tokens: 4000, messages: [{ role: "user", content: ENRICH_PROMPT + names.map(n => "- " + n).join("\n") }] }) });
  const msg = await r.json();
  if (!r.ok) throw new HttpError(502, msg.error?.message || "Claude API のエラー");
  const raw = extractJson((msg.content || []).filter(b => b.type === "text").map(b => b.text).join(""));
  const st = [], unresolved = [];
  for (const name of names) {
    let v = raw[name];
    if (Array.isArray(v)) v = { normalized_name: v[0], category: v[1], kcal_unit: v[2] };
    else if (v && typeof v === "object") v = { normalized_name: v.normalized_name ?? v["一般名"], category: v.category ?? v["カテゴリ"], kcal_unit: v.kcal_unit ?? v.kcal };
    if (!v) { unresolved.push(name); st.push(env.DB.prepare("UPDATE items SET needs_enrich=0 WHERE name=?").bind(name)); continue; }
    const cat = CATEGORIES.includes(v.category) ? v.category : "その他";
    const norm = String(v.normalized_name ?? "").trim() || name;
    const kcal = v.kcal_unit === null || v.kcal_unit === undefined || v.kcal_unit === "" ? null : toFloat(v.kcal_unit, null);
    st.push(env.DB.prepare("UPDATE items SET normalized_name=?, category=?, kcal_unit=?, needs_enrich=0 WHERE name=? AND needs_enrich=1").bind(norm, cat, kcal, name));
    if (kcal !== null) st.push(env.DB.prepare("UPDATE items SET kcal_unit=? WHERE name=? AND kcal_unit IS NULL AND needs_enrich=0").bind(kcal, name));
  }
  st.push(env.DB.prepare("INSERT INTO api_log (kind, api_in, api_out) VALUES ('enrich', ?, ?)").bind(msg.usage?.input_tokens || 0, msg.usage?.output_tokens || 0));
  const res = await env.DB.batch(st);
  const updated = res.reduce((a, x) => a + (x.meta?.changes || 0), 0) - 1;
  return json({ updated: Math.max(0, updated), remaining: (await env.DB.prepare(missingSql()).bind(...FOOD).first()).n, unresolved });
});

// ------------------------------------------------------------------ entry
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      await verifyAccess(request, env);
      await ensureSchema(env);
      for (const [method, re, fn] of routes) {
        if (!method.split("|").includes(request.method)) continue;
        const m = url.pathname.match(re);
        if (m) return await fn(request, env, url, m);
      }
      throw new HttpError(404, "見つかりません");
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      return json({ error: e.message || String(e) }, e.status || 500);
    }
  },
  async scheduled(event, env, ctx) {  // 毎日1回、古い画像を削除
    await ensureSchema(env);
    ctx.waitUntil(cleanupImages(env));
  },
};

export { cleanPayload, validDate, toInt, verifyAccess };

// 読み取りの下ごしらえ（ブラウザ側）
// - Claude への指示文と、応答の解釈
// - 画像の余白の切り取り・縮小・白黒化、何枚かを1枚の画像にまとめる処理
// - Word（.docx）から文字を取り出す処理、文字を画像にする処理

/* ============================================================ 指示文 */
const RULES = `- total は税込の支払合計（整数）。
- items の各要素は [品名, 数量, 単価, 金額] の配列。単価が印字されていなければ null。金額はその行の合計（整数）。
- 値引き・割引の行は対象の商品の金額から差し引く。対象が分からなければ ["値引き",1,null,-金額] を追加。
- 小計・合計・消費税・お預かり・お釣り・ポイント・レジ袋の有無などの行は items に入れない。
- 和暦は西暦に変換（令和8年=2026年）。年が2桁なら20xx年。
- 読み取れない値は null。`;

export const READ_PROMPT = `これは日本のレシートの画像です。次の形式のJSONだけを1行で出力してください（説明・コードブロック・余分な空白は不要）。
{"store":"店名","date":"YYYY-MM-DD","time":"HH:MM","total":支払合計,"items":[["印字どおりの品名",数量,単価,金額],...]}
ルール:
${RULES}`;

export const groupPrompt = n => `この画像には、日本のレシートが ${n} 枚、太い枠で区切って並んでいます。各枠の左上の黒い四角の数字が番号（1〜${n}）です。
枠ごとに別のレシートとして読み、次の形式のJSONだけを1行で出力してください（説明・コードブロックは不要）。
{"receipts":[{"no":番号,"store":"店名","date":"YYYY-MM-DD","time":"HH:MM","total":支払合計,"items":[["印字どおりの品名",数量,単価,金額],...]},...]}
ルール:
- receipts は番号1から${n}まで、番号順にちょうど${n}個。隣の枠の品目を混ぜない。
- 枠の中がレシートでない・読めない場合は {"no":番号,"items":[]} とする。
${RULES}`;

export const DOCX_PROMPT = `次は、スキャンしたレシート・領収書を文字認識（OCR）して作られたWord文書の文字です。誤認識が含まれることがあります。
次の形式のJSONだけを1行で出力してください（説明・コードブロックは不要）。
{"receipts":[{"store":"店名","date":"YYYY-MM-DD","time":"HH:MM","total":支払合計,"items":[["品名",数量,単価,金額],...]},...]}
ルール:
- 店名・日付・合計が変わるところや「ページ区切り」で別のレシートに分け、レシート1枚につき receipts の要素を1つ作る。
- 買い物のレシートと、診療・調剤などの領収書だけを対象にする（診療の領収書は、品名を「診察料」「薬代」などの項目名、数量1で入れる）。検査結果・案内状・報告書・明細の集計表など、支払いの証憑ではない文書は含めず、対象がなければ {"receipts":[]} とする。
- 文字認識の誤りと思われる箇所は、金額の合計関係・一般的な商品名・店名から推定して直す（例:「合言十」→「合計」）。直せない値は null にする。
${RULES}`;

export function readParams(model, b64) {
  return { model, max_tokens: 2000, system: READ_PROMPT, messages: [{ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
    { type: 'text', text: '読み取ってください。' }] }] };
}
export function groupParams(model, b64, n) {
  return { model, max_tokens: Math.min(8000, 1500 * n), system: groupPrompt(n), messages: [{ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
    { type: 'text', text: `${n}枚を読み取ってください。` }] }] };
}
export function docxParams(model, text) {
  return { model, max_tokens: 4000, system: DOCX_PROMPT, messages: [{ role: 'user', content: '文書の文字:\n' + text }] };
}

/* ============================================================ 応答の解釈 */
export const textOf = msg => (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
export const usageOf = msg => [msg.usage?.input_tokens || 0, msg.usage?.output_tokens || 0];

function extractJson(text) {
  const t = text.replace(/```(?:json)?/g, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < 0) throw new Error('AIの応答からJSONを見つけられませんでした');
  return JSON.parse(t.slice(a, b + 1));
}
// 圧縮形式（items は配列の配列）→ アプリ内の形
function convert(raw) {
  const items = (raw.items || []).map(row => {
    if (row && !Array.isArray(row) && typeof row === 'object') return row;
    const r = [...(row || []), null, null, null, null];
    return { name: r[0], quantity: r[1], unit_price: r[2], amount: r[3] };
  });
  return { store: raw.store, date: raw.date, time: raw.time, total: raw.total, items };
}
export const parseRead = text => convert(extractJson(text));
export function parseGroup(text, n) {  // 長さ n の配列（読めなかった枠は null）
  const raw = extractJson(text);
  const lst = Array.isArray(raw) ? raw : raw.receipts;
  const out = new Array(n).fill(null);
  (lst || []).forEach((r, k) => {
    if (!r || typeof r !== 'object') return;
    const idx = Number.isInteger(r.no) && r.no >= 1 && r.no <= n ? r.no - 1 : k;
    if (idx >= 0 && idx < n && out[idx] === null && ((r.items && r.items.length) || r.total)) out[idx] = convert(r);
  });
  return out;
}
export function parseMulti(text) {  // Word 用。レシートでなければ空配列
  const raw = extractJson(text);
  const lst = 'receipts' in raw ? raw.receipts : (raw.items ? [raw] : []);
  return (lst || []).filter(r => r && typeof r === 'object' && ((r.items && r.items.length) || r.total)).map(convert);
}
// 品目の合計とレシートの合計が合わなければ true（読み間違いの目安）
export function totalMismatch(d) {
  const total = Number(d?.total);
  if (!d || !Number.isFinite(total) || !(d.items || []).length) return true;
  const s = d.items.reduce((a, i) => a + (Math.round(Number(i.amount)) || 0), 0);
  return s !== Math.round(total);
}

/* ============================================================ 画像 */
export async function loadImage(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();  // 写真の向き（EXIF）はブラウザが反映する
    return img;
  } catch {
    throw new Error('画像として開けませんでした（HEIC の場合は JPEG で保存し直してください）');
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };

// 文字の外側の余白（紙の余白・スキャナの背景）を探す。余白も画素＝料金になるため切り落とす
function cropBox(img, pad = 16) {
  const W = img.naturalWidth, H = img.naturalHeight;
  const k = Math.min(1, 600 / Math.max(W, H));
  const c = canvasOf(W * k, H * k), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0, c.width, c.height);
  const px = g.getImageData(0, 0, c.width, c.height).data;
  let l = c.width, t = c.height, r = -1, b = -1;
  for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
    const i = (y * c.width + x) * 4;
    if (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2] < 150) {
      if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; if (y > b) b = y;
    }
  }
  const full = { sx: 0, sy: 0, sw: W, sh: H };
  if (r < 0) return full;  // 文字が見つからない（背景が黒いスキャンなど）
  const box = { l: l / k, t: t / k, r: (r + 1) / k, b: (b + 1) / k };
  if (box.r - box.l < 0.15 * W || box.b - box.t < 0.15 * H) return full;  // 汚れを拾っただけかもしれない
  const sx = Math.max(0, box.l - pad), sy = Math.max(0, box.t - pad);
  return { sx, sy, sw: Math.min(W, box.r + pad) - sx, sh: Math.min(H, box.b + pad) - sy };
}

const b64Of = canvas => canvas.toDataURL('image/jpeg', 0.85).split(',')[1];

// 1枚で読むときの画像（余白を切り、長辺 maxSide に縮小）→ base64
export function singleJpeg(img, maxSide = 1200) {
  const { sx, sy, sw, sh } = cropBox(img);
  const k = Math.min(1, maxSide / Math.max(sw, sh));
  const c = canvasOf(sw * k, sh * k);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return b64Of(c);
}

// まとめ用の1枚分（幅をそろえ、白黒にして濃淡をくっきり）→ canvas
export function makeCell(img, width = 380) {
  const { sx, sy, sw, sh } = cropBox(img);
  const k = Math.min(1, width / sw);  // 縮小だけ（拡大しても読みやすくならず、料金だけ増える）
  const c = canvasOf(sw * k, sh * k);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
  const im = g.getImageData(0, 0, c.width, c.height), d = im.data;
  const hist = new Uint32Array(256), n = c.width * c.height;
  for (let i = 0; i < d.length; i += 4) {
    const v = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    d[i] = v; hist[v]++;
  }
  let lo = 0, hi = 255, acc = 0;
  while (lo < 255 && (acc += hist[lo]) < n * 0.01) lo++;
  acc = 0;
  while (hi > 0 && (acc += hist[hi]) < n * 0.01) hi--;
  const span = Math.max(1, hi - lo);
  for (let i = 0; i < d.length; i += 4) {
    const v = Math.max(0, Math.min(255, Math.round((d[i] - lo) * 255 / span)));
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  g.putImageData(im, 0, 0);
  return c;
}

// Claude は長辺 1568px・約115万画素を超える画像を縮小してしまうので、その中に収める
const MAX_EDGE = 1568, MAX_AREA = 1150000, GAP = 14, BAND = 44;

function layout(sizes) {  // [[w,h],...] → {rows, W, H} または null
  let best = null;
  const n = sizes.length;
  for (const nrows of [1, 2]) {
    if (nrows > n) break;
    const per = Math.ceil(n / nrows), rows = [];
    for (let i = 0; i < n; i += per) rows.push([...Array(Math.min(per, n - i)).keys()].map(j => i + j));
    const W = Math.max(...rows.map(r => r.reduce((a, i) => a + sizes[i][0], 0) + GAP * (r.length - 1)));
    const H = rows.reduce((a, r) => a + Math.max(...r.map(i => sizes[i][1])) + BAND, 0) + GAP * (rows.length - 1);
    if (W <= MAX_EDGE && H <= MAX_EDGE && W * H <= MAX_AREA && (!best || W * H < best.W * best.H)) best = { rows, W, H };
  }
  return best;
}

// まとめ方を決める。sizes は各レシートの [w,h]（開けなかったものは null）→ 番号のグループの配列
export function planGroups(sizes, limit = 4) {
  const idx = sizes.map((_, i) => i);
  if (limit <= 1) return idx.map(i => [i]);
  const fits = i => sizes[i] && layout([sizes[i]]);
  const singles = idx.filter(i => !fits(i)).map(i => [i]);
  const rest = idx.filter(fits).sort((a, b) => sizes[a][1] - sizes[b][1]);  // 高さの近いもの同士をまとめると無駄が少ない
  const groups = [];
  let cur = [];
  for (const i of rest) {
    if (cur.length && cur.length < limit && layout([...cur, i].map(j => sizes[j]))) cur.push(i);
    else { if (cur.length) groups.push(cur); cur = [i]; }
  }
  if (cur.length) groups.push(cur);
  return [...groups, ...singles];
}

// 複数のレシートを、番号付きの枠で1枚の画像に並べる → base64
export function groupJpeg(cells) {
  const { rows, W, H } = layout(cells.map(c => [c.width, c.height]));
  const c = canvasOf(W, H), g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = 'bold 28px system-ui, sans-serif';
  let y = 0;
  for (const r of rows) {
    const rh = Math.max(...r.map(i => cells[i].height));
    let x = 0;
    for (const i of r) {
      const cell = cells[i];
      g.fillStyle = '#000'; g.fillRect(x, y, 56, BAND - 6);              // 番号の黒い四角
      g.fillStyle = '#fff'; g.fillText(String(i + 1), x + 28, y + (BAND - 6) / 2 + 1);
      g.drawImage(cell, x, y + BAND);
      g.strokeStyle = '#000'; g.lineWidth = 3;                            // 枠
      g.strokeRect(x + 1.5, y + BAND + 1.5, cell.width - 3, cell.height - 3);
      x += cell.width + GAP;
    }
    y += rh + BAND + GAP;
  }
  return b64Of(c);
}

/* ============================================================ Word（.docx） */
// ZIP の中から1つのファイルを取り出す（ライブラリを使わない最小限の実装）
async function unzipEntry(buf, wanted) {
  const v = new DataView(buf), u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Word ファイルとして開けませんでした');
  let p = v.getUint32(eocd + 16, true);
  const count = v.getUint16(eocd + 10, true), dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true);
    const nlen = v.getUint16(p + 28, true), elen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    if (name === wanted) {
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      const data = u8.subarray(start, start + csize);
      if (method === 0) return dec.decode(data);
      if (method !== 8) throw new Error('Word ファイルの圧縮形式に対応していません');
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return await new Response(stream).text();
    }
    p += 46 + nlen + elen + clen;
  }
  throw new Error('Word の本文が見つかりませんでした');
}

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
export const PAGE_MARK = '――ページ区切り――';
const isW = (el, name) => el.namespaceURI === W_NS && el.localName === name;
const isFallback = el => el.namespaceURI === MC_NS && el.localName === 'Fallback';

// Word の本文を、段落・表・テキストボックスの順に文字だけ取り出す（ページ区切りには印を入れる）
export async function docxText(blob, limit = 12000) {
  const xml = await unzipEntry(await blob.arrayBuffer(), 'word/document.xml');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Word の本文を読めませんでした');

  function para(p) {
    const parts = [];
    let brk = false;
    (function rec(el) {
      for (const ch of el.children) {
        if (isW(ch, 't')) parts.push(ch.textContent);
        else if (isW(ch, 'tab')) parts.push('\t');
        else if (isW(ch, 'br')) { if (ch.getAttributeNS(W_NS, 'type') === 'page') brk = true; else parts.push(' '); }
        else if (isW(ch, 'p') || isFallback(ch)) continue;  // 入れ子の段落（テキストボックス）と、同じ内容の予備表示は別に扱う
        else rec(ch);
      }
    })(p);
    return [parts.join('').trim(), brk];
  }
  function* boxes(el) {  // 一番外側のテキストボックスだけ
    for (const ch of el.children) {
      if (isFallback(ch)) continue;
      if (isW(ch, 'txbxContent')) yield ch; else yield* boxes(ch);
    }
  }
  function lines(el, acc) {
    for (const ch of el.children) {
      if (isFallback(ch)) continue;
      if (isW(ch, 'tbl')) {
        for (const tr of [...ch.children].filter(e => isW(e, 'tr'))) {
          const cells = [...tr.children].filter(e => isW(e, 'tc')).map(tc => { const s = []; lines(tc, s); return s.join(' '); });
          if (cells.some(Boolean)) acc.push(cells.join(' | '));
        }
      } else if (isW(ch, 'p')) {
        const [text, brk] = para(ch);
        if (text) acc.push(text);
        for (const box of boxes(ch)) lines(box, acc);
        const sect = [...ch.children].some(e => isW(e, 'pPr') && [...e.children].some(x => isW(x, 'sectPr')));
        if (brk || sect) acc.push(PAGE_MARK);
      } else lines(ch, acc);
    }
  }
  const acc = [];
  lines(doc.documentElement, acc);
  const out = [];
  for (const line of acc) {  // 先頭・連続したページ区切りは捨てる
    if (line === PAGE_MARK && (!out.length || out[out.length - 1] === PAGE_MARK)) continue;
    out.push(line);
  }
  while (out.length && out[out.length - 1] === PAGE_MARK) out.pop();
  return out.join('\n').slice(0, limit);
}

// 文字を画像（PNG）に描き起こす。読み取れなかった Word の中身を目で確認するためのもの
export async function textToPng(text, width = 1000, maxLines = 300) {
  const font = '22px "Hiragino Sans", "Yu Gothic UI", Meiryo, "Noto Sans JP", sans-serif';
  const m = canvasOf(10, 10).getContext('2d');
  m.font = font;
  const pad = 30, maxW = width - 60, lines = [];
  for (const raw of text.split('\n')) {
    let cur = '';
    for (const ch of raw.replace(/\t/g, '    ') || ' ') {
      if (m.measureText(cur + ch).width > maxW) { lines.push(cur); cur = ch; } else cur += ch;
    }
    lines.push(cur);
  }
  const cut = lines.length > maxLines;
  const shown = lines.slice(0, maxLines).concat(cut ? ['……（長いので以降は省略。全文は元のWordファイルにあります）'] : []);
  const lh = 32, c = canvasOf(width, pad * 2 + lh * shown.length), g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#222'; g.font = font; g.textBaseline = 'top';
  shown.forEach((ln, i) => g.fillText(ln, pad, pad + i * lh));
  return await new Promise(res => c.toBlob(res, 'image/png'));
}

// 商品登録システム（PIM）— API 共通部品
//   認証:
//     ・ディーラー: ID + パスワードでログイン → トークン（x-seam-token）。1ディーラー1アカウント、スタッフは同じIDを共用
//       パスワードを変えると token_version が進み、それまでのトークンは全端末で無効になる（退職者対策）
//     ・システム管理: env.ADMIN_KEY（x-seam-key）。アカウントの発行・パスワード再設定・停止。
//       x-seam-account: <login_id> を付けると、そのディーラーとして商品 API を使える（EC 連携・代行作業）
//   保存: D1 binding "DB"（商品・画像台帳・注意・アカウント）/ R2 binding "PRODUCT_IMAGES"（画像の実体・必ず webp）
//   データはすべて account_id で分かれる（他のディーラーの商品は見えない・触れない）

export function json(obj, status, extra) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, extra || {}),
  });
}

export function hasDb(env) { return !!(env && env.DB && typeof env.DB.prepare === 'function'); }
export function hasR2(env) { return !!(env && env.PRODUCT_IMAGES && typeof env.PRODUCT_IMAGES.put === 'function'); }
export function nowIso() { return new Date().toISOString(); }
// 日本時間の表示（画面・ファイル名に出す日時。保存は UTC の ISO のまま）
export function jstText(iso) { const t = Date.parse(iso || ''); return isNaN(t) ? String(iso || '') : new Date(t + 9 * 3600000).toISOString().slice(0, 16).replace('T', ' '); }
export function jstStamp(d) { return new Date((d ? d.getTime() : Date.now()) + 9 * 3600000).toISOString(); } // ISO 形だが日本時間の数字（ファイル名の日付・時刻用）

// 担当者名（x-seam-user ヘッダ・URLエンコード済み）。複数人で同時に登録するとき「誰が入れたか」を残す
export function userOf(request) {
  try { return decodeURIComponent(request.headers.get('x-seam-user') || '').replace(/\s+/g, ' ').trim().slice(0, 40); } catch (e) { return ''; }
}

// ── JAN（サーバ側の最終確認。整形はブラウザ側 js/pim-normalize.js が担う）──
export function cleanJan(raw) {
  let d = String(raw == null ? '' : raw).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[^0-9]/g, '');
  if (d.length === 14 && d[0] === '0') d = d.slice(1);
  if (d.length === 12) d = '0' + d;
  return d;
}
export function janShapeOk(jan) { return jan.length === 13 || jan.length === 8; }
export function checkDigitOk(d) {
  let sum = 0; const L = d.length;
  for (let i = 0; i < L - 1; i++) sum += (d.charCodeAt(i) - 48) * (((L - 1 - i) % 2 === 1) ? 3 : 1);
  return ((10 - (sum % 10)) % 10) === (d.charCodeAt(L - 1) - 48);
}

// ── 画像の置き場所（アカウントごとに分ける）──
export const SLOT_MIN = 1, SLOT_MAX = 5;
export function imageKey(acct, jan, slot) { return 'products/' + acct + '/' + jan + '/' + slot + '.webp'; }
export function thumbKey(acct, jan, slot) { return 'products/' + acct + '/' + jan + '/' + slot + '_s.webp'; } // 300px の小さい版（EC の一覧・サムネ用）
export function thumbUrl(origin, acct, jan, slot, ver) { return origin + '/pim-img/' + thumbKey(acct, jan, slot) + (ver ? '?v=' + encodeURIComponent(ver) : ''); }
export function imageUrl(origin, acct, jan, slot, ver) { return origin + '/pim-img/' + imageKey(acct, jan, slot) + (ver ? '?v=' + encodeURIComponent(ver) : ''); }
export const R2_META = { httpMetadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' } };

// ── 画像の実体の置き場所 ──
//   R2（PRODUCT_IMAGES）があれば R2。無ければ D1 の pim_blobs に入れる（実証実験で R2 の紐付けが間に合わなくても止まらない）。
//   読むときは R2 → D1 の順に探すので、後から R2 を足しても D1 に入った分はそのまま見える。
const D1_BLOB_MAX = 1500000; // D1 の 1行 2MB 制限に収める
export async function blobPut(env, key, buf) {
  await keepDeletedBlob(env, key);
  return rawBlobPut(env, key, buf);
}
async function rawBlobPut(env, key, buf) {
  if (hasR2(env)) return env.PRODUCT_IMAGES.put(key, buf, R2_META);
  if (buf.length > D1_BLOB_MAX) throw new Error('画像が大きすぎます（R2 未設定のため ' + Math.round(D1_BLOB_MAX / 1000) + 'KB まで）');
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); // D1 の BLOB は ArrayBuffer で渡す
  await env.DB.prepare('INSERT INTO pim_blobs(key, data, bytes, created_at) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data, bytes=excluded.bytes, created_at=excluded.created_at')
    .bind(key, ab, buf.length, nowIso()).run();
}
export async function blobGet(env, key) {
  if (hasR2(env)) {
    const obj = await env.PRODUCT_IMAGES.get(key);
    if (obj) return { body: obj.body, etag: obj.httpEtag || null, from: 'r2' };
  }
  if (!hasDb(env)) return null;
  let row = null;
  try { row = await env.DB.prepare('SELECT data, created_at FROM pim_blobs WHERE key=?').bind(key).first(); } catch (e) { return null; } // 表がまだ無い等
  if (!row || !row.data) return null;
  // D1 の BLOB は環境により ArrayBuffer / 数値配列 / {type:'Buffer',data:[]} で返るので、必ず ArrayBuffer に揃える
  let body = row.data;
  if (Array.isArray(body)) body = Uint8Array.from(body).buffer;
  else if (body && body.type === 'Buffer' && Array.isArray(body.data)) body = Uint8Array.from(body.data).buffer;
  else if (ArrayBuffer.isView(body)) body = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
  if (!(body instanceof ArrayBuffer)) return null;
  return { body, etag: '"d1-' + String(row.created_at || '').replace(/[^0-9]/g, '') + '"', from: 'd1' };
}
export async function blobDelete(env, key) {
  await keepDeletedBlob(env, key);
  return rawBlobDelete(env, key);
}
async function rawBlobDelete(env, key) {
  if (hasR2(env)) { try { await env.PRODUCT_IMAGES.delete(key); } catch (e) { /* */ } }
  if (hasDb(env)) { try { await env.DB.prepare('DELETE FROM pim_blobs WHERE key=?').bind(key).run(); } catch (e) { /* */ } }
}
// 「削除済み」に移した商品の写真を守る（要望 289）。削除済みの商品の写真は products/<acct>/<jan>/<slot>.webp に残したままにしてあるので、
//   同じ JAN で登録し直した商品がその枠に写真を入れる・消すときは、先に削除済み用の場所（deleted/<acct>/<削除済みの番号>/<slot>.webp）へ写してから進める
export function deletedKey(acct, id, slot, thumb) { return 'deleted/' + acct + '/' + id + '/' + slot + (thumb ? '_s' : '') + '.webp'; }
async function keepDeletedBlob(env, key) {
  const m = /^products\/(\d{1,10})\/(\d{8,14})\/([1-5])(_s)?\.webp$/.exec(String(key || ''));
  if (!m || !hasDb(env)) return;
  const acct = parseInt(m[1], 10), jan = m[2], slot = parseInt(m[3], 10), thumb = !!m[4];
  let rows = [];
  try { rows = (await env.DB.prepare('SELECT id, images FROM pim_deleted WHERE account_id=? AND jan=? AND restored_at IS NULL AND image_count>0').bind(acct, jan).all()).results || []; } catch (e) { return; } // 表がまだ無い
  for (const r of rows) {
    let imgs = []; try { imgs = JSON.parse(r.images || '[]') || []; } catch (e) { imgs = []; }
    let changed = false;
    for (const im of imgs) {
      if (!im || im.slot !== slot) continue;
      const field = thumb ? 'thumb_key' : 'key';
      if (im[field] !== key) continue;
      const got = await blobGet(env, key);
      const nk = deletedKey(acct, r.id, slot, thumb);
      if (got) { const buf = new Uint8Array(await new Response(got.body).arrayBuffer()); await rawBlobPut(env, nk, buf); im[field] = nk; }
      else im[field] = null; // 実体が無い（もう消えていた）
      changed = true;
    }
    if (changed) await env.DB.prepare('UPDATE pim_deleted SET images=? WHERE id=?').bind(JSON.stringify(imgs), r.id).run();
  }
}
// 削除済みから戻すとき、deleted/... へ写していた写真の実体を元の場所（products/<acct>/<jan>/<slot>.webp）へ戻す
//   importId を渡せばその取り込みで移した分、id を渡せばその 1 件
export async function copyBackDeleted(env, acct, jan, importId, id) {
  const r = id
    ? await env.DB.prepare('SELECT images FROM pim_deleted WHERE id=? AND account_id=?').bind(id, acct).first()
    : await env.DB.prepare('SELECT images FROM pim_deleted WHERE account_id=? AND jan=? AND import_id=? ORDER BY id DESC LIMIT 1').bind(acct, jan, importId).first();
  if (!r) return;
  let imgs = []; try { imgs = JSON.parse(r.images || '[]') || []; } catch (e) { imgs = []; }
  for (const im of imgs) {
    if (!im) continue;
    for (const [field, thumb] of [['key', false], ['thumb_key', true]]) {
      const k = im[field];
      if (!k || !/^deleted\//.test(k)) continue;
      const got = await blobGet(env, k);
      if (got) await rawBlobPut(env, thumb ? thumbKey(acct, jan, im.slot) : imageKey(acct, jan, im.slot), new Uint8Array(await new Response(got.body).arrayBuffer()));
    }
  }
}
export function imageStore(env) { return hasR2(env) ? 'r2' : 'd1'; }

// ── パスワード（PBKDF2-SHA256・Web Crypto）──
const enc = new TextEncoder();
function b64(buf) { return btoa(String.fromCharCode(...new Uint8Array(buf))); }
function unb64(s) { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }
function b64url(buf) { return b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64url(s) { return unb64(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice(0, (4 - s.length % 4) % 4)); }
const PBKDF2_ITER = 30000; // 反復回数はハッシュ文字列に入るので、後で上げても古いものはそのまま検証できる
async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
}
export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt, PBKDF2_ITER);
  return 'pbkdf2$' + PBKDF2_ITER + '$' + b64(salt) + '$' + b64(bits);
}
export async function verifyPassword(password, stored) {
  try {
    const [alg, iter, salt, hash] = String(stored || '').split('$');
    if (alg !== 'pbkdf2') return false;
    const bits = new Uint8Array(await pbkdf2(password, unb64(salt), parseInt(iter, 10)));
    const want = unb64(hash);
    if (bits.length !== want.length) return false;
    let diff = 0; for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ want[i];
    return diff === 0;
  } catch (e) { return false; }
}
// パスワードの最低条件（8文字以上・空白のみ不可）
export function passwordProblem(pw) {
  const s = String(pw || '');
  if (s.length < 8) return 'パスワードは8文字以上にしてください';
  if (s.length > 128) return 'パスワードが長すぎます';
  if (!/\S/.test(s)) return 'パスワードに空白以外の文字を入れてください';
  return '';
}
export function normalizeLoginId(s) { return String(s || '').trim().toLowerCase().replace(/[^a-z0-9._@-]/g, '').slice(0, 64); }

// ── トークン（HMAC-SHA256・署名付き・状態を持たない）──
//   中身: account_id . token_version . 有効期限(unix秒)。パスワード変更で token_version が進むと全部無効
const TOKEN_DAYS = 180;
function secretOf(env) { return String((env && (env.PIM_SECRET || env.ADMIN_KEY)) || '').trim(); }
export function secretConfigured(env) { return secretOf(env).length >= 8; }
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, enc.encode(data));
}
export async function signToken(env, accountId, tokenVersion) {
  if (!secretConfigured(env)) throw new Error('no_secret'); // 鍵なしで署名すると誰でも偽造できるので拒む
  const exp = Math.floor(Date.now() / 1000) + TOKEN_DAYS * 86400;
  const payload = accountId + '.' + tokenVersion + '.' + exp;
  const sig = b64url(await hmac(secretOf(env), payload));
  return b64url(enc.encode(payload)) + '.' + sig;
}
export async function verifyToken(env, token) {
  try {
    if (!secretConfigured(env)) return null;
    const [p, sig] = String(token || '').split('.');
    if (!p || !sig) return null;
    const payload = new TextDecoder().decode(unb64url(p));
    const want = b64url(await hmac(secretOf(env), payload));
    if (want.length !== sig.length) return null;
    let diff = 0; for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
    if (diff !== 0) return null;
    const [id, ver, exp] = payload.split('.').map((x) => parseInt(x, 10));
    if (!id || !ver || !exp || exp < Math.floor(Date.now() / 1000)) return null;
    return { id, ver, exp };
  } catch (e) { return null; }
}
export function publicAccount(a) {
  if (!a) return null;
  return { id: a.id, login_id: a.login_id, name: a.name, role: a.role, active: !!a.active, created_at: a.created_at, pass_changed_at: a.pass_changed_at, last_login_at: a.last_login_at, has_api_key: !!a.api_key, webhook_url: a.webhook_url || '', webhook_last_at: a.webhook_last_at || null, webhook_last_status: a.webhook_last_status || null, report_emails: a.report_emails || '', report_enabled: !!a.report_enabled, has_inbox_key: !!a.inbox_key, ec_url: a.ec_url || '', has_ec_key: !!a.ec_key, ec_auto: !!a.ec_auto, ec_status: a.ec_status || null, ec_status_at: a.ec_status_at || null };
}
// EC 連携用の読み取り専用キー（管理画面で発行。夜間バッチが export を取りに来るためのもの）
export function newApiKey() {
  const a = crypto.getRandomValues(new Uint8Array(24));
  return 'seam_' + Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ── スキーマ（db/pim-schema.sql と同じ内容。未投入でも動くよう初回に作る）──
let schemaReady = false;
export async function ensureSchema(env) {
  if (schemaReady || !hasDb(env)) return;
  // 旧版（account_id の無い表）が残っていたら退避する（本番投入前の試作データ。消さず名前だけ変える）
  try {
    const cols = await env.DB.prepare('PRAGMA table_info(pim_products)').all();
    const names = (cols.results || []).map((c) => c.name);
    if (names.length && names.indexOf('account_id') < 0) {
      const stamp = Date.now();
      for (const t of ['pim_products', 'pim_images', 'pim_imports', 'pim_issues']) {
        try { await env.DB.prepare('ALTER TABLE ' + t + ' RENAME TO ' + t + '_v1_' + stamp).run(); } catch (e) { /* 無ければ無いでよい */ }
      }
      // 旧表に付いたままの索引名を空ける（同名だと新表の CREATE INDEX IF NOT EXISTS が素通りして索引無しになる）
      for (const ix of ['idx_pim_products_name', 'idx_pim_products_maker', 'idx_pim_products_imgs', 'idx_pim_products_upd', 'idx_pim_issues_status', 'idx_pim_issues_jan']) {
        try { await env.DB.prepare('DROP INDEX IF EXISTS ' + ix).run(); } catch (e) { /* */ }
      }
    }
  } catch (e) { /* PRAGMA が使えない環境でも先へ */ }
  const stmts = [
    `CREATE TABLE IF NOT EXISTS pim_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, login_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, pass_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'dealer', active INTEGER NOT NULL DEFAULT 1, token_version INTEGER NOT NULL DEFAULT 1,
      note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, pass_changed_at TEXT, last_login_at TEXT, api_key TEXT)`,
    `CREATE TABLE IF NOT EXISTS pim_login_fail (login_id TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS pim_products (
      account_id INTEGER NOT NULL, jan TEXT NOT NULL, jan_valid INTEGER NOT NULL DEFAULT 1, name TEXT NOT NULL,
      price INTEGER, tax_included INTEGER NOT NULL DEFAULT 0, tax_rate INTEGER NOT NULL DEFAULT 10,
      price_ex INTEGER, price_in INTEGER, retail_price INTEGER, cost_price INTEGER,
      amount REAL, unit TEXT, maker TEXT, brand TEXT, category TEXT, description TEXT, sku TEXT,
      source TEXT, import_id INTEGER, image_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT, raw TEXT, claimed_by TEXT, claimed_at TEXT, name_key TEXT,
      PRIMARY KEY (account_id, jan))`,
    `CREATE INDEX IF NOT EXISTS idx_pim_products_name ON pim_products(account_id, name)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_products_maker ON pim_products(account_id, maker)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_products_imgs ON pim_products(account_id, image_count)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_products_upd ON pim_products(account_id, updated_at)`,
    `CREATE TABLE IF NOT EXISTS pim_images (
      account_id INTEGER NOT NULL, jan TEXT NOT NULL, slot INTEGER NOT NULL, key TEXT NOT NULL, bytes INTEGER, width INTEGER, height INTEGER,
      original_name TEXT, original_type TEXT, created_at TEXT NOT NULL, created_by TEXT,
      review TEXT, review_note TEXT, reviewed_by TEXT, reviewed_at TEXT, quality TEXT, quality_warn TEXT, phash TEXT, has_thumb INTEGER NOT NULL DEFAULT 0, ver TEXT, PRIMARY KEY (account_id, jan, slot))`,
    `CREATE TABLE IF NOT EXISTS pim_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, ts TEXT NOT NULL, filename TEXT, bytes INTEGER, key TEXT NOT NULL, source TEXT,
      status TEXT NOT NULL DEFAULT 'pending', import_id INTEGER, message TEXT)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_inbox_acct ON pim_inbox(account_id, id)`,
    `CREATE TABLE IF NOT EXISTS pim_seq (account_id INTEGER NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, name))`,
    `CREATE TABLE IF NOT EXISTS pim_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, ts TEXT NOT NULL, filename TEXT, source TEXT, mapping TEXT, headers TEXT, kind TEXT,
      total INTEGER NOT NULL DEFAULT 0, inserted INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0, invalid INTEGER NOT NULL DEFAULT 0, rolled_back_at TEXT, rolled_back_by TEXT)`,
    `CREATE TABLE IF NOT EXISTS pim_import_backup (import_id INTEGER NOT NULL, account_id INTEGER NOT NULL, jan TEXT NOT NULL, before TEXT, PRIMARY KEY (import_id, jan))`,
    `CREATE TABLE IF NOT EXISTS pim_staff (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, name TEXT NOT NULL, pin_hash TEXT, active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (account_id, name))`,
    `CREATE TABLE IF NOT EXISTS pim_dict (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, kind TEXT NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL,
      created_at TEXT NOT NULL, created_by TEXT, UNIQUE (account_id, kind, src))`,
    `CREATE TABLE IF NOT EXISTS pim_refs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, kind TEXT NOT NULL, slot INTEGER NOT NULL, scope TEXT NOT NULL DEFAULT '',
      jan TEXT NOT NULL, src_slot INTEGER NOT NULL, note TEXT, created_at TEXT NOT NULL, created_by TEXT, UNIQUE (account_id, kind, slot, scope))`,
    `CREATE TABLE IF NOT EXISTS pim_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, jan TEXT NOT NULL, kind TEXT NOT NULL, ts TEXT NOT NULL, by TEXT)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_changes_acct ON pim_changes(account_id, id)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_changes_jan ON pim_changes(account_id, jan, id)`, // 取り込みの取り消しで「その商品のあとの記録」を引く
    `CREATE INDEX IF NOT EXISTS idx_pim_imports_acct ON pim_imports(account_id, id)`,
    `CREATE TABLE IF NOT EXISTS pim_issues (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, ts TEXT NOT NULL, import_id INTEGER, kind TEXT NOT NULL, jan TEXT,
      message TEXT NOT NULL, existing TEXT, incoming TEXT, status TEXT NOT NULL DEFAULT 'open',
      resolution TEXT, resolved_at TEXT, resolved_by TEXT)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_issues_status ON pim_issues(account_id, status, ts)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_issues_jan ON pim_issues(account_id, jan)`,
    `CREATE TABLE IF NOT EXISTS pim_blobs (key TEXT PRIMARY KEY, data BLOB NOT NULL, bytes INTEGER, created_at TEXT NOT NULL)`,
    // 削除済みの商品（要望 289。SalonPro の「全件」の連携で SalonPro に無かった商品を消さずにここへ移す。写真の記録も残し、「戻す」で戻せる）
    `CREATE TABLE IF NOT EXISTS pim_deleted (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, jan TEXT NOT NULL, name TEXT, sku TEXT, maker TEXT, brand TEXT,
      image_count INTEGER NOT NULL DEFAULT 0, reason TEXT, import_id INTEGER, deleted_at TEXT NOT NULL, deleted_by TEXT,
      product TEXT, images TEXT, stock TEXT, restored_at TEXT, restored_by TEXT)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_deleted_acct ON pim_deleted(account_id, deleted_at)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_deleted_jan ON pim_deleted(account_id, jan)`,
    // 倉庫の在庫実績（CSV を取り込むたびに、そのディーラーの分をまるごと置き換える。batch = どの取り込みの行か）
    `CREATE TABLE IF NOT EXISTS pim_stock (
      account_id INTEGER NOT NULL, batch TEXT NOT NULL, jan TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
      qty INTEGER NOT NULL DEFAULT 0, allocated INTEGER NOT NULL DEFAULT 0, exported_on TEXT, row_no INTEGER)`,
    `CREATE INDEX IF NOT EXISTS idx_pim_stock_jan ON pim_stock(account_id, batch, jan)`,
    `CREATE TABLE IF NOT EXISTS pim_stock_meta (
      account_id INTEGER PRIMARY KEY, batch TEXT, imported_at TEXT, imported_by TEXT, exported_on TEXT, filename TEXT, encoding TEXT,
      total INTEGER, matched INTEGER, unmatched INTEGER, not_jan INTEGER, unregistered INTEGER, products INTEGER)`,
  ];
  await env.DB.batch(stmts.map((s) => env.DB.prepare(s)));
  // 既に作られた表への列追加（あればエラーになるだけで無害）
  // ★後から足した列の索引は、この列追加のあとで作る（上の一括 CREATE に入れると、古い表がある本番で「列が無い」と落ちて全 API が止まる）
  for (const a of ['ALTER TABLE pim_products ADD COLUMN raw TEXT', 'ALTER TABLE pim_imports ADD COLUMN headers TEXT',
    'ALTER TABLE pim_images ADD COLUMN review TEXT', 'ALTER TABLE pim_images ADD COLUMN review_note TEXT', 'ALTER TABLE pim_images ADD COLUMN reviewed_by TEXT', 'ALTER TABLE pim_images ADD COLUMN reviewed_at TEXT',
    'ALTER TABLE pim_accounts ADD COLUMN api_key TEXT', 'ALTER TABLE pim_imports ADD COLUMN kind TEXT',
    'ALTER TABLE pim_products ADD COLUMN claimed_by TEXT', 'ALTER TABLE pim_products ADD COLUMN claimed_at TEXT',
    'ALTER TABLE pim_products ADD COLUMN name_key TEXT', 'ALTER TABLE pim_images ADD COLUMN quality TEXT', 'ALTER TABLE pim_images ADD COLUMN quality_warn TEXT',
    'ALTER TABLE pim_imports ADD COLUMN rolled_back_at TEXT', 'ALTER TABLE pim_imports ADD COLUMN rolled_back_by TEXT',
    'ALTER TABLE pim_accounts ADD COLUMN webhook_url TEXT', 'ALTER TABLE pim_accounts ADD COLUMN webhook_secret TEXT', 'ALTER TABLE pim_accounts ADD COLUMN webhook_last_at TEXT', 'ALTER TABLE pim_accounts ADD COLUMN webhook_last_status TEXT',
    'ALTER TABLE pim_accounts ADD COLUMN report_emails TEXT', 'ALTER TABLE pim_accounts ADD COLUMN report_enabled INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE pim_accounts ADD COLUMN inbox_key TEXT',
    'ALTER TABLE pim_imports ADD COLUMN options TEXT', 'ALTER TABLE pim_images ADD COLUMN phash TEXT', 'ALTER TABLE pim_images ADD COLUMN has_thumb INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE pim_images ADD COLUMN ver TEXT', 'ALTER TABLE pim_staff ADD COLUMN assign TEXT', 'ALTER TABLE pim_products ADD COLUMN ec_synced_at TEXT',
    'ALTER TABLE pim_accounts ADD COLUMN ec_url TEXT', 'ALTER TABLE pim_accounts ADD COLUMN ec_key TEXT', 'ALTER TABLE pim_accounts ADD COLUMN ec_auto INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE pim_products ADD COLUMN ec_push_at TEXT', 'ALTER TABLE pim_products ADD COLUMN ec_push_status TEXT', 'ALTER TABLE pim_products ADD COLUMN ec_push_msg TEXT',
    'ALTER TABLE pim_accounts ADD COLUMN ec_status TEXT', 'ALTER TABLE pim_accounts ADD COLUMN ec_status_at TEXT',
    'ALTER TABLE pim_products ADD COLUMN ec_jan TEXT', 'ALTER TABLE pim_stock_meta ADD COLUMN samples TEXT',
    'ALTER TABLE pim_products ADD COLUMN images_at TEXT', 'ALTER TABLE pim_import_backup ADD COLUMN chg_id INTEGER', 'ALTER TABLE pim_accounts ADD COLUMN master_synced_at TEXT']) {
    try { await env.DB.prepare(a).run(); } catch (e) { /* 既にある */ }
  }
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_pim_products_nkey ON pim_products(account_id, name_key)').run(); } catch (e) { /* */ }
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_pim_images_phash ON pim_images(account_id, phash)').run(); } catch (e) { /* */ }
  // images_at（写真が最後に変わった日時）が入っていない商品に、写真の記録から割り出して入れる（列を足したときの 1 回だけ。済んでいれば何もしない）
  //   SalonPro へ送るのは写真だけなので、「送信待ち」は images_at で数える（取り込み・取り消し・商品名の修正だけでは送信待ちにしない）
  try {
    const need = await env.DB.prepare('SELECT 1 AS x FROM pim_products WHERE image_count>0 AND images_at IS NULL LIMIT 1').first();
    if (need) {
      await env.DB.prepare(
        'UPDATE pim_products SET images_at = x.t FROM (SELECT account_id, jan, MAX(t) AS t FROM (' +
        "SELECT account_id, jan, COALESCE(ver, created_at) AS t FROM pim_images UNION ALL SELECT account_id, jan, ts AS t FROM pim_changes WHERE kind='image'" +
        ') GROUP BY account_id, jan) x WHERE pim_products.account_id=x.account_id AND pim_products.jan=x.jan AND pim_products.images_at IS NULL').run();
      await env.DB.prepare('UPDATE pim_products SET images_at=updated_at WHERE image_count>0 AND images_at IS NULL').run(); // 記録が見つからなかった分は、今までどおり updated_at
    }
  } catch (e) { /* 失敗しても COALESCE(images_at, updated_at) で今までどおり動く */ }
  await seedIfEmpty(env);
  schemaReady = true;
}

// ── 最初のアカウント（実証実験用）──
//   アカウントが1つも無いときだけ、テスト用の口座を作る。管理画面を開かなくてもスマホですぐ試せるように。
//   ★ 本番運用に入る前に、管理画面（pim/admin.html）で「PW再設定」か「停止」をすること。
const SEED_ACCOUNTS = [{ login_id: 'takemi', password: 'sueno', name: 'テスト用（末野）', note: '初期テスト用アカウント。実証実験が終わったらパスワード再設定か停止を' }];
async function seedIfEmpty(env) {
  try {
    const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM pim_accounts').first();
    if (c && c.n > 0) return;
    const ts = nowIso();
    for (const a of SEED_ACCOUNTS) {
      const hash = await hashPassword(a.password);
      await env.DB.prepare('INSERT OR IGNORE INTO pim_accounts(login_id, name, pass_hash, role, active, token_version, note, created_at, updated_at, pass_changed_at) VALUES(?,?,?,?,1,1,?,?,?,?)')
        .bind(a.login_id, a.name, hash, 'dealer', a.note, ts, ts, ts).run();
    }
  } catch (e) { /* 作れなくても他の機能は動く（管理画面から発行できる） */ }
}

// ── 商品1件の入力を型どおりに揃える（API 境界の防波堤）──
// "1,100" "¥1100" "1100円" "１１００" も受ける（画面側で整えてくるが、API 直叩きの保険）
const numText = (v) => String(v).replace(/[０-９．]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[,，¥￥円\s]/g, '');
const INT = (v) => { if (v == null || v === '') return null; const n = Math.round(Number(typeof v === 'number' ? v : numText(v))); return isFinite(n) ? n : null; };
const NUM = (v) => { if (v == null || v === '') return null; const n = Number(typeof v === 'number' ? v : numText(v)); return isFinite(n) ? n : null; };
// 空白を 1 つに詰めて前後を外す。wide … 全角スペース（U+3000）を値の一部として残す（SalonPro＝商品マスタの親から届いた値・SalonPro から来た商品の編集。
//   親の表記をそのまま保つ）。それ以外（スマホ・PC の入力、メーカーのファイル）は今までどおり全角スペースも半角 1 つに揃える（メーカー名の揺れ・辞書が当たらない、を防ぐ）
const STR = (v, max, wide) => { const s = String(v == null ? '' : v).replace(wide ? /[ \t\r\n\f\v]+/g : /\s+/g, ' ').replace(/^\s+|\s+$/g, ''); return max ? s.slice(0, max) : s; };
// 商品説明は改行を残す（行の中の空白だけ詰める。画面・取り込みの cleanKeepLines と同じ考え方）。3 行以上の空行は 1 行に
const TEXT = (v, max, wide) => { if (wide) { const w = String(v == null ? '' : v).replace(/\r\n?/g, '\n').replace(/^\s+|\s+$/g, ''); return max ? w.slice(0, max) : w; } // SalonPro（親）からは行頭の全角の字下げ・空白もそのまま（前後だけ外す）
  const s = String(v == null ? '' : v).replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(wide ? /[ \t\f\v]+/g : /[^\S\n]+/g, ' ').replace(/^[^\S\n]+|[^\S\n]+$/g, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim(); return max ? s.slice(0, max) : s; };
export function sanitizeProduct(p, opts) {
  const w = !!(opts && opts.asIs);
  const jan = cleanJan(p.jan);
  const taxIncluded = p.tax_included ? 1 : 0;
  const taxRate = INT(p.tax_rate); const rate = taxRate == null || taxRate < 0 || taxRate > 30 ? 10 : taxRate; // まとめて変更と同じく 0〜30%（-100 で 0 割り、1000 で税抜がでたらめになっていた）
  const price = INT(p.price);
  let ex = INT(p.price_ex), inc = INT(p.price_in);
  if (price != null && (ex == null || inc == null)) {
    if (taxIncluded) { inc = price; ex = Math.round(price / (1 + rate / 100)); }
    else { ex = price; inc = Math.floor(price * (1 + rate / 100)); }
  }
  return {
    jan, jan_valid: janShapeOk(jan) && checkDigitOk(jan) ? 1 : 0,
    name: STR(p.name, 300, w), price, tax_included: taxIncluded, tax_rate: rate, price_ex: ex, price_in: inc,
    retail_price: INT(p.retail_price), cost_price: INT(p.cost_price),
    amount: NUM(p.amount), unit: STR(p.unit, 16, w),
    maker: STR(p.maker, 100, w), brand: STR(p.brand, 100, w), category: STR(p.category, 200, w),
    description: TEXT(p.description, 4000, w), sku: STR(p.sku, 64, w), source: STR(p.source, 100),
    name_key: nameKey(p.name),
  };
}
// 「公開できる商品」の条件（EC に出してよいもの）: 写真 1 枚以上・商品コードあり・価格あり・撮り直しの写真が無い
// SalonPro へ送る「送信待ち」: 写真があり、撮り直しの指示が無く、まだ送っていないか、送ったあとに写真が変わったもの
//   SalonPro へ送るのは写真だけなので、写真の変更（images_at）で見る。商品名・価格の修正、取り込み・取り消しでは送信待ちにならない
export const PUSH_IMG_AT = 'COALESCE(p.images_at, p.updated_at)';
// 送るのは、写真がすべて検品で「OK」になった商品だけ（未検品・撮り直しの写真が 1 枚でもあれば送らない。要望 290）
export const PUSH_ALL_OK_SQL = "NOT EXISTS (SELECT 1 FROM pim_images r WHERE r.account_id=p.account_id AND r.jan=p.jan AND IFNULL(r.review,'')<>'ok')";
export const PUSH_PENDING_SQL = '(p.image_count>0 AND ' + PUSH_ALL_OK_SQL + ' AND (p.ec_push_at IS NULL OR p.ec_push_at < ' + PUSH_IMG_AT + '))';
// 送りたいが検品待ちのもの（写真が変わっていて、撮り直しは無く、未検品の写真がある）
// 検品待ち … 写真のうち OK でないもの（未検品・撮り直し）があり、まだ送っていない（写真が変わった）商品。撮り直しの商品も数える（どの数にも入らず、送れない理由が見えなかった）
export const PUSH_WAIT_REVIEW_SQL = "(p.image_count>0 AND NOT " + PUSH_ALL_OK_SQL + " AND (p.ec_push_at IS NULL OR p.ec_push_at < " + PUSH_IMG_AT + '))';
export const READY_SQL = "(p.image_count>0 AND p.sku IS NOT NULL AND p.sku<>'' AND p.price_ex IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pim_images r WHERE r.account_id=p.account_id AND r.jan=p.jan AND r.review='retake'))";
export const PRODUCT_COLS = ['jan', 'jan_valid', 'name', 'price', 'tax_included', 'tax_rate', 'price_ex', 'price_in', 'retail_price', 'cost_price', 'amount', 'unit', 'maker', 'brand', 'category', 'description', 'sku', 'source', 'name_key'];

// ── 商品名の「似ている判定」用キー（js/pim-normalize.js の nameKey と同じ規則。変えるときは両方）──
//   全角→半角・小文字・空白と記号を除く・半角カナ→全角・単位の表記を揃える（250mL / 250ｍｌ / 250 ml → 250ml）
const HK = 'ｦｧｨｩｪｫｬｭｮｯｰｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ', FK = 'ヲァィゥェォャュョッーアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン';
export function nameKey(name) {
  let s = String(name == null ? '' : name).replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/　/g, ' ');
  s = s.replace(/[ｦ-ﾝ]/g, (c) => FK[HK.indexOf(c)] || c).replace(/[ｶ-ﾄﾊ-ﾎｳ][ﾞﾟ]/g, (m) => m); // 半角カナ→全角（濁点は次で正規化）
  try { s = s.normalize('NFKC'); } catch (e) { /* */ }
  s = s.toLowerCase();
  s = s.replace(/(\d)\s*(ml|mL|cc)\b/g, '$1ml').replace(/(\d)\s*l\b/g, '$1l').replace(/(\d)\s*(kg)\b/g, '$1kg').replace(/(\d)\s*g\b/g, '$1g');
  s = s.replace(/[\s\-_/・･.,、。()（）\[\]【】「」『』〈〉<>:：;；'"’”`~〜～!?！？#＊*&＆%％]/g, ''); // 「+」は残す（エマルジョン と エマルジョン+ は別商品）
  return s.slice(0, 200);
}

// ── 表記の辞書（メーカー・ブランド・カテゴリの揃え）──
//   pim_dict の (kind, src → dst) を商品に当てる。取り込み・スマホ編集の保存時と、「既存の商品に適用」で使う
export async function loadDict(env, acct) {
  const rs = await env.DB.prepare('SELECT kind, src, dst FROM pim_dict WHERE account_id=?').bind(acct).all();
  const d = { maker: {}, brand: {}, category: {} };
  for (const r of (rs.results || [])) if (d[r.kind]) d[r.kind][r.src] = r.dst;
  // A→B と B→C があれば A は C まで進める（取り込み・編集と「今ある商品に当てる」で結果が変わらないように）。
  //   A→B と B→A のような輪は当てない（当てるたびに行ったり来たりしていた）
  for (const k of ['maker', 'brand', 'category']) {
    const m = d[k], out = {};
    for (const src of Object.keys(m)) {
      let v = m[src]; const seen = new Set([src]); let loop = false;
      for (let i = 0; i < 20 && Object.prototype.hasOwnProperty.call(m, v); i++) { if (seen.has(v)) { loop = true; break; } seen.add(v); v = m[v]; }
      if (!loop && v !== src) out[src] = v;
    }
    d[k] = out;
  }
  d.empty = !Object.keys(d.maker).length && !Object.keys(d.brand).length && !Object.keys(d.category).length;
  return d;
}
export function applyDict(dict, p) {
  if (!dict || dict.empty) return p;
  if (p.maker && dict.maker[p.maker] != null) p.maker = dict.maker[p.maker];
  if (p.brand && dict.brand[p.brand] != null) p.brand = dict.brand[p.brand];
  if (p.category) {
    if (dict.category[p.category] != null) p.category = dict.category[p.category];
    else p.category = p.category.split(' > ').map((c) => (dict.category[c] != null ? dict.category[c] : c)).filter(Boolean).join(' > ');
  }
  return p;
}

// ── 変更の記録（EC 側の差分取得・Webhook 用）──
//   kind: product（登録・更新）/ image（写真の追加・差し替え・並べ替え・削除）/ delete（商品の削除）
export async function logChanges(env, acct, jans, kind, by) {
  const list = Array.from(new Set((jans || []).filter(Boolean)));
  if (!list.length) return;
  const ts = nowIso();
  // 記録は 90 日で捨てる（EC 側は latest_id を覚えて追いかける前提。たまに掃除）
  if (Math.random() < 0.02) { try { await env.DB.prepare('DELETE FROM pim_changes WHERE account_id=? AND ts<?').bind(acct, new Date(Date.now() - 90 * 86400000).toISOString()).run(); } catch (e) { /* */ } }
  for (let i = 0; i < list.length; i += 50) {
    await env.DB.batch(list.slice(i, i + 50).map((j) => env.DB.prepare('INSERT INTO pim_changes(account_id, jan, kind, ts, by) VALUES(?,?,?,?,?)').bind(acct, j, kind, ts, by || null)));
  }
  return ts; // 記録した時刻（取り込みの控えが「自分の記録」を見分けるのに使う）
}
// Webhook（EC 側へ「この JAN が変わった」を push）。context.waitUntil で応答を待たせない。失敗しても業務は止めない
// 担当者一覧が登録されているディーラーでは、書き込みは「一覧にある名前」からだけ受ける（名前の打ち間違い・なりすまし防止）
//   PIN 付きの担当者は、PIN 確認で得た x-seam-staff も必要。_middleware と、_middleware を通らない受信箱（inbox.js）の操作で使う
//   → { staff } か { error: Response }（一覧が空なら {}）
export async function staffGate(env, request, accountId) {
  const rs = await env.DB.prepare('SELECT id, name, pin_hash FROM pim_staff WHERE account_id=? AND active=1').bind(accountId).all();
  const list = rs.results || [];
  if (!list.length) return {};
  const name = userOf(request);
  const me = list.find((s) => s.name === name);
  if (!me) return { error: json({ ok: false, reason: 'unknown_staff', message: '担当者名「' + (name || '（空）') + '」は登録されていません。設定で担当者を選び直してください', staff_required: true }, 403) };
  if (me.pin_hash) {
    const st = await verifyStaff(env, request.headers.get('x-seam-staff') || '', accountId, me.pin_hash); // PIN を変えたら、前の確認は無効
    if (!st || st.staffId !== me.id) return { error: json({ ok: false, reason: 'pin_required', message: '担当者「' + name + '」の PIN 確認が必要です。設定から担当者を選び直してください', staff_required: true }, 403) };
  }
  return { staff: me };
}
export function notifyWebhook(context, account, kind, jans, by) {
  try {
    const url = account && account.webhook_url;
    if (!url || !webhookUrlOk(url)) return;
    const env = context.env;
    const all = Array.from(new Set((jans || []).filter(Boolean)));
    const list = all.slice(0, 2000);
    if (!list.length) return;
    // count は本当の件数（2000 件を超えたら jans は先頭 2000 件だけ・truncated:true。残りは export_url か /api/pim/changes で取る）。
    //   export_url の since は 10 分前から（辞書の当て直しなど時間のかかる操作で、最初の方に変えた商品が since より前にならないように）
    const body = JSON.stringify({ event: 'changed', kind, account: account.login_id, jans: list, count: all.length, truncated: all.length > list.length || undefined, by: by || null, ts: nowIso(),
      export_url: new URL(context.request.url).origin + '/api/pim/export?format=source&since=' + encodeURIComponent(new Date(Date.now() - 600000).toISOString()) });
    const run = (async () => {
      let status = 'error';
      try {
        const sig = account.webhook_secret ? 'sha256=' + Array.from(new Uint8Array(await hmac(account.webhook_secret, body)), (b) => b.toString(16).padStart(2, '0')).join('') : '';
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seam-signature': sig, 'x-seam-event': 'changed' }, body, signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
        status = String(r.status);
      } catch (e) { status = 'error: ' + String(e && e.message || e).slice(0, 80); }
      try { await env.DB.prepare('UPDATE pim_accounts SET webhook_last_at=?, webhook_last_status=? WHERE id=?').bind(nowIso(), status, account.id).run(); } catch (e) { /* */ }
      return status;
    })();
    if (context.waitUntil) context.waitUntil(run);
    return run;
  } catch (e) { /* */ }
}
// https のみ（ローカルの動作確認用に http://127.0.0.1 / localhost だけ許す）
export function webhookUrlOk(url) { return /^https:\/\/[^\s]+$/.test(url) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url); }
// JAN の無い商品に振る仮コード（インストア用の 13 桁。先頭 2 = 社内コードの範囲。20 + アカウント3桁 + 連番7桁 + チェックデジット）
//   スキャナは EAN-13 として読めるので、ラベルを印刷して棚に貼れば普通の JAN と同じように使える
export async function allocInternalJan(env, acct) {
  // 1 文で採番（RETURNING）。2 台が同時に押しても同じ番号にならない
  const r = await env.DB.prepare('INSERT INTO pim_seq(account_id, name, n) VALUES(?, \'jan\', 1) ON CONFLICT(account_id, name) DO UPDATE SET n=n+1 RETURNING n').bind(acct).first();
  const body = '20' + String(acct % 1000).padStart(3, '0') + String(r.n).padStart(7, '0');
  let sum = 0; for (let i = 0; i < 12; i++) sum += (body.charCodeAt(i) - 48) * (i % 2 === 0 ? 1 : 3);
  return body + String((10 - (sum % 10)) % 10);
}
export function isInternalJan(jan) { return /^20\d{11}$/.test(String(jan || '')); }
export function newInboxKey() {
  const a = crypto.getRandomValues(new Uint8Array(18));
  return 'inbox_' + Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}
export function parseEmails(s) { return String(s || '').split(/[\s,;、]+/).map((e) => e.trim().toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)).filter((e, i, a) => a.indexOf(e) === i).slice(0, 10); }
export function newWebhookSecret() {
  const a = crypto.getRandomValues(new Uint8Array(24));
  return 'whsec_' + Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}
// 担当者の PIN 確認後に渡す短い署名（x-seam-staff）。中身: s.account_id.staff_id.exp.pin指紋
//   pin指紋 = その時点の PIN（ハッシュ）から作る短い印。PIN を変える・付ける・外すと指紋が変わり、それまでに渡した署名は使えなくなる
//   （漏れた PIN を変えても、前に確認を通した端末が書き込めてしまっていた。2026-09-30 のディープチェックで発見）
const STAFF_DAYS = 60;
export async function pinFingerprint(pinHash) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode('pin:' + String(pinHash || 'none')));
  return b64url(d).slice(0, 12);
}
export async function signStaff(env, accountId, staffId, pinHash) {
  const exp = Math.floor(Date.now() / 1000) + STAFF_DAYS * 86400;
  const payload = 's.' + accountId + '.' + staffId + '.' + exp + '.' + (await pinFingerprint(pinHash));
  return b64url(enc.encode(payload)) + '.' + b64url(await hmac(secretOf(env), payload));
}
// pinHash を渡すと、署名の指紋が今の PIN と合うかも確かめる（合わなければ null = PIN の確認し直し）
export async function verifyStaff(env, token, accountId, pinHash) {
  try {
    const [p, sig] = String(token || '').split('.');
    if (!p || !sig) return null;
    const payload = new TextDecoder().decode(unb64url(p));
    const want = b64url(await hmac(secretOf(env), payload));
    if (want.length !== sig.length) return null;
    let diff = 0; for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
    if (diff !== 0) return null;
    const m = payload.split('.');
    if (m[0] !== 's' || parseInt(m[1], 10) !== accountId || parseInt(m[3], 10) < Math.floor(Date.now() / 1000)) return null;
    if (pinHash !== undefined && m[4] !== (await pinFingerprint(pinHash))) return null; // 古い形（指紋なし）の署名もここで無効
    return { staffId: parseInt(m[2], 10) };
  } catch (e) { return null; }
}

// UPSERT 文（import_id と created_at は挿入時のみ・updated_at/updated_by は毎回）
//   mode 'upsert'      … あれば上書き（本人が「上書き」と決めたとき）
//   mode 'insert_only' … 無いときだけ入れる（新規のつもりのもの。他の人が先に入れていたら何もしない → meta.changes が 0）
//   p.raw（元CSVの1行を JSON 文字列で）… 取り込みのときだけ渡す。渡さなければ既存の raw は保持（スマホ編集で消えない）
//   expectAt … 渡したときは、今の行の updated_at がこれと同じときだけ上書きする（null なら、無いときだけ入れる）。見比べたあとに直された内容を上書きしないため
export function upsertStmt(env, acct, p, importId, ts, by, mode, expectAt) {
  const hasRaw = p.raw != null;
  const cols = ['account_id'].concat(PRODUCT_COLS, ['import_id', 'created_at', 'updated_at', 'updated_by'], hasRaw ? ['raw'] : []);
  const vals = [acct].concat(PRODUCT_COLS.map((c) => p[c] == null ? null : p[c]), [importId == null ? null : importId, ts, ts, by || null], hasRaw ? [String(p.raw).length <= 30000 ? String(p.raw) : null] : []); // 長すぎる元の行は切らずに残さない（切ると JSON が壊れ、更新の取り込みが json_patch で止まっていた）
  // merge … SalonPro（商品マスタの親）からの上書き。届いた値が空の項目は今の値を残す（相手の CSV に無い・空の欄で、
  //   こちらで入れた内容量・説明・メーカーなどを消さない）。価格は税区分・税率・税抜・税込を組で、内容量は単位と組で扱う
  const keep = (c) => c + '=CASE WHEN excluded.' + c + " IS NULL OR excluded." + c + "='' THEN " + c + ' ELSE excluded.' + c + ' END';
  const PRICE = ['price', 'tax_included', 'tax_rate', 'price_ex', 'price_in'];
  const colSet = (c) => {
    if (mode !== 'merge') return c + '=excluded.' + c;
    if (PRICE.indexOf(c) >= 0) return c + '=CASE WHEN excluded.price_ex IS NULL AND excluded.price_in IS NULL THEN ' + c + ' ELSE excluded.' + c + ' END';
    if (c === 'unit') return 'unit=CASE WHEN excluded.amount IS NULL THEN unit ELSE excluded.unit END';
    if (c === 'jan_valid') return 'jan_valid=excluded.jan_valid';
    return keep(c);
  };
  const sets = PRODUCT_COLS.filter((c) => c !== 'jan').map(colSet).concat(['updated_at=excluded.updated_at', 'updated_by=excluded.updated_by'], hasRaw ? ['raw=excluded.raw', 'import_id=excluded.import_id'] : []).join(', ');
  return env.DB.prepare(
    'INSERT INTO pim_products(' + cols.join(',') + ') VALUES(' + cols.map(() => '?').join(',') + ') ' +
    (mode === 'insert_only' ? 'ON CONFLICT(account_id, jan) DO NOTHING' : 'ON CONFLICT(account_id, jan) DO UPDATE SET ' + sets + (expectAt !== undefined ? ' WHERE pim_products.updated_at IS ?' : ''))
  ).bind(...vals, ...(mode !== 'insert_only' && expectAt !== undefined ? [expectAt] : []));
}

// 商品行に画像URLを付ける
export function withImages(origin, acct, rows, imagesByJan) {
  return rows.map((r) => {
    const imgs = (imagesByJan[r.jan] || []).slice().sort((a, b) => a.slot - b.slot);
    return Object.assign({}, r, {
      images: imgs.map((im) => ({ slot: im.slot, ver: im.ver || im.created_at, url: imageUrl(origin, acct, r.jan, im.slot, im.ver || im.created_at), width: im.width, height: im.height, bytes: im.bytes, created_by: im.created_by, created_at: im.created_at, review: im.review || null, review_note: im.review_note || null, quality_warn: im.quality_warn || null, thumb_url: im.has_thumb ? thumbUrl(origin, acct, r.jan, im.slot, im.ver || im.created_at) : null })),
      image_urls: imgs.map((im) => imageUrl(origin, acct, r.jan, im.slot, im.ver || im.created_at)),
    });
  });
}
export async function loadImages(env, acct, jans) {
  const out = {};
  for (let i = 0; i < jans.length; i += 90) {
    const chunk = jans.slice(i, i + 90);
    const rs = await env.DB.prepare('SELECT jan, slot, width, height, bytes, created_at, created_by, review, review_note, quality_warn, has_thumb, phash, ver FROM pim_images WHERE account_id=? AND jan IN (' + chunk.map(() => '?').join(',') + ')').bind(acct, ...chunk).all();
    for (const im of (rs.results || [])) (out[im.jan] = out[im.jan] || []).push(im);
  }
  return out;
}

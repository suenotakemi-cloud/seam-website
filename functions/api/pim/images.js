// 商品画像（1商品 最大5枚・保存は必ず webp・実体は R2 "PRODUCT_IMAGES"・アカウントごとに分かれる）
//   GET    /api/pim/images?jan=                → { images:[{slot,url,...}] }
//   POST   /api/pim/images  multipart/form-data: jan, slot(1-5 か auto), file(webp), original_name, original_type, width, height
//          slot=auto は「空いている一番若い番号」をサーバ側で確定する。複数人が同時に同じ商品へ写真を入れても
//          お互いを上書きしない（INSERT が (account_id,jan,slot) の主キーで衝突したら次の番号でやり直す）
//          slot=1..5 の指定は「その番号を差し替える」意味（本人が写真をタップして撮り直したとき）
//          ブラウザ側で webp に変換して送る。webp 以外が届いたときは Cloudflare Images binding(IMAGES)があれば変換、無ければ 415
//          quality（JSON・任意）… ブラウザ側の自動チェック結果 {luma, sharp, src_w, src_h, warn:[...]}。warn は検品画面の絞り込みに使う
//          thumb（webp・任意）… 300px のサムネ（EC の一覧用。<slot>_s.webp で配信）。phash（任意）… 同じ写真の検出用ハッシュ（16 桁 hex）
//          返り値の dup_of に「同じ写真が登録されている別の商品」があれば入る（撮り間違いの検出）
//   POST   /api/pim/images  application/json { jan, action:'reorder', order:[3,1,2] } → 並べ替え（order は「今の番号」を新しい順に）
//                                              { jan, action:'main', slot:3 }         → その写真を 1枚目（メイン）にして他を後ろへ
//   DELETE /api/pim/images?jan=&slot=&ver=     → 消して、後ろの写真を前に詰める（メルカリ式）
//   ver（任意）… 画面が見ていた写真の版（images[].ver）。差し替え・削除・並べ替え（seen:['1:ver',...]）で送ると、
//          その間に他の人が消した・並べ替えた・差し替えたときに、番号のずれた別の写真を消したり上書きしたりしない（409 / 差し替えは「追加」に切り替え）
import { json, cleanJan, janShapeOk, imageKey, imageUrl, thumbKey, thumbUrl, nowIso, hasR2, SLOT_MIN, SLOT_MAX, userOf, blobPut, blobGet, blobDelete, imageStore, logChanges, notifyWebhook } from './_lib.js';
import { autoPush } from './_salonpro.js';

const QUALITY_WARNS = ['暗い', 'ピンぼけ', '小さい', '白飛び'];
function parseQuality(raw) {
  if (!raw) return [null, null];
  let q = null; try { q = JSON.parse(String(raw).slice(0, 2000)); } catch (e) { return [null, null]; }
  if (!q || typeof q !== 'object') return [null, null];
  const warn = Array.isArray(q.warn) ? q.warn.filter((w) => QUALITY_WARNS.indexOf(w) >= 0) : [];
  const keep = { luma: q.luma, sharp: q.sharp, src_w: q.src_w, src_h: q.src_h, warn };
  return [JSON.stringify(keep), warn.length ? warn.join(',') : null];
}
async function readBlob(env, key) {
  const obj = await blobGet(env, key);
  if (!obj) return null;
  return obj.body instanceof ArrayBuffer ? new Uint8Array(obj.body) : new Uint8Array(await new Response(obj.body).arrayBuffer());
}

const MAX_BYTES = 8 * 1024 * 1024;
const verOf = (im) => (im ? String(im.ver || im.created_at || '') : '');

function isWebp(u8) {
  return u8.length > 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 && u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50;
}
// 見本（pim_refs）は「商品の何枚目か」で写真を指している。写真を消したり並べ替えたりしたら、見本の番号も付け替える
//   付け替えないと、カメラに重なる見本が別の写真（箱の裏など）にすり替わる（2026-09-30 のディープチェックで発見）
//   map: { 旧番号: 新番号 }。1 文の CASE で一度に付け替える（順に UPDATE すると 1→2, 2→1 のような入れ替えで二重に動く）
async function moveRefs(env, acct, jan, map) {
  const olds = Object.keys(map).map((k) => parseInt(k, 10)).filter((o) => map[o] !== o);
  if (!olds.length) return;
  try {
    await env.DB.prepare('UPDATE pim_refs SET src_slot = CASE src_slot ' + olds.map(() => 'WHEN ? THEN ?').join(' ') + ' ELSE src_slot END WHERE account_id=? AND jan=? AND src_slot IN (' + olds.map(() => '?').join(',') + ')')
      .bind(...olds.flatMap((o) => [o, map[o]]), acct, jan, ...olds).run();
  } catch (e) { /* 見本の表が無い古い DB でも写真の操作は止めない */ }
}
async function listImages(env, origin, acct, jan) {
  const rs = await env.DB.prepare('SELECT * FROM pim_images WHERE account_id=? AND jan=? ORDER BY slot').bind(acct, jan).all();
  return (rs.results || []).map((im) => { const v = im.ver || im.created_at; const o = Object.assign({}, im, { url: imageUrl(origin, acct, jan, im.slot, v), thumb_url: im.has_thumb ? thumbUrl(origin, acct, jan, im.slot, v) : null }); delete o.key; return o; });
}
// 画像枚数を商品側へ同期し、商品の updated_at を返す（画面側が楽観ロックの基準を追従させるため）
async function syncCount(env, acct, jan) {
  const ts = nowIso();
  await env.DB.prepare('UPDATE pim_products SET image_count=(SELECT COUNT(*) FROM pim_images WHERE account_id=?1 AND jan=?2), updated_at=?3, images_at=?3 WHERE account_id=?1 AND jan=?2').bind(acct, jan, ts).run(); // images_at … 写真が変わった日時（SalonPro の送信待ちはこれで数える）
  return ts;
}

export async function onRequestGet({ request, env, data }) {
  const acct = data.account.id;
  const url = new URL(request.url);
  const jan = cleanJan(url.searchParams.get('jan') || '');
  if (!jan) return json({ ok: false, reason: 'no_jan' }, 400);
  return json({ ok: true, jan, r2: hasR2(env), store: imageStore(env), images: await listImages(env, url.origin, acct, jan) });
}

export async function onRequestPost(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  if ((request.headers.get('content-type') || '').indexOf('application/json') >= 0) return reorder(context);
  let fd;
  try { fd = await request.formData(); } catch (e) { return json({ ok: false, reason: 'bad_form' }, 400); }
  const jan = cleanJan(fd.get('jan') || '');
  const slotRaw = String(fd.get('slot') || '');
  let auto = slotRaw === 'auto' || slotRaw === '0' || slotRaw === '';
  let slot = auto ? 0 : parseInt(slotRaw, 10);
  const seenVer = String(fd.get('ver') || '');
  const file = fd.get('file');
  const by = userOf(request);
  if (!jan || !janShapeOk(jan)) return json({ ok: false, reason: 'bad_jan' }, 400);
  if (!auto && !(slot >= SLOT_MIN && slot <= SLOT_MAX)) return json({ ok: false, reason: 'bad_slot', message: '写真は1〜5枚目までです' }, 400);
  if (!file || typeof file.arrayBuffer !== 'function') return json({ ok: false, reason: 'no_file' }, 400);
  if (file.size > MAX_BYTES) return json({ ok: false, reason: 'too_large', message: '画像が大きすぎます(8MBまで)' }, 413);
  const prod = await env.DB.prepare('SELECT jan FROM pim_products WHERE account_id=? AND jan=?').bind(acct, jan).first();
  if (!prod) return json({ ok: false, reason: 'no_product', message: 'この JAN の商品が未登録です。先に商品を登録してください' }, 404);

  let buf = new Uint8Array(await file.arrayBuffer());
  if (!isWebp(buf)) {
    if (env.IMAGES && typeof env.IMAGES.input === 'function') {
      try {
        const out = await env.IMAGES.input(new Blob([buf]).stream()).output({ format: 'image/webp', quality: 85 });
        buf = new Uint8Array(await out.response().arrayBuffer());
      } catch (e) {
        return json({ ok: false, reason: 'convert_failed', message: 'webp に変換できませんでした: ' + String(e && e.message || e) }, 415);
      }
      if (!isWebp(buf)) return json({ ok: false, reason: 'not_webp' }, 415);
    } else {
      return json({ ok: false, reason: 'not_webp', message: 'webp 以外の画像が届きました。ブラウザ側で変換されるはずです（対応ブラウザでお試しください）' }, 415);
    }
  }
  const [quality, qualityWarn] = parseQuality(fd.get('quality'));
  const phash = /^[0-9a-f]{16,40}$/.test(String(fd.get('phash') || '')) ? String(fd.get('phash')) : null;
  const thumbFile = fd.get('thumb');
  let thumb = null;
  if (thumbFile && typeof thumbFile.arrayBuffer === 'function' && thumbFile.size > 0 && thumbFile.size < 600000) { const t = new Uint8Array(await thumbFile.arrayBuffer()); if (isWebp(t)) thumb = t; }
  const meta = [buf.length, parseInt(fd.get('width'), 10) || null, parseInt(fd.get('height'), 10) || null,
    String(fd.get('original_name') || '').slice(0, 200), String(fd.get('original_type') || '').slice(0, 100)];
  const put = async (key) => { await blobPut(env, key, buf); };
  const putThumb = async (sl) => { if (thumb) await blobPut(env, thumbKey(acct, jan, sl), thumb); else await blobDelete(env, thumbKey(acct, jan, sl)); };
  const origin = new URL(request.url).origin;
  let ts = nowIso(), usedSlot = slot, staleReplace = false;
  if (!auto && seenVer) {
    // 差し替えのつもりの番号に、見ていた写真がもう無い（他の人が消した・並べ替えた・差し替えた。送信待ちの写真を後から送ったときも）
    //   → その番号の別の写真を上書きせず、空いている枠への追加にする（どちらの写真も失わない。要らなければ消してもらう）
    const now = await env.DB.prepare('SELECT ver, created_at FROM pim_images WHERE account_id=? AND jan=? AND slot=?').bind(acct, jan, slot).first();
    if (verOf(now) !== seenVer) { auto = true; slot = 0; usedSlot = 0; staleReplace = true; }
  }

  if (auto && phash && String(fd.get('replay') || '') === '1') {
    // 送信待ち（電波が切れたときに端末にためた写真）の送り直しで、同じ写真（phash が同じ）が同じ商品に既にある → 追加せず、それを返す
    //   （返事だけが届かず、実は保存できていた写真をもう一度送ったとき、2 枚にならないように。人が自分で選んだ写真は重ねてよい）
    const same = await env.DB.prepare('SELECT slot FROM pim_images WHERE account_id=? AND jan=? AND phash=? LIMIT 1').bind(acct, jan, phash).first();
    if (same) return json({ ok: true, jan, slot: same.slot, duplicate: true, url: imageUrl(origin, acct, jan, same.slot), bytes: buf.length, dup_of: [], images: await listImages(env, origin, acct, jan) });
  }
  if (auto) {
    // 空いている一番若い番号へ。台帳(pim_images)の主キーで取り合いを裁く: INSERT が通った人がその番号の持ち主
    let done = false;
    for (let attempt = 0; attempt < SLOT_MAX && !done; attempt++) {
      const free = await env.DB.prepare(
        'SELECT MIN(s.n) AS n FROM (SELECT 1 AS n UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5) s ' +
        'WHERE s.n NOT IN (SELECT slot FROM pim_images WHERE account_id=? AND jan=?)'
      ).bind(acct, jan).first();
      if (!free || !free.n) return json({ ok: false, reason: 'full', message: '写真は5枚までです。差し替えるときは写真をタップしてください', images: await listImages(env, origin, acct, jan) }, 409);
      usedSlot = free.n;
      ts = nowIso();
      try {
        await env.DB.prepare(
          'INSERT INTO pim_images(account_id, jan, slot, key, bytes, width, height, original_name, original_type, created_at, created_by, quality, quality_warn, phash, has_thumb, ver) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
        ).bind(acct, jan, usedSlot, imageKey(acct, jan, usedSlot), ...meta, ts, by || null, quality, qualityWarn, phash, thumb ? 1 : 0, ts).run();
        done = true;
      } catch (e) { if (!/UNIQUE|PRIMARY KEY|constraint/i.test(String(e && e.message || e))) throw e; /* 取られた。次の番号へ */ }
    }
    if (!done) return json({ ok: false, reason: 'busy', message: '同時に登録が集中しています。もう一度お試しください' }, 409);
    try { await put(imageKey(acct, jan, usedSlot)); await putThumb(usedSlot); }
    catch (e) {
      await env.DB.prepare('DELETE FROM pim_images WHERE account_id=? AND jan=? AND slot=?').bind(acct, jan, usedSlot).run(); // 実体を置けなければ台帳も戻す
      return json({ ok: false, reason: 'r2_error', message: '画像の保存に失敗しました: ' + String(e && e.message || e) }, 500);
    }
  } else {
    await put(imageKey(acct, jan, usedSlot)); await putThumb(usedSlot);
    await env.DB.prepare(
      'INSERT INTO pim_images(account_id, jan, slot, key, bytes, width, height, original_name, original_type, created_at, created_by, quality, quality_warn, phash, has_thumb, ver) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
      'ON CONFLICT(account_id, jan, slot) DO UPDATE SET key=excluded.key, bytes=excluded.bytes, width=excluded.width, height=excluded.height, original_name=excluded.original_name, original_type=excluded.original_type, created_at=excluded.created_at, created_by=excluded.created_by, review=NULL, review_note=NULL, reviewed_by=NULL, reviewed_at=NULL, quality=excluded.quality, quality_warn=excluded.quality_warn, phash=excluded.phash, has_thumb=excluded.has_thumb, ver=excluded.ver'
    ).bind(acct, jan, usedSlot, imageKey(acct, jan, usedSlot), ...meta, ts, by || null, quality, qualityWarn, phash, thumb ? 1 : 0, ts).run();
  }
  const pts = await syncCount(env, acct, jan);
  // 同じ写真が別の商品にも登録されていないか（撮り間違い・貼り間違いの検出）
  let dupOf = [];
  if (phash) {
    const d = await env.DB.prepare('SELECT i.jan, i.slot, p.name FROM pim_images i JOIN pim_products p ON p.account_id=i.account_id AND p.jan=i.jan WHERE i.account_id=? AND i.phash=? AND i.jan<>? LIMIT 5').bind(acct, phash, jan).all();
    dupOf = (d.results || []);
  }
  await logChanges(env, acct, [jan], 'image', by); notifyWebhook(context, data.account, 'image', [jan], by); autoPush(context, data.account, [jan]);
  return json({ ok: true, jan, slot: usedSlot, stale_replace: staleReplace || undefined, url: imageUrl(origin, acct, jan, usedSlot, ts), bytes: buf.length, product_updated_at: pts, quality_warn: qualityWarn, dup_of: dupOf, images: await listImages(env, origin, acct, jan) });
}

// 並べ替え・メイン差し替え（写真の実体を新しい番号のキーへ置き直し、台帳を作り直す）
async function reorder(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  const b = await request.json().catch(() => null);
  if (!b) return json({ ok: false, reason: 'bad_json' }, 400);
  const jan = cleanJan(b.jan || '');
  if (!jan || !janShapeOk(jan)) return json({ ok: false, reason: 'bad_jan' }, 400);
  const origin = new URL(request.url).origin;
  const rs = await env.DB.prepare('SELECT * FROM pim_images WHERE account_id=? AND jan=? ORDER BY slot').bind(acct, jan).all();
  const imgs = rs.results || [];
  const cur = imgs.map((i) => i.slot);
  let order;
  if (b.action === 'main') {
    const s = parseInt(b.slot, 10);
    if (cur.indexOf(s) < 0) return json({ ok: false, reason: 'not_found' }, 404);
    order = [s].concat(cur.filter((x) => x !== s));
  } else if (b.action === 'reorder') {
    order = (Array.isArray(b.order) ? b.order : []).map((x) => parseInt(x, 10));
    if (order.length !== cur.length || order.slice().sort().join() !== cur.slice().sort().join()) return json({ ok: false, reason: 'bad_order', message: '並び順が今の写真と合いません。画面を更新してからやり直してください' }, 409);
  } else return json({ ok: false, reason: 'bad_action' }, 400);
  // 画面が見ていた写真（番号:版）と今の写真が違えば、並べ替えない（他の人が消した・差し替えた写真の番号で動かさない）
  const curSeen = imgs.map((im) => im.slot + ':' + verOf(im));
  if (Array.isArray(b.seen) && b.seen.map(String).sort().join() !== curSeen.slice().sort().join()) return json({ ok: false, reason: 'changed', message: '写真が変わっています。最新の写真を出したので、もう一度やり直してください', images: await listImages(env, origin, acct, jan) }, 409);
  const moves = order.map((oldSlot, i) => ({ from: oldSlot, to: i + 1 })).filter((m) => m.from !== m.to);
  if (!moves.length) return json({ ok: true, jan, images: await listImages(env, origin, acct, jan) });
  // 実体を先に読み込む（数枚なので一括で持てる）。読めないものがあれば中止して何も変えない
  const bufs = {}, tbufs = {};
  for (const m of moves) { const u8 = await readBlob(env, imageKey(acct, jan, m.from)); if (!u8) return json({ ok: false, reason: 'blob_missing', message: m.from + '枚目の実体が見つかりません' }, 500); bufs[m.from] = u8; tbufs[m.from] = await readBlob(env, thumbKey(acct, jan, m.from)); }
  const ts = nowIso();
  // 台帳を先に（1 つのトランザクション）。見ていた番号だけ消して入れ直す。その間に誰かが写真を足していれば主キーで衝突して丸ごと失敗 → 409（何も失わない）
  //   最初の文で「読んだときと同じ写真のままか」を確かめ、違えばわざとエラーにして丸ごと取りやめる（json('x') は不正な JSON でエラー）。
  //   以前は保存したあとに件数を見ていたため、その間に消された写真の行が生き返り、実体と台帳がずれていた
  const stmts = [
    env.DB.prepare("SELECT CASE WHEN (SELECT COUNT(*) FROM pim_images WHERE account_id=? AND jan=?)=? AND (SELECT COUNT(*) FROM pim_images WHERE account_id=? AND jan=? AND (slot || ':' || COALESCE(ver, created_at, '')) IN (" + curSeen.map(() => '?').join(',') + "))=? THEN 1 ELSE json('x') END AS ok")
      .bind(acct, jan, cur.length, acct, jan, ...curSeen, cur.length),
    env.DB.prepare('DELETE FROM pim_images WHERE account_id=? AND jan=? AND slot IN (' + cur.map(() => '?').join(',') + ')').bind(acct, jan, ...cur),
  ];
  const byOld = {}; imgs.forEach((im) => { byOld[im.slot] = im; });
  order.forEach((oldSlot, i) => {
    const im = byOld[oldSlot], to = i + 1;
    stmts.push(env.DB.prepare('INSERT INTO pim_images(account_id, jan, slot, key, bytes, width, height, original_name, original_type, created_at, created_by, review, review_note, reviewed_by, reviewed_at, quality, quality_warn, phash, has_thumb, ver) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(acct, jan, to, imageKey(acct, jan, to), im.bytes, im.width, im.height, im.original_name, im.original_type, im.created_at, im.created_by, im.review, im.review_note, im.reviewed_by, im.reviewed_at, im.quality, im.quality_warn, im.phash || null, im.has_thumb || 0, oldSlot === to ? (im.ver || im.created_at) : ts));
  });
  let res;
  try { res = await env.DB.batch(stmts); } catch (e) { return json({ ok: false, reason: 'changed', message: '並べ替えの途中で他の人が写真を変えました。最新の写真を出したので、もう一度やり直してください', images: await listImages(env, origin, acct, jan) }, 409); }
  for (const m of moves) { await blobPut(env, imageKey(acct, jan, m.to), bufs[m.from]); if (tbufs[m.from]) await blobPut(env, thumbKey(acct, jan, m.to), tbufs[m.from]); else await blobDelete(env, thumbKey(acct, jan, m.to)); }
  const refMap = {}; moves.forEach((m) => { refMap[m.from] = m.to; }); await moveRefs(env, acct, jan, refMap); // 見本も一緒に並べ替える
  const by = userOf(request);
  const pts = await syncCount(env, acct, jan);
  await logChanges(env, acct, [jan], 'image', by); notifyWebhook(context, data.account, 'image', [jan], by); autoPush(context, data.account, [jan]);
  return json({ ok: true, jan, product_updated_at: pts, images: await listImages(env, origin, acct, jan) });
}

export async function onRequestDelete(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  const url = new URL(request.url);
  const jan = cleanJan(url.searchParams.get('jan') || '');
  const slot = parseInt(url.searchParams.get('slot'), 10);
  if (!jan || !(slot >= SLOT_MIN && slot <= SLOT_MAX)) return json({ ok: false, reason: 'bad_params' }, 400);
  const rs = await env.DB.prepare('SELECT * FROM pim_images WHERE account_id=? AND jan=? ORDER BY slot').bind(acct, jan).all();
  const imgs = rs.results || [];
  const target = imgs.find((im) => im.slot === slot);
  if (!target) return json({ ok: false, reason: 'not_found', message: 'その写真はもうありません（他の人が消しました）', images: await listImages(env, url.origin, acct, jan) }, 404);
  const seenVer = url.searchParams.get('ver');
  if (seenVer && verOf(target) !== seenVer) return json({ ok: false, reason: 'changed', message: '写真が変わっています（他の人が消した・並べ替えた）。最新の写真を出したので、消す写真をもう一度選んでください', images: await listImages(env, url.origin, acct, jan) }, 409);
  // 先に台帳を「読んだときの写真のままなら」の条件で消す。2 台が同時に同じ写真を消すと、後の 1 台が、前の 1 台が詰めて入れた次の写真
  //   （同じ枠に移った別の写真）の台帳と実体まで消していた
  const del = await env.DB.prepare("DELETE FROM pim_images WHERE account_id=? AND jan=? AND slot=? AND COALESCE(NULLIF(ver, ''), created_at, '')=?").bind(acct, jan, slot, verOf(target)).run();
  if (!(del.meta && del.meta.changes)) return json({ ok: false, reason: 'changed', message: '写真が変わっています（他の人が消した・並べ替えた）。最新の写真を出したので、消す写真をもう一度選んでください', images: await listImages(env, url.origin, acct, jan) }, 409);
  await blobDelete(env, imageKey(acct, jan, slot)); await blobDelete(env, thumbKey(acct, jan, slot)); // 実体が無くても台帳は消す
  // 消した写真を見本にしていたら、その見本も外す（別の写真を見本として出さない。次に撮るとき、見本にするか聞き直す）
  try { await env.DB.prepare('DELETE FROM pim_refs WHERE account_id=? AND jan=? AND src_slot=?').bind(acct, jan, slot).run(); } catch (e) { /* 表が無い古い DB */ }
  // 後ろを前に詰める（3枚目を消したら 4→3, 5→4）
  const after = imgs.filter((im) => im.slot > slot).sort((a, b) => a.slot - b.slot);
  const refMap = {};
  for (const im of after) {
    const to = im.slot - 1;
    // 先に台帳で番号を取る。前の番号が（同時登録で）埋まっていたら主キー衝突で失敗する＝詰めずにそのまま残す（他の人の写真を消さない）
    let moved = false;
    try { const r = await env.DB.prepare('UPDATE pim_images SET slot=?, key=?, ver=? WHERE account_id=? AND jan=? AND slot=?').bind(to, imageKey(acct, jan, to), nowIso(), acct, jan, im.slot).run(); moved = !!(r.meta && r.meta.changes); }
    catch (e) { moved = false; }
    if (moved) {
      refMap[im.slot] = to;
      const buf = await readBlob(env, im.key);
      if (!buf) {
        // 実体がまだ無い（同時に送られてきた写真が、台帳の番号を取って実体を置く前）。動かすと実体が行き場を失うので、番号を戻して詰めるのをやめる
        try { await env.DB.prepare('UPDATE pim_images SET slot=?, key=?, ver=? WHERE account_id=? AND jan=? AND slot=?').bind(im.slot, im.key, im.ver, acct, jan, to).run(); } catch (e) { /* */ }
        delete refMap[im.slot];
        break;
      }
      await blobPut(env, imageKey(acct, jan, to), buf);
      const tb = await readBlob(env, thumbKey(acct, jan, im.slot));
      if (tb) await blobPut(env, thumbKey(acct, jan, to), tb); else await blobDelete(env, thumbKey(acct, jan, to));
      // 空いた番号に（同時登録で）別の写真が入っていたら、その実体を消さない
      const taken = await env.DB.prepare('SELECT 1 AS x FROM pim_images WHERE account_id=? AND jan=? AND slot=?').bind(acct, jan, im.slot).first();
      if (!taken) { await blobDelete(env, im.key); await blobDelete(env, thumbKey(acct, jan, im.slot)); }
    }
    if (!moved) break; // 詰め先が埋まったら、それより後ろも動かさない（順番が入れ替わらないように）
  }
  await moveRefs(env, acct, jan, refMap); // 詰めた写真を見本にしていたら、見本の番号も詰める
  const pts = await syncCount(env, acct, jan);
  const by = userOf(request);
  await logChanges(env, acct, [jan], 'image', by); notifyWebhook(context, data.account, 'image', [jan], by); autoPush(context, data.account, [jan]);
  return json({ ok: true, jan, product_updated_at: pts, images: await listImages(env, url.origin, acct, jan) });
}

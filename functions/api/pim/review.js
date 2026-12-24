// 写真の検品（PC）— 撮った写真に OK / 撮り直し を付ける。撮り直しはスマホの撮影キューに出る
//   GET  /api/pim/review?status=pending|ok|retake|warn|all&maker=&limit=60&offset=0   （warn = 登録時の自動チェックで注意が付いた未検品の写真） → { images:[{jan,slot,url,name,maker,created_by,created_at,review,review_note}], total }
//   POST /api/pim/review { jan, slot, review:'ok'|'retake'|null, note }   … 1枚に付ける
//   POST /api/pim/review { items:[{jan,slot,review,note}] }                … まとめて（最大 200）
//   写真を撮り直す（同じ番号に上げ直す）と review は自動で外れる（images.js）
import { json, cleanJan, imageUrl, nowIso, userOf, logChanges, notifyWebhook, PUSH_PENDING_SQL } from './_lib.js';
import { autoPush } from './_salonpro.js';

export async function onRequestGet({ request, env, data }) {
  const acct = data.account.id;
  const url = new URL(request.url);
  const status = url.searchParams.get('status') || 'pending';
  if (status === 'dup') return dupPhotos(env, acct, url.origin); // 同じ写真が別の商品に
  const maker = (url.searchParams.get('maker') || '').trim().slice(0, 100);
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '60', 10) || 60));
  const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0);
  const where = ['i.account_id=?'], binds = [acct];
  if (status === 'pending') where.push('i.review IS NULL');
  else if (status === 'ok' || status === 'retake') { where.push('i.review=?'); binds.push(status); }
  else if (status === 'warn') where.push('i.quality_warn IS NOT NULL AND i.review IS NULL');
  if (maker) { where.push('p.maker=?'); binds.push(maker); }
  const W = ' FROM pim_images i JOIN pim_products p ON p.account_id=i.account_id AND p.jan=i.jan WHERE ' + where.join(' AND ');
  const total = await env.DB.prepare('SELECT COUNT(*) AS n' + W).bind(...binds).first();
  const rs = await env.DB.prepare(
    'SELECT i.jan, i.slot, i.width, i.height, i.bytes, i.created_by, i.created_at, i.ver, i.review, i.review_note, i.reviewed_by, i.quality_warn, i.original_name, p.name, p.maker, p.brand, p.sku' + W +
    ' ORDER BY i.created_at DESC, i.jan, i.slot LIMIT ? OFFSET ?'
  ).bind(...binds, limit, offset).all();
  const origin = url.origin;
  const images = (rs.results || []).map((r) => Object.assign(r, { url: imageUrl(origin, acct, r.jan, r.slot, r.ver || r.created_at) }));
  return json({ ok: true, total: total ? total.n : 0, limit, offset, images });
}

// 同じ写真（phash が同じ）が 2 つ以上の商品に登録されている組を出す（撮り間違い・貼り間違い）
async function dupPhotos(env, acct, origin) {
  const rs = await env.DB.prepare('SELECT phash, COUNT(DISTINCT jan) AS n FROM pim_images WHERE account_id=? AND phash IS NOT NULL GROUP BY phash HAVING n>=2 ORDER BY n DESC LIMIT 100').bind(acct).all();
  const groups = [];
  for (const g of (rs.results || [])) {
    const r = await env.DB.prepare('SELECT i.jan, i.slot, i.created_by, i.created_at, i.ver, p.name, p.maker, p.sku FROM pim_images i JOIN pim_products p ON p.account_id=i.account_id AND p.jan=i.jan WHERE i.account_id=? AND i.phash=? ORDER BY i.jan, i.slot').bind(acct, g.phash).all();
    groups.push({ phash: g.phash, products: g.n, images: (r.results || []).map((x) => Object.assign(x, { url: imageUrl(origin, acct, x.jan, x.slot, x.ver || x.created_at) })) });
  }
  return json({ ok: true, total: groups.length, groups });
}

export async function onRequestPost(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  const b = await request.json().catch(() => null);
  if (!b || typeof b !== 'object') return json({ ok: false, reason: 'bad_json' }, 400);
  const by = userOf(request);
  const ts = nowIso();
  const items = (Array.isArray(b.items) ? b.items.slice(0, 200) : [b]).filter((x) => x && typeof x === 'object'); // null の行で止まらない
  const stmts = [];
  // 「撮り直し」を付けた・外した商品は、公開できるかどうかが変わる → 商品の updated_at を進めて、EC 側の差分取得（since・ack・変更履歴）に載せる
  //   OK を付けただけの商品は進めない（まとめて OK したときに、同じ写真を EC に送り直させないため）
  const prevRs = await env.DB.prepare("SELECT jan, slot, review FROM pim_images WHERE account_id=? AND review='retake'").bind(acct).all();
  const wasRetake = {}; (prevRs.results || []).forEach((r) => { wasRetake[r.jan + ':' + r.slot] = true; });
  const okOf = [], okJans = new Set(); // OK を付けた商品（写真がすべて OK になったら、自動送信の設定なら SalonPro へ送る。要望 290）
  const flip = new Set(), flipOf = []; // 撮り直しの印が実際に変わった商品だけ（写真が変わっていて印を付けなかった行は数えない。数えると EC に変わっていない商品を伝えていた）
  for (const it of items) {
    const jan = cleanJan(it.jan || ''); const slot = parseInt(it.slot, 10);
    if (!jan || !(slot >= 1 && slot <= 5)) continue;
    const review = it.review === 'ok' || it.review === 'retake' ? it.review : null;
    const flips = !!wasRetake[jan + ':' + slot] !== (review === 'retake');
    const note = String(it.note || '').slice(0, 300);
    // ver（任意）… 画面が見ていた写真の版。その間に消された・並べ替えられた・差し替えられた写真には印を付けない（番号のずれた別の写真に付けない）
    const ver = it.ver ? String(it.ver) : '';
    stmts.push(env.DB.prepare('UPDATE pim_images SET review=?, review_note=?, reviewed_by=?, reviewed_at=? WHERE account_id=? AND jan=? AND slot=?' + (ver ? ' AND COALESCE(ver, created_at)=?' : ''))
      .bind(review, review ? note : null, review ? (by || null) : null, review ? ts : null, acct, jan, slot, ...(ver ? [ver] : [])));
    flipOf.push(flips ? jan : null); okOf.push(review === 'ok' ? jan : null);
  }
  if (!stmts.length) return json({ ok: false, reason: 'no_items' }, 400);
  let updated = 0;
  for (let i = 0; i < stmts.length; i += 50) { const rs = await env.DB.batch(stmts.slice(i, i + 50)); rs.forEach((r, k) => { const n = (r.meta && r.meta.changes) || 0; updated += n; if (n && flipOf[i + k]) flip.add(flipOf[i + k]); if (n && okOf[i + k]) okJans.add(okOf[i + k]); }); }
  const flipped = Array.from(flip);
  if (flipped.length) {
    for (let i = 0; i < flipped.length; i += 90) { const part = flipped.slice(i, i + 90); await env.DB.prepare('UPDATE pim_products SET updated_at=? WHERE account_id=? AND jan IN (' + part.map(() => '?').join(',') + ')').bind(ts, acct, ...part).run(); }
    await logChanges(env, acct, flipped, 'image', by); notifyWebhook(context, data.account, 'image', flipped, by); // 公開できるかが変わったので、連携先にも知らせる
  }
  // OK で写真がすべて OK になり、まだ送っていない（写真が変わった）商品だけ自動で送る（送ったことのある同じ写真を送り直さない）
  let autoN = 0;
  if (okJans.size && data.account.ec_auto) {
    const ok = Array.from(okJans), go = [];
    for (let i = 0; i < ok.length; i += 90) { const part = ok.slice(i, i + 90); const rs = await env.DB.prepare('SELECT p.jan FROM pim_products p WHERE p.account_id=? AND p.jan IN (' + part.map(() => '?').join(',') + ') AND ' + PUSH_PENDING_SQL).bind(acct, ...part).all(); (rs.results || []).forEach((r) => go.push(r.jan)); }
    if (go.length) autoPush(context, data.account, go);
    autoN = go.length;
  }
  const stale = stmts.length - updated;
  return json({ ok: true, updated, stale, auto_push: autoN, message: stale ? stale + ' 枚は写真が変わっていた（他の人が消した・並べ替えた・差し替えた）ため、印を付けませんでした。一覧を読み直しました' : undefined });
}

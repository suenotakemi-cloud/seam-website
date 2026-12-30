// 削除済みの商品（要望 289）。SalonPro の「全件」の連携で SalonPro に無かった商品は、消さずにここへ移してある。
//   GET  /api/pim/deleted?q=&all=1&offset=0&limit=50 → { items:[{ id, jan, name, sku, maker, brand, image_count, reason, deleted_at, deleted_by,
//                                                       restored_at, restored_by, thumb, exists_now }], total }
//        all=1 なら戻したものも出す（ふだんは削除済みのままのものだけ）
//   POST /api/pim/deleted { action:'restore', id } → 商品・写真・在庫の行を戻す
//        同じ JAN の商品がもう登録されていたら、商品の内容は今のまま、写真だけ戻す（今の商品に写真があるときは戻さない）
import { json, userOf, nowIso, imageUrl, imageKey, logChanges, notifyWebhook, copyBackDeleted } from './_lib.js';

const SAFE = /^[a-z][a-z0-9_]*$/;

export async function onRequestGet({ request, env, data }) {
  const acct = data.account.id, url = new URL(request.url), origin = url.origin;
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const all = url.searchParams.get('all') === '1';
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
  const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0);
  const where = ['account_id=?'], binds = [acct];
  if (!all) where.push('restored_at IS NULL');
  if (q) { const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%'; where.push("(jan LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\' OR maker LIKE ? ESCAPE '\\')"); binds.push(like, like, like, like); }
  const W = ' FROM pim_deleted WHERE ' + where.join(' AND ');
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS n' + W).bind(...binds).first();
  const rs = await env.DB.prepare('SELECT id, jan, name, sku, maker, brand, image_count, reason, import_id, deleted_at, deleted_by, restored_at, restored_by, images' + W + ' ORDER BY id DESC LIMIT ? OFFSET ?').bind(...binds, limit, offset).all();
  const rows = rs.results || [];
  const jans = Array.from(new Set(rows.map((r) => r.jan)));
  const exists = new Set();
  if (jans.length) {
    const er = await env.DB.prepare('SELECT jan FROM pim_products WHERE account_id=? AND jan IN (' + jans.map(() => '?').join(',') + ')').bind(acct, ...jans).all();
    (er.results || []).forEach((r) => exists.add(r.jan));
  }
  const items = rows.map((r) => {
    let imgs = []; try { imgs = JSON.parse(r.images || '[]') || []; } catch (e) { imgs = []; }
    const first = imgs.filter((x) => x && x.key)[0];
    let thumb = null;
    if (first) thumb = /^deleted\//.test(first.key) ? origin + '/pim-img/' + first.key : (!r.restored_at && exists.has(r.jan) ? null : imageUrl(origin, acct, r.jan, first.slot, first.ver || first.created_at)); // 同じ JAN で登録し直した商品の写真を、削除済みの写真と取り違えて出さない
    return { id: r.id, jan: r.jan, name: r.name || '', sku: r.sku || '', maker: r.maker || '', brand: r.brand || '', image_count: r.image_count || 0, reason: r.reason || '',
      import_id: r.import_id, deleted_at: r.deleted_at, deleted_by: r.deleted_by || '', restored_at: r.restored_at || null, restored_by: r.restored_by || '', thumb, exists_now: exists.has(r.jan) };
  });
  return json({ ok: true, items, total: (cnt && cnt.n) || 0 });
}

export async function onRequestPost(context) {
  const { request, env, data } = context;
  if (data.readonly) return json({ ok: false, reason: 'readonly' }, 403);
  const acct = data.account.id, by = userOf(request);
  let b; try { b = await request.json(); } catch (e) { return json({ ok: false, reason: 'bad_json' }, 400); }
  if (!b || typeof b !== 'object' || b.action !== 'restore') return json({ ok: false, reason: 'bad_action' }, 400);
  const id = parseInt(b.id, 10) || 0;
  const row = await env.DB.prepare('SELECT * FROM pim_deleted WHERE id=? AND account_id=?').bind(id, acct).first();
  if (!row) return json({ ok: false, reason: 'not_found', message: '削除済みの商品が見つかりません' }, 404);
  if (row.restored_at) return json({ ok: false, reason: 'already', message: 'この商品はもう戻してあります' }, 409);
  let prod = null, imgs = [], stock = [];
  try { prod = JSON.parse(row.product || 'null'); imgs = JSON.parse(row.images || '[]') || []; stock = JSON.parse(row.stock || '[]') || []; } catch (e) { return json({ ok: false, reason: 'broken', message: '記録が読めないため戻せません' }, 500); }
  if (!prod || typeof prod !== 'object') return json({ ok: false, reason: 'broken', message: '記録が読めないため戻せません' }, 500);
  const now = await env.DB.prepare('SELECT jan, image_count FROM pim_products WHERE account_id=? AND jan=?').bind(acct, row.jan).first();
  if (now && now.image_count > 0) return json({ ok: false, reason: 'exists_with_images', message: '同じ JAN の商品が登録し直されていて、写真もあるため戻せません（商品一覧で ' + row.jan + ' を確かめてください）' }, 409);
  const ts = nowIso();
  // 先に「戻した」の印を付けて、2 人が同時に押しても 1 回だけ戻す
  const lock = await env.DB.prepare('UPDATE pim_deleted SET restored_at=?, restored_by=? WHERE id=? AND account_id=? AND restored_at IS NULL').bind(ts, by || null, id, acct).run();
  if (!(lock.meta && lock.meta.changes)) return json({ ok: false, reason: 'already', message: '他の人が先に戻しました' }, 409);
  try {
    const goodImgs = imgs.filter((im) => im && im.slot >= 1 && im.slot <= 5);
    const stmts = [];
    if (!now) {
      const cols = Object.keys(prod).filter((c) => SAFE.test(c) && c !== 'updated_at' && c !== 'updated_by' && c !== 'image_count' && c !== 'claimed_by' && c !== 'claimed_at');
      stmts.push(env.DB.prepare('INSERT INTO pim_products(' + cols.concat(['image_count', 'updated_at', 'updated_by']).join(',') + ') VALUES(' + cols.concat(['image_count', 'updated_at', 'updated_by']).map(() => '?').join(',') + ') ON CONFLICT(account_id, jan) DO NOTHING')
        .bind(...cols.map((c) => (prod[c] == null ? null : prod[c])), 0, ts, by || null));
      for (const st of stock) {
        const sc = Object.keys(st || {}).filter((c) => SAFE.test(c));
        if (sc.length) stmts.push(env.DB.prepare('INSERT INTO pim_stock(' + sc.join(',') + ') SELECT ' + sc.map(() => '?').join(',') + ' WHERE NOT EXISTS (SELECT 1 FROM pim_stock s WHERE s.account_id=? AND s.jan=?)').bind(...sc.map((c) => (st[c] == null ? null : st[c])), acct, row.jan));
      }
    }
    for (const im of goodImgs) {
      const ic = Object.keys(im).filter((c) => SAFE.test(c) && c !== 'thumb_key' && c !== 'key' && c !== 'account_id' && c !== 'jan');
      stmts.push(env.DB.prepare('INSERT OR IGNORE INTO pim_images(account_id, jan, key, ' + ic.join(',') + ') VALUES(?,?,?,' + ic.map(() => '?').join(',') + ')').bind(acct, row.jan, imageKey(acct, row.jan, im.slot), ...ic.map((c) => (im[c] == null ? null : im[c]))));
    }
    stmts.push(env.DB.prepare('UPDATE pim_products SET image_count=(SELECT COUNT(*) FROM pim_images WHERE account_id=?1 AND jan=?2), images_at=CASE WHEN (SELECT COUNT(*) FROM pim_images WHERE account_id=?1 AND jan=?2)>0 THEN ?3 ELSE images_at END, updated_at=?3, updated_by=?4 WHERE account_id=?1 AND jan=?2').bind(acct, row.jan, ts, by || null));
    for (let i = 0; i < stmts.length; i += 45) await env.DB.batch(stmts.slice(i, i + 45));
    if (goodImgs.length) await copyBackDeleted(env, acct, row.jan, null, id);
  } catch (e) {
    await env.DB.prepare('UPDATE pim_deleted SET restored_at=NULL, restored_by=NULL WHERE id=? AND account_id=?').bind(id, acct).run();
    return json({ ok: false, reason: 'restore_failed', message: '戻す途中で止まりました。もう一度「戻す」を押してください（' + String((e && e.message) || e).slice(0, 80) + '）' }, 500);
  }
  await logChanges(env, acct, [row.jan], 'product', by);
  if (imgs.length) await logChanges(env, acct, [row.jan], 'image', by);
  notifyWebhook(context, data.account, 'product', [row.jan], by);
  return json({ ok: true, jan: row.jan, images: imgs.length, product_kept: !!now, message: now ? '商品の内容は今のまま、写真を ' + imgs.length + ' 枚戻しました' : '商品を戻しました（写真 ' + imgs.length + ' 枚）' });
}

// 商品の読み書き（ログイン中のアカウントの分だけ）
//   GET  /api/pim/products?jan=4901234567890          → 1件（画像付き）。未登録なら 200 で {ok:false, reason:'not_found'}
//   GET  /api/pim/products?q=検索語&maker=&noimg=1&limit=50&offset=0 → 一覧
//   PUT  /api/pim/products  body {jan,name,price,..., expected_updated_at?, insert_only?}
//        → 1件を登録/更新（スマホ画面の手入力・新規登録）
//        expected_updated_at … その後に他の人が更新していれば 409 で今の内容を返す（上書き事故の防止）
//        insert_only         … 無いときだけ登録。既にあれば 409 でその内容を返す
//        jan:'auto'          … JAN の無い商品。社内の仮コード（20 で始まる 13 桁・EAN-13 として印刷できる）を振って登録
//   POST /api/pim/products { action:'bulk', jans:[…], set:{maker, brand, category, tax_included, tax_rate, unit} } → 一括変更（PC 商品一覧）
//   DELETE /api/pim/products?jan=                       → 1件削除（画像も消す）
import { READY_SQL, json, cleanJan, janShapeOk, sanitizeProduct, upsertStmt, withImages, loadImages, nowIso, imageKey, SLOT_MAX, userOf, blobDelete, loadDict, applyDict, logChanges, notifyWebhook, allocInternalJan, thumbKey } from './_lib.js';

export async function onRequestGet({ request, env, data }) {
  const acct = data.account.id;
  const url = new URL(request.url);
  const origin = url.origin;
  const jan = cleanJan(url.searchParams.get('jan') || '');
  if (jan) {
    const row = await env.DB.prepare('SELECT * FROM pim_products WHERE account_id=? AND jan=?').bind(acct, jan).first();
    if (!row) return json({ ok: false, reason: 'not_found', jan }); // 「未登録」は正常な答えなので 200
    const imgs = await loadImages(env, acct, [jan]);
    return json({ ok: true, product: withImages(origin, acct, [row], imgs)[0] });
  }
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const maker = (url.searchParams.get('maker') || '').trim().slice(0, 100);
  const noimg = url.searchParams.get('noimg') === '1';
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
  const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0);
  const where = ['p.account_id=?'], binds = [acct];
  const brand = (url.searchParams.get('brand') || '').trim().slice(0, 100);
  if (brand) { where.push('p.brand=?'); binds.push(brand); }
  if (url.searchParams.get('ready') === '1') where.push(READY_SQL); // 公開できる商品だけ
  if (url.searchParams.get('ready') === '0') where.push('NOT ' + READY_SQL); // 公開できない商品だけ
  if (url.searchParams.get('ec') === 'pending') where.push('(p.ec_synced_at IS NULL OR p.ec_synced_at < p.updated_at)'); // EC 未反映
  if (url.searchParams.get('ec') === 'failed') where.push("(p.ec_push_status IS NOT NULL AND p.ec_push_status<>'ok')"); // SalonPro へ送れなかったもの
  if (q) {
    const qd = q.replace(/[^0-9]/g, '');
    if (qd.length >= 6 && qd.length === q.length) { where.push('(p.jan LIKE ? OR p.sku LIKE ?)'); binds.push(qd + '%', '%' + qd + '%'); } // 数字だけの商品コードでも探せる
    else { where.push('(p.name LIKE ? OR p.brand LIKE ? OR p.sku LIKE ? OR p.maker LIKE ?)'); binds.push('%' + q + '%', '%' + q + '%', '%' + q + '%', '%' + q + '%'); }
  }
  if (maker) { where.push('p.maker=?'); binds.push(maker); }
  if (noimg) where.push('p.image_count=0');
  if (url.searchParams.get('nosku') === '1') where.push("(p.sku IS NULL OR p.sku='')"); // 商品コード（EC の突き合わせ用）がまだ無いもの
  const W = ' WHERE ' + where.join(' AND ');
  const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM pim_products p' + W).bind(...binds).first();
  const sort = url.searchParams.get('sort') === 'shelf' ? 'p.maker, p.brand, p.name, p.jan' : 'p.updated_at DESC, p.jan'; // 同じ時刻の商品（一括変更・取り込み）が、ページをめくったときに重複・抜けしないように
  const rs = await env.DB.prepare('SELECT p.*, ' + READY_SQL + ' AS ready FROM pim_products p' + W + ' ORDER BY ' + sort + ' LIMIT ? OFFSET ?').bind(...binds, limit, offset).all();
  const rows = (rs.results || []).map((r) => { const o = Object.assign({}, r); delete o.raw; return o; });
  const imgs = await loadImages(env, acct, rows.map((r) => r.jan));
  const makers = await env.DB.prepare('SELECT maker, COUNT(*) AS n FROM pim_products WHERE account_id=? AND maker<>\'\' GROUP BY maker ORDER BY n DESC LIMIT 100').bind(acct).all();
  const brands = await env.DB.prepare('SELECT brand, maker, COUNT(*) AS n FROM pim_products WHERE account_id=? AND brand<>\'\' GROUP BY brand, maker ORDER BY maker, n DESC LIMIT 300').bind(acct).all();
  return json({ ok: true, total: total ? total.n : 0, limit, offset, products: withImages(origin, acct, rows, imgs), makers: makers.results || [], brands: brands.results || [] });
}

export async function onRequestPut(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ ok: false, reason: 'bad_json' }, 400);
  if (body.jan === 'auto') { body.jan = await allocInternalJan(env, acct); body.insert_only = 1; body.source = body.source || '仮コード'; } // JAN の無い商品
  const jan0 = cleanJan(body.jan);
  if (!jan0 || !janShapeOk(jan0)) return json({ ok: false, reason: 'bad_jan', message: 'JANは13桁または8桁の数字で入力してください' }, 400);
  // 表記の辞書（メーカー・ブランド・カテゴリ）は、この保存で変えた欄にだけ当てる。
  //   変えていない欄まで当てると、SalonPro から届いた表記が、商品名だけ直したつもりの保存で書き換わっていた
  const before = await env.DB.prepare('SELECT maker, brand, category, source FROM pim_products WHERE account_id=? AND jan=?').bind(acct, jan0).first();
  // SalonPro から来た商品は、全角スペースも届いたまま保つ（編集で半角に変わらないように）
  const raw = sanitizeProduct(body, { asIs: !!(before && String(before.source || '').slice(0, 8) === 'SalonPro') });
  if (!raw.source && before && before.source) raw.source = before.source; // 送り元を送らない呼び出しで、送り元（SalonPro の印）を消さない
  const p = applyDict(await loadDict(env, acct), Object.assign({}, raw));
  if (before) for (const k of ['maker', 'brand', 'category']) { if ((before[k] || '') === (raw[k] || '')) p[k] = raw[k]; }
  if (!p.name) return json({ ok: false, reason: 'no_name', message: '商品名は必須です' }, 400);
  const origin = new URL(request.url).origin;
  const by = userOf(request);
  const ts = nowIso();
  const current = () => env.DB.prepare('SELECT * FROM pim_products WHERE account_id=? AND jan=?').bind(acct, p.jan).first();
  const expected = body.expected_updated_at ? String(body.expected_updated_at) : null;
  if (expected) {
    // 楽観ロック: 見ていた時点の updated_at と同じときだけ更新する
    const r = await env.DB.prepare(
      'UPDATE pim_products SET ' + ['name', 'price', 'tax_included', 'tax_rate', 'price_ex', 'price_in', 'retail_price', 'cost_price', 'amount', 'unit', 'maker', 'brand', 'category', 'description', 'sku', 'jan_valid', 'name_key'].map((c) => c + '=?').join(', ') +
      ', updated_at=?, updated_by=? WHERE account_id=? AND jan=? AND updated_at=?'
    ).bind(p.name, p.price, p.tax_included, p.tax_rate, p.price_ex, p.price_in, p.retail_price, p.cost_price, p.amount, p.unit, p.maker, p.brand, p.category, p.description, p.sku, p.jan_valid, p.name_key, ts, by || null, acct, p.jan, expected).run();
    if (!(r.meta && r.meta.changes)) {
      const cur = await current();
      if (cur) {
        const imgs0 = await loadImages(env, acct, [p.jan]);
        return json({ ok: false, reason: 'conflict', message: (cur.updated_by ? cur.updated_by + ' さんが' : '他の人が') + '先に更新しました。最新の内容を表示します', product: withImages(origin, acct, [cur], imgs0)[0] }, 409);
      }
      await upsertStmt(env, acct, p, null, ts, by, 'upsert').run(); // 消されていたら作り直す
    }
  } else if (body.insert_only) {
    const r = await upsertStmt(env, acct, p, null, ts, by, 'insert_only').run();
    if (!(r.meta && r.meta.changes)) {
      const cur = await current();
      if (cur) {
        const imgs0 = await loadImages(env, acct, [p.jan]);
        return json({ ok: false, reason: 'exists', message: 'この JAN は' + (cur.updated_by ? cur.updated_by + ' さんが' : '他の人が') + '先に登録しました。その内容を表示します', product: withImages(origin, acct, [cur], imgs0)[0] }, 409);
      }
      await upsertStmt(env, acct, p, null, ts, by, 'upsert').run(); // その一瞬で消されていた → 入れ直す
    }
  } else await upsertStmt(env, acct, p, null, ts, by, 'upsert').run();
  const row = await current();
  const imgs = await loadImages(env, acct, [p.jan]);
  await logChanges(env, acct, [p.jan], 'product', by); notifyWebhook(context, data.account, 'product', [p.jan], by);
  return json({ ok: true, product: withImages(origin, acct, [row], imgs)[0] });
}

// 一括変更（PC の商品一覧でチェックした商品に、メーカー・ブランド・カテゴリ・税区分をまとめて）
const BULK_FIELDS = { maker: 'str', brand: 'str', category: 'str', unit: 'str', tax_included: 'bool', tax_rate: 'int' };
export async function onRequestPost(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  const b = await request.json().catch(() => null);
  if (!b || b.action !== 'bulk') return json({ ok: false, reason: 'bad_action' }, 400);
  const jans = Array.from(new Set((Array.isArray(b.jans) ? b.jans : []).map(cleanJan).filter(janShapeOk))).slice(0, 2000);
  const set = b.set && typeof b.set === 'object' ? b.set : {};
  const sets = [], vals = [];
  const dict = await loadDict(env, acct);
  Object.keys(BULK_FIELDS).forEach((f) => {
    if (!(f in set)) return;
    let v = set[f];
    if (BULK_FIELDS[f] === 'str') { v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 200); v = applyDict(dict, { [f]: v })[f]; }
    else if (BULK_FIELDS[f] === 'bool') v = v ? 1 : 0;
    else { v = parseInt(v, 10); if (!(v >= 0 && v <= 30)) return; }
    sets.push(f + '=?'); vals.push(v);
  });
  if (!jans.length || !sets.length) return json({ ok: false, reason: 'nothing', message: '対象の商品と変更する項目を選んでください' }, 400);
  // 税区分・税率を変えたら税抜/税込を計算し直す（price は「入力された価格」のまま）
  const recompute = ('tax_included' in set) || ('tax_rate' in set);
  const ts = nowIso(), by = userOf(request);
  let changed = 0; const hit = [];
  for (let i = 0; i < jans.length; i += 50) {
    const chunk = jans.slice(i, i + 50);
    const res = await env.DB.batch(chunk.map((j) => env.DB.prepare('UPDATE pim_products SET ' + sets.join(', ') + ', updated_at=?, updated_by=? WHERE account_id=? AND jan=?').bind(...vals, ts, by || null, acct, j)));
    res.forEach((r, k) => { const c = (r.meta && r.meta.changes) || 0; changed += c; if (c) hit.push(chunk[k]); });
    if (recompute) {
      await env.DB.batch(chunk.map((j) => env.DB.prepare(
        'UPDATE pim_products SET price_ex = CASE WHEN price IS NULL THEN price_ex WHEN tax_included=1 THEN CAST(ROUND(price * 100.0 / (100 + tax_rate)) AS INTEGER) ELSE price END, ' +
        'price_in = CASE WHEN price IS NULL THEN price_in WHEN tax_included=1 THEN price ELSE CAST(price * (100 + tax_rate) / 100 AS INTEGER) END WHERE account_id=? AND jan=?').bind(acct, j)));
    }
  }
  // 実際にあった商品だけを記録・通知（無い JAN を「変わった」と EC へ知らせない）
  await logChanges(env, acct, hit, 'product', by); notifyWebhook(context, data.account, 'product', hit, by);
  return json({ ok: true, changed });
}

export async function onRequestDelete(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  const jan = cleanJan(new URL(request.url).searchParams.get('jan') || '');
  if (!jan) return json({ ok: false, reason: 'no_jan' }, 400);
  const exists = await env.DB.prepare('SELECT 1 AS x FROM pim_products WHERE account_id=? AND jan=?').bind(acct, jan).first();
  if (!exists) return json({ ok: false, reason: 'not_found', message: 'この商品はもうありません（他の人が消しました）' }, 404); // 無い商品の「消した」を EC へ知らせない
  for (let s = 1; s <= SLOT_MAX; s++) { await blobDelete(env, imageKey(acct, jan, s)); await blobDelete(env, thumbKey(acct, jan, s)); } // 無ければ無いでよい
  await env.DB.batch([
    env.DB.prepare('DELETE FROM pim_images WHERE account_id=? AND jan=?').bind(acct, jan),
    env.DB.prepare('DELETE FROM pim_products WHERE account_id=? AND jan=?').bind(acct, jan),
    env.DB.prepare('DELETE FROM pim_stock WHERE account_id=? AND jan=?').bind(acct, jan), // 倉庫の在庫の行も（次の在庫 CSV までの間に、消した商品の在庫が残らないように）
  ]);
  // その商品の写真を見本にしていたら外す（消えた写真を指したまま残さない）
  try { await env.DB.prepare('DELETE FROM pim_refs WHERE account_id=? AND jan=?').bind(acct, jan).run(); } catch (e) { /* 表が無い古い DB */ }
  const by = userOf(request);
  await logChanges(env, acct, [jan], 'delete', by); notifyWebhook(context, data.account, 'delete', [jan], by);
  return json({ ok: true, jan });
}

// 表記の辞書 — メーカー・ブランド・カテゴリの揃え（「㈱アリミノ」「アリミノ株式会社」→「アリミノ」）
//   GET  /api/pim/dict                      → { rows:[{id,kind,src,dst}], candidates:{maker:[{v,n}], brand:[...]} }
//   POST /api/pim/dict { action:'set', kind, src, dst }        … 追加／変更（同じ src は上書き）
//                     { action:'delete', id }
//                     { action:'bulk', rows:[{kind,src,dst}] } … まとめて（CSV 貼り付け用・最大 500）
//                     { action:'apply' }                       … 登録済みの商品に辞書を当て直す → { changed }
//   取り込み・スマホ編集の保存時にも自動で当たる（_lib.js applyDict）
import { json, nowIso, userOf, loadDict, applyDict, logChanges, notifyWebhook } from './_lib.js';

const KINDS = ['maker', 'brand', 'category'];
const clean = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200);

export async function onRequestGet({ env, data }) {
  const acct = data.account.id;
  const rs = await env.DB.prepare('SELECT id, kind, src, dst, created_by FROM pim_dict WHERE account_id=? ORDER BY kind, src').bind(acct).all();
  const cand = {};
  for (const k of ['maker', 'brand']) {
    const c = await env.DB.prepare('SELECT ' + k + ' AS v, COUNT(*) AS n FROM pim_products WHERE account_id=? AND ' + k + '<>\'\' GROUP BY ' + k + ' ORDER BY n DESC LIMIT 200').bind(acct).all();
    cand[k] = c.results || [];
  }
  const cc = await env.DB.prepare('SELECT category AS v, COUNT(*) AS n FROM pim_products WHERE account_id=? AND category<>\'\' GROUP BY category ORDER BY n DESC LIMIT 300').bind(acct).all();
  cand.category = cc.results || [];
  return json({ ok: true, rows: rs.results || [], candidates: cand });
}

export async function onRequestPost(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  if (data.readonly) return json({ ok: false, reason: 'readonly' }, 403);
  const b = await request.json().catch(() => null);
  if (!b || typeof b !== 'object') return json({ ok: false, reason: 'bad_json' }, 400);
  const by = userOf(request), ts = nowIso();
  const action = String(b.action || '');
  const upsert = (kind, src, dst) => env.DB.prepare('INSERT INTO pim_dict(account_id, kind, src, dst, created_at, created_by) VALUES(?,?,?,?,?,?) ON CONFLICT(account_id, kind, src) DO UPDATE SET dst=excluded.dst, created_at=excluded.created_at, created_by=excluded.created_by').bind(acct, kind, src, dst, ts, by || null);

  if (action === 'suggest') { // 表記ゆれの候補: メーカー・ブランド・カテゴリの値を「揺れを無視した同じ形」でまとめ、複数の書き方があるものを出す
    const norm = (v) => String(v || '').normalize('NFKC').toLowerCase().replace(/株式会社|有限会社|合同会社|\(株\)|㈱|co\.?,?\s*ltd\.?|inc\.?/g, '').replace(/[\s\u3000・･\-–—_()（）\[\]【】／/.,、。'"“”]/g, '');
    const out = [];
    for (const kind of ['maker', 'brand', 'category']) {
      const rs = await env.DB.prepare('SELECT ' + kind + ' AS v, COUNT(*) AS n FROM pim_products WHERE account_id=? AND ' + kind + ' IS NOT NULL AND ' + kind + '<>\'\' GROUP BY ' + kind).bind(acct).all();
      const groups = {};
      for (const r of (rs.results || [])) {
        const parts = kind === 'category' ? String(r.v).split(' > ') : [String(r.v)];
        for (const part of parts) { const k = norm(part); if (!k) continue; (groups[k] = groups[k] || {})[part] = (groups[k][part] || 0) + r.n; }
      }
      Object.keys(groups).forEach((k) => {
        const vs = Object.keys(groups[k]); if (vs.length < 2) return;
        vs.sort((a, b) => groups[k][b] - groups[k][a]);
        const dst = vs[0];
        vs.slice(1).forEach((src) => out.push({ kind, src, dst, n_src: groups[k][src], n_dst: groups[k][dst] }));
      });
    }
    out.sort((a, b) => b.n_src - a.n_src);
    return json({ ok: true, suggestions: out.slice(0, 300) });
  }
  if (action === 'set' || action === 'bulk') {
    const rows = (action === 'bulk' ? (Array.isArray(b.rows) ? b.rows : []) : [b]).slice(0, 500).filter((r) => r && typeof r === 'object')
      .map((r) => ({ kind: String(r.kind || ''), src: clean(r.src), dst: clean(r.dst) }))
      .filter((r) => KINDS.indexOf(r.kind) >= 0 && r.src && r.dst && r.src !== r.dst);
    if (!rows.length) return json({ ok: false, reason: 'no_rows', message: '種類（メーカー/ブランド/カテゴリ）・届く表記・揃える表記 を入れてください（同じ表記どうしは登録できません）' }, 400);
    // 輪になる登録（A→B があるのに B→A を足す など）は受け付けない
    const cur = await env.DB.prepare('SELECT kind, src, dst FROM pim_dict WHERE account_id=?').bind(acct).all();
    const m = {}; KINDS.forEach((k) => { m[k] = {}; });
    (cur.results || []).forEach((r) => { if (m[r.kind]) m[r.kind][r.src] = r.dst; });
    rows.forEach((r) => { m[r.kind][r.src] = r.dst; });
    for (const r of rows) {
      let v = r.dst; const seen = new Set([r.src]);
      for (let i = 0; i < 50 && Object.prototype.hasOwnProperty.call(m[r.kind], v); i++) {
        if (seen.has(v)) return json({ ok: false, reason: 'loop', message: '「' + r.src + '」→「' + r.dst + '」を入れると、表記の置きかえが輪になります（' + Array.from(seen).concat([v]).join(' → ') + '）。どちらかの登録を消してください' }, 400);
        seen.add(v); v = m[r.kind][v];
      }
    }
    for (let i = 0; i < rows.length; i += 50) await env.DB.batch(rows.slice(i, i + 50).map((r) => upsert(r.kind, r.src, r.dst)));
    return json({ ok: true, saved: rows.length });
  }
  if (action === 'delete') {
    const id = parseInt(b.id, 10);
    await env.DB.prepare('DELETE FROM pim_dict WHERE id=? AND account_id=?').bind(id, acct).run();
    return json({ ok: true });
  }
  if (action === 'apply') {
    // SalonPro（商品マスタの親）から来た商品は書き換えない。親の表記をそのまま保つ約束（要望-263）で、
    //   当てても次の連携で戻り、「直したのに変わる」を繰り返すため
    const NOT_SP = ' AND substr(IFNULL(source,\'\'),1,8)<>\'SalonPro\''; // 大文字・小文字を区別する（LIKE は区別せず「salonpro…」のファイル名まで外していた）
    const dict = await loadDict(env, acct);
    if (dict.empty) return json({ ok: true, changed: 0 });
    let changed = 0; const touched = [];
    // 実際に商品にある値だけを当てる（辞書が大きくても問い合わせの回数が増えないように）。UPDATE … RETURNING で変えた JAN を拾い、50 文ずつまとめて送る
    const work = [];
    for (const k of ['maker', 'brand']) {
      const vals = await env.DB.prepare('SELECT DISTINCT ' + k + ' AS v FROM pim_products WHERE account_id=? AND ' + k + '<>\'\'' + NOT_SP).bind(acct).all();
      for (const row of (vals.results || [])) { const to = Object.prototype.hasOwnProperty.call(dict[k], row.v) ? dict[k][row.v] : null; if (typeof to === 'string' && to !== row.v) work.push([k, row.v, to]); }
    }
    if (Object.keys(dict.category).length) {
      const cats = await env.DB.prepare('SELECT DISTINCT category AS v FROM pim_products WHERE account_id=? AND category<>\'\'' + NOT_SP).bind(acct).all();
      for (const row of (cats.results || [])) { const to = applyDict(dict, { category: row.v }).category; if (to !== row.v) work.push(['category', row.v, to]); }
    }
    for (let i = 0; i < work.length; i += 50) {
      const rs = await env.DB.batch(work.slice(i, i + 50).map(([k, src, to]) => env.DB.prepare('UPDATE pim_products SET ' + k + '=?, updated_at=?, updated_by=? WHERE account_id=? AND ' + k + '=?' + NOT_SP + ' RETURNING jan').bind(to, ts, by || null, acct, src)));
      rs.forEach((r) => { const js = (r.results || []).map((x) => x.jan); changed += js.length; touched.push(...js); });
    }
    await logChanges(env, acct, touched, 'product', by); notifyWebhook(context, data.account, 'product', touched, by);
    return json({ ok: true, changed: new Set(touched).size }); // メーカーとブランドの両方を直した商品も 1 件と数える
  }
  return json({ ok: false, reason: 'bad_action' }, 400);
}

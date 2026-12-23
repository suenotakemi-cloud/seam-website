// 注意（JAN重複など）の一覧と解決（ログイン中のアカウントの分だけ）
//   GET  /api/pim/issues?status=open            → { issues:[...] }（existing/incoming は JSON 展開済み）
//   POST /api/pim/issues { id, resolution, index }
//        resolution = keep_existing … 登録済みを残す（届いた方は捨てる）
//                     keep_incoming … 届いた方で上書き（dup_db）
//                     keep_index    … 同一ファイル内の何番目を採用するか（dup_file・index=0..）
//                     dismiss       … 何もせず閉じる
//   2人が同時に同じ注意を押しても、先に「解決済み」へ切り替えた1人だけが保存に進む（後の人は 409）
import { snapJson } from './import.js';
import { json, sanitizeProduct, upsertStmt, nowIso, janShapeOk, userOf, loadDict, applyDict, logChanges, notifyWebhook } from './_lib.js';

function parse(r) {
  const o = Object.assign({}, r);
  try { o.existing = r.existing ? JSON.parse(r.existing) : null; } catch (e) { o.existing = null; }
  try { o.incoming = r.incoming ? JSON.parse(r.incoming) : null; } catch (e) { o.incoming = null; }
  return o;
}

export async function onRequestGet({ request, env, data }) {
  const acct = data.account.id;
  const url = new URL(request.url);
  const status = url.searchParams.get('status') === 'resolved' ? 'resolved' : (url.searchParams.get('status') === 'all' ? null : 'open');
  const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') || '200', 10) || 200));
  const rs = status
    ? await env.DB.prepare('SELECT * FROM pim_issues WHERE account_id=? AND status=? ORDER BY id DESC LIMIT ?').bind(acct, status, limit).all()
    : await env.DB.prepare('SELECT * FROM pim_issues WHERE account_id=? ORDER BY id DESC LIMIT ?').bind(acct, limit).all();
  const open = await env.DB.prepare('SELECT COUNT(*) AS n FROM pim_issues WHERE account_id=? AND status=\'open\'').bind(acct).first();
  return json({ ok: true, open: open ? open.n : 0, issues: (rs.results || []).map(parse) });
}

export async function onRequestPost(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  const b = await request.json().catch(() => null);
  if (!b || typeof b !== 'object') return json({ ok: false, reason: 'bad_json' }, 400);
  const id = parseInt(b.id, 10);
  if (!id) return json({ ok: false, reason: 'no_id' }, 400);
  const row = await env.DB.prepare('SELECT * FROM pim_issues WHERE id=? AND account_id=?').bind(id, acct).first();
  if (!row) return json({ ok: false, reason: 'not_found' }, 404);
  const is = parse(row);
  const resolution = String(b.resolution || '');
  const ts = nowIso();
  const by = userOf(request);
  if (row.status !== 'open') return json({ ok: false, reason: 'already_resolved', message: 'この注意は' + (row.resolved_by ? row.resolved_by + ' さんが' : '他の人が') + '先に処理しました（' + (row.resolution || '') + '）', issue: is }, 409);
  const res = resolution === 'keep_index' ? 'keep_index:' + (parseInt(b.index, 10) || 0) : resolution;
  if (['keep_incoming', 'keep_index', 'keep_existing', 'dismiss'].indexOf(resolution) < 0) return json({ ok: false, reason: 'bad_resolution' }, 400);
  // 注意の種類に合う選び方だけ受ける（ファイル内の重複は「この行を採用」、登録済みとの重複は「届いた方で上書き」）
  if ((resolution === 'keep_index' && row.kind !== 'dup_file') || (resolution === 'keep_incoming' && row.kind !== 'dup_db')) return json({ ok: false, reason: 'bad_resolution', message: 'この注意ではその選び方はできません' }, 400);
  const lock = await env.DB.prepare('UPDATE pim_issues SET status=\'resolved\', resolution=?, resolved_at=?, resolved_by=? WHERE id=? AND status=\'open\'').bind(res, ts, by || null, id).run();
  if (!(lock.meta && lock.meta.changes)) return json({ ok: false, reason: 'already_resolved', message: '他の人が先に処理しました' }, 409);

  let saved = null;
  const reopen = () => env.DB.prepare('UPDATE pim_issues SET status=\'open\', resolution=NULL, resolved_at=NULL, resolved_by=NULL WHERE id=?').bind(id).run();
  try {
  if (resolution === 'keep_incoming' || resolution === 'keep_index') {
    let cand = null;
    if (Array.isArray(is.incoming)) cand = is.incoming[resolution === 'keep_index' ? (parseInt(b.index, 10) || 0) : 0] || null;
    else cand = is.incoming;
    const p = cand ? (cand._mode === 'merge' ? sanitizeProduct(cand, { asIs: true }) : applyDict(await loadDict(env, acct), sanitizeProduct(cand))) : null; // SalonPro（親）からの分は辞書を当てない
    // 元のファイルの行（raw）も一緒に残す（元の形の書き出しで、この商品だけ列が空になっていた）
    if (p && cand) { if (typeof cand.raw === 'string' && cand.raw) p.raw = cand.raw; else if (cand._raw && typeof cand._raw === 'object') { try { p.raw = JSON.stringify(cand._raw); } catch (e) { /* */ } } }
    if (!p || !p.jan || !janShapeOk(p.jan) || !p.name || (row.jan && p.jan !== row.jan)) {
      await env.DB.prepare('UPDATE pim_issues SET status=\'open\', resolution=NULL, resolved_at=NULL, resolved_by=NULL WHERE id=?').bind(id).run(); // ロックを戻す
      return json({ ok: false, reason: 'bad_candidate', message: 'JANか商品名が不正なため登録できません' }, 400);
    }
    // 注意を作ったあとに、登録済みの商品が直されていたら（スマホ・PC の編集、別の取り込み）、古い比較のまま上書きしない。
    //   今の内容で注意を作り直して開き直し、もう一度選んでもらう
    const nowRow = await env.DB.prepare('SELECT * FROM pim_products WHERE account_id=? AND jan=?').bind(acct, p.jan).first();
    let seenAt = is.existing && is.existing.updated_at ? is.existing.updated_at : null;
    if (!seenAt && row.existing) { const m = /"updated_at":"([^"]+)"/.exec(row.existing); if (m) seenAt = m[1]; } // 前の版で途中まで切れて残った写し
    // ファイル内の重複は登録済みの写しを持たない。注意を作った時刻より後に直されていなければ、そのまま進める
    //   （以前は、JAN が登録済みだと 1 回目は必ず「直されています」で止まっていた）
    if (!seenAt && !row.existing && row.kind === 'dup_file' && nowRow && !(row.ts && String(nowRow.updated_at || '') > String(row.ts))) seenAt = nowRow.updated_at;
    if ((nowRow ? nowRow.updated_at : null) !== seenAt) {
      await env.DB.prepare('UPDATE pim_issues SET status=\'open\', resolution=NULL, resolved_at=NULL, resolved_by=NULL, existing=? WHERE id=?').bind(nowRow ? snapJson(nowRow) : null, id).run();
      return json({ ok: false, reason: 'changed', message: '登録済みの商品が' + (nowRow && nowRow.updated_by ? nowRow.updated_by + ' さんによって' : '') + 'この注意のあとに' + (nowRow ? '直されています' : '消されています') + (row.kind === 'dup_file' ? '。商品一覧で今の内容を確かめてから、もう一度選んでください' : '。今の内容に入れ替えたので、見比べてからもう一度選んでください'), issue: parse(Object.assign({}, row, { existing: nowRow ? JSON.stringify(nowRow) : null })) }, 409);
    }
    // 見比べた時点のままのときだけ書く（見比べてから書くまでの間に入ったスマホ・PC の修正を、黙って上書きしない）
    const w = await upsertStmt(env, acct, p, row.import_id, ts, by, cand && cand._mode === 'merge' ? 'merge' : 'upsert', nowRow ? nowRow.updated_at : null).run(); // SalonPro からの分は、空の欄で今の値を消さない
    if (!(w.meta && w.meta.changes)) {
      const again = await env.DB.prepare('SELECT * FROM pim_products WHERE account_id=? AND jan=?').bind(acct, p.jan).first();
      await env.DB.prepare('UPDATE pim_issues SET status=\'open\', resolution=NULL, resolved_at=NULL, resolved_by=NULL, existing=? WHERE id=?').bind(again ? snapJson(again) : null, id).run();
      return json({ ok: false, reason: 'changed', message: '登録済みの商品が' + (again && again.updated_by ? again.updated_by + ' さんによって' : '') + 'たった今直されました。今の内容に入れ替えたので、見比べてからもう一度選んでください', issue: parse(Object.assign({}, row, { existing: again ? JSON.stringify(again) : null })) }, 409);
    }
    saved = p.jan;
    await logChanges(env, acct, [p.jan], 'product', by); notifyWebhook(context, data.account, 'product', [p.jan], by);
  }
  } catch (e) {
    // 途中で止まったら注意を開き直す（「処理済み」のまま商品が変わらず、選んだことが消えていた）
    if (!saved) { try { await reopen(); } catch (e2) { /* */ } }
    return json({ ok: false, reason: 'failed', message: '保存の途中で止まりました。もう一度選んでください（' + String((e && e.message) || e).slice(0, 80) + '）' }, 500);
  }
  return json({ ok: true, id, resolution: res, saved });
}

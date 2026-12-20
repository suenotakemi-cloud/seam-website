// SalonPro の商品マスタを取り込む（要望-20261204-263: SalonPro を商品マスタの親にする。「連携」ボタンを押したときだけ）
//   GET  /api/pim/master                         → { has_key, last_synced }（前回の連携で受け取った更新日時のいちばん新しい値）
//   POST /api/pim/master { action:'fetch', since?, cursor? } → { csv, cursor, page_size }（1 ページずつ。続きは画面が cursor を付けて呼ぶ）
//        SalonPro の GET /api/v1/products（既定 CSV・管理画面の商品 CSV と同じ列＋「商品ID」「状態」「更新日時」）を呼んで、
//        CSV の本文をそのまま返す。取り込み（列合わせ・確認・保存）はいつもの PC の取り込み画面で行う（中身を確かめてから入れられる）。
//        since … updated_since（そのあとに変わった商品だけ）。省略すると全件（SalonPro 側で削除した商品は入らない）
//        件数が多いと SalonPro が分けて返す（limit・cursor）。続きの印は応答のヘッダ（X-Next-Cursor など・Link: rel=next）から拾う
//   POST /api/pim/master { action:'done', synced_at } → 保存まで済んだら、受け取った更新日時のいちばん新しい値を覚える（次の差分の起点）
//   キーは SalonPro へ写真を送るのと同じ pim_accounts.ec_key（SalonPro で「商品画像の登録」と「商品マスタの読み取り」の両方を持つキーを発行して貼る）
import { json, nowIso } from './_lib.js';
import { ecBase, ecKeyOk } from './_salonpro.js';

const PAGE = 5000; // 1 回に頼む件数（SalonPro の上限）

export async function onRequestGet({ env, data }) {
  if (data.readonly) return json({ ok: false, reason: 'readonly' }, 403);
  const a = await env.DB.prepare('SELECT ec_key, ec_url, master_synced_at FROM pim_accounts WHERE id=?').bind(data.account.id).first();
  return json({ ok: true, has_key: !!(a && ecKeyOk(a.ec_key)), last_synced: (a && a.master_synced_at) || null });
}

function nextCursor(r) {
  for (const h of ['x-next-cursor', 'next-cursor', 'x-cursor', 'x-next-page-cursor']) { const v = r.headers.get(h); if (v) return v; }
  const link = r.headers.get('link') || '';
  const m = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(link);
  if (m) { try { const c = new URL(m[1], 'https://x').searchParams.get('cursor'); if (c) return c; } catch (e) { /* */ } }
  return '';
}
function problem(status, text) {
  let msg = '';
  try { const j = JSON.parse(text); msg = (j && j.error && (j.error.message || j.error.code)) || (j && (j.message || j.reason)) || ''; } catch (e) { /* */ }
  if (status === 401) return 'SalonPro のキーが使えません（失効・貼り間違い）。設定タブの SalonPro のキーを貼り直してください';
  if (status === 403) return 'このキーには「商品マスタの読み取り」がありません。SalonPro の管理画面「サイト設定」→「外部連携（APIキー）」で、用途に「商品画像の登録」と「商品マスタの読み取り」の両方を選んでキーを発行し、設定タブの SalonPro のキーに貼り直してください';
  if (status === 404) return 'SalonPro に商品マスタの API が見つかりません（設定タブの SalonPro の URL を確かめてください）';
  if (status === 429) return 'SalonPro への問い合わせが多すぎます。1 分ほど待ってからもう一度押してください';
  return 'SalonPro から商品マスタを受け取れませんでした（HTTP ' + status + (msg ? '・' + String(msg).slice(0, 120) : '') + '）';
}

export async function onRequestPost({ request, env, data }) {
  if (data.readonly) return json({ ok: false, reason: 'readonly', message: '連携キーでは取り込めません' }, 403);
  const b = await request.json().catch(() => null);
  if (!b || typeof b !== 'object') return json({ ok: false, reason: 'bad_json' }, 400);
  const acct = data.account.id;
  const a = await env.DB.prepare('SELECT * FROM pim_accounts WHERE id=?').bind(acct).first();

  if (b.action === 'done') {
    // 起点（次の「前回からの差分」の updated_since）。画面が「保存できた行だけ」から選んで送る（保存できなかった行より前まで）。
    //   比べるのは画面（日付として比べる）。ここでは受け取った値をそのまま覚える（全件で取り込み直したときに、先に進みすぎた起点を戻せるように）
    const at = String(b.synced_at || '').trim().slice(0, 40);
    if (!at) return json({ ok: false, reason: 'no_time' }, 400);
    await env.DB.prepare('UPDATE pim_accounts SET master_synced_at=? WHERE id=?').bind(at, acct).run();
    return json({ ok: true, last_synced: at });
  }
  if (b.action !== 'fetch') return json({ ok: false, reason: 'bad_action' }, 400);
  if (!a || !ecKeyOk(a.ec_key)) return json({ ok: false, reason: 'no_key', message: '先に「設定」タブで SalonPro のキーを保存してください（「商品マスタの読み取り」を持つキー）' }, 400);
  const since = String(b.since || '').trim().slice(0, 40);
  const cursor = String(b.cursor || '').trim().slice(0, 500);
  // 1 回の呼び出しで 1 ページだけ取って返す（続きは画面が cursor を付けて呼ぶ）。1.9 万件をまとめて 1 回で持つと、Worker のメモリ・時間を食うため
  const q = new URLSearchParams({ format: 'csv', limit: String(PAGE) });
  if (since) q.set('updated_since', since);
  if (cursor) q.set('cursor', cursor);
  let r;
  try {
    const opt = { headers: { authorization: 'Bearer ' + a.ec_key, accept: 'text/csv, application/json' } };
    if (AbortSignal.timeout) opt.signal = AbortSignal.timeout(25000);
    r = await fetch(ecBase(a) + '/api/v1/products?' + q.toString(), opt);
  } catch (e) { return json({ ok: false, reason: 'unreachable', message: 'SalonPro につながりませんでした（' + String((e && e.message) || e).slice(0, 80) + '）。少し待ってからもう一度押してください' }, 502); }
  const text = await r.text();
  if (!r.ok) return json({ ok: false, reason: 'http_' + r.status, status: r.status, message: problem(r.status, text) }, 502);
  const body = text.replace(/^\uFEFF/, '');
  // ログイン・メンテナンスの画面など HTML が 200 で返ってきたときも止める（取り込みの画面に渡すと、0 件や崩れた行で「終わった」ことになり、差分の起点も進んでいた）
  if (/^\s*</.test(body) || /text\/html/i.test(r.headers.get('content-type') || '')) return json({ ok: false, reason: 'not_csv', message: 'SalonPro から CSV ではなく Web ページが返ってきました（メンテナンス中か、設定の URL が違う可能性があります）。少し待ってからもう一度押すか、設定の URL を確かめてください' }, 502);
  if (/^\s*[{[]/.test(body)) return json({ ok: false, reason: 'not_csv', message: 'SalonPro から CSV ではない形で返ってきました。杉本さんに API の形を確かめてください' }, 502); // 形が変わった。黙って取り込まない
  return json({ ok: true, csv: body, cursor: nextCursor(r) || null, page_size: PAGE, since: since || null });
}

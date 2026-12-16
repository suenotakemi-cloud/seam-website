// SalonPro の商品マスタを取り込む（要望-20261204-263: SalonPro を商品マスタの親にする。「連携」ボタンを押したときだけ）
//   GET  /api/pim/master                         → { has_key, last_synced }（前回の連携で受け取った更新日時のいちばん新しい値）
//   POST /api/pim/master { action:'fetch', since? } → { csv, rows, pages }
//        SalonPro の GET /api/v1/products（既定 CSV・管理画面の商品 CSV と同じ列＋「商品ID」「状態」「更新日時」）を呼んで、
//        CSV の本文をそのまま返す。取り込み（列合わせ・確認・保存）はいつもの PC の取り込み画面で行う（中身を確かめてから入れられる）。
//        since … updated_since（そのあとに変わった商品だけ）。省略すると全件（SalonPro 側で削除した商品は入らない）
//        件数が多いと SalonPro が分けて返す（limit・cursor）。続きの印は応答のヘッダ（X-Next-Cursor など・Link: rel=next）から拾う
//   POST /api/pim/master { action:'done', synced_at } → 保存まで済んだら、受け取った更新日時のいちばん新しい値を覚える（次の差分の起点）
//   キーは SalonPro へ写真を送るのと同じ pim_accounts.ec_key（SalonPro で「商品画像の登録」と「商品マスタの読み取り」の両方を持つキーを発行して貼る）
import { json, nowIso } from './_lib.js';
import { ecBase, ecKeyOk } from './_salonpro.js';

const PAGE = 5000, MAX_PAGES = 20; // 5000 件 × 20 回 = 10 万件まで（今は約 1.9 万件）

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
    const at = String(b.synced_at || '').trim().slice(0, 40);
    if (!at) return json({ ok: false, reason: 'no_time' }, 400);
    // 前より古い値では戻さない（差分の起点が戻ると、同じ商品を取り直すだけで害は無いが、無駄に多くなる）
    await env.DB.prepare('UPDATE pim_accounts SET master_synced_at=? WHERE id=? AND (master_synced_at IS NULL OR master_synced_at<?)').bind(at, acct, at).run();
    return json({ ok: true, last_synced: at });
  }
  if (b.action !== 'fetch') return json({ ok: false, reason: 'bad_action' }, 400);
  if (!a || !ecKeyOk(a.ec_key)) return json({ ok: false, reason: 'no_key', message: '先に「設定」タブで SalonPro のキーを保存してください（「商品マスタの読み取り」を持つキー）' }, 400);
  const since = String(b.since || '').trim().slice(0, 40);
  let cursor = '', csv = '', rows = 0, pages = 0;
  for (; pages < MAX_PAGES; pages++) {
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
    let body = text.replace(/^﻿/, '');
    let n = 0;
    if (/^\s*[{[]/.test(body)) { // CSV を頼んだのに JSON が返った（形が変わった）。黙って取り込まない
      return json({ ok: false, reason: 'not_csv', message: 'SalonPro から CSV ではない形で返ってきました。杉本さんに API の形を確かめてください' }, 502);
    }
    const lines = body.split(/\r?\n/);
    n = Math.max(0, lines.filter((l) => l.trim()).length - 1); // 見出しを除いたおおよその行数（セルの中の改行は数え過ぎになるが、続きの判定にしか使わない）
    if (!csv) csv = body; else { const nl = body.search(/\r?\n/); if (nl >= 0) csv += (csv.endsWith('\n') ? '' : '\n') + body.slice(nl).replace(/^\r?\n/, ''); } // 2 ページ目からは見出しの行を外してつなぐ
    rows += n;
    cursor = nextCursor(r);
    if (!cursor) {
      if (n >= PAGE) return json({ ok: false, reason: 'no_cursor', message: 'SalonPro から ' + PAGE + ' 件ちょうどが返り、続きの取り方が分かりませんでした（全件を受け取れていない可能性があるので、取り込みを止めました）。杉本さんに続きの取り方（cursor の返し方）を確かめてください' }, 502);
      break;
    }
  }
  if (cursor) return json({ ok: false, reason: 'too_many', message: '商品が多すぎて一度に受け取れませんでした（' + rows + ' 件まで）。「前回からの差分」で取り込んでください' }, 502);
  return json({ ok: true, csv, rows, pages: pages + 1, since: since || null, fetched_at: nowIso() });
}

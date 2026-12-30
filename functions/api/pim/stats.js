// 進捗（PC の「進捗」タブ・管理画面・スマホの残数）
//   GET /api/pim/stats → {
//     totals: { products, with_images, no_images, images, full5, retake, open_issues },
//     by_day: [{ day, images, products_first }],     … 直近 14 日
//     by_user: [{ user, today, total }],             … 担当者別（写真の登録数）
//     by_maker: [{ maker, products, with_images }],  … メーカー別の残り
//     pace: { avg_per_day_7, days_left }             … 直近 7 日の平均から残り日数
//   }
import { READY_SQL, json, PUSH_PENDING_SQL } from './_lib.js';

export async function onRequestGet({ env, data }) {
  const acct = data.account.id;
  // 日付は日本時間（UTC の日付だと、朝 9 時までは「今日」に昨日の数が出て、1 日の作業が 2 日に分かれて数えられていた）
  const JST = 9 * 3600000, jstDay = (ms) => new Date(ms + JST).toISOString().slice(0, 10);
  const today = jstDay(Date.now());
  const sinceDay = jstDay(Date.now() - 13 * 86400000);
  const since = new Date(Date.parse(sinceDay + 'T00:00:00Z') - JST).toISOString(); // その日の日本時間 0 時（UTC で表した時刻）
  const DAY = "date(substr(created_at,1,19),'+9 hours')";
  const totals = await env.DB.prepare(
    'SELECT (SELECT COUNT(*) FROM pim_products WHERE account_id=?1) AS products, ' +
    '(SELECT COUNT(*) FROM pim_products WHERE account_id=?1 AND image_count>0) AS with_images, ' +
    '(SELECT COUNT(*) FROM pim_products WHERE account_id=?1 AND image_count=0) AS no_images, ' +
    '(SELECT COUNT(*) FROM pim_products WHERE account_id=?1 AND image_count>=5) AS full5, ' +
    '(SELECT COUNT(*) FROM pim_products WHERE account_id=?1 AND (sku IS NULL OR sku=\'\')) AS no_sku, ' +
    '(SELECT COUNT(*) FROM pim_images WHERE account_id=?1) AS images, ' +
    '(SELECT COUNT(*) FROM pim_images WHERE account_id=?1 AND review=\'retake\') AS retake, ' +
    '(SELECT COUNT(*) FROM pim_images WHERE account_id=?1 AND review=\'ok\') AS reviewed_ok, ' +
    '(SELECT COUNT(*) FROM pim_images WHERE account_id=?1 AND review IS NULL) AS unreviewed, ' +
    '(SELECT COUNT(*) FROM pim_images WHERE account_id=?1 AND review IS NULL AND quality_warn IS NOT NULL) AS quality_warn, ' +
    '(SELECT COUNT(*) FROM pim_issues WHERE account_id=?1 AND status=\'open\') AS open_issues, ' +
    '(SELECT COUNT(*) FROM pim_products p WHERE p.account_id=?1 AND ' + READY_SQL + ') AS ready, ' +
    '(SELECT COUNT(*) FROM pim_products WHERE account_id=?1 AND price_ex IS NULL) AS no_price, ' +
    '(SELECT COUNT(DISTINCT jan) FROM pim_images WHERE account_id=?1 AND review=\'retake\') AS retake_products, ' +
    '(SELECT COUNT(*) FROM pim_products WHERE account_id=?1 AND (ec_synced_at IS NULL OR ec_synced_at < updated_at)) AS ec_pending, ' +
    '(SELECT COUNT(*) FROM pim_products p WHERE p.account_id=?1 AND ' + PUSH_PENDING_SQL + ') AS push_pending, ' +
    '(SELECT COUNT(*) FROM pim_products WHERE account_id=?1 AND ec_push_status IS NOT NULL AND ec_push_status<>\'ok\') AS push_failed, ' +
    '(SELECT COUNT(*) FROM pim_products WHERE account_id=?1 AND ec_push_status=\'ok\') AS push_ok'
  ).bind(acct).first();
  const byDay = await env.DB.prepare(
    'SELECT ' + DAY + ' AS day, COUNT(*) AS images, COUNT(DISTINCT jan) AS products FROM pim_images WHERE account_id=? AND created_at>=? GROUP BY day ORDER BY day'
  ).bind(acct, since).all();
  const byUser = await env.DB.prepare(
    'SELECT COALESCE(created_by,\'(名前なし)\') AS user, SUM(CASE WHEN ' + DAY + '=? THEN 1 ELSE 0 END) AS today, COUNT(*) AS total, COUNT(DISTINCT jan) AS products FROM pim_images WHERE account_id=? GROUP BY user ORDER BY total DESC LIMIT 50'
  ).bind(today, acct).all();
  const byMaker = await env.DB.prepare(
    'SELECT COALESCE(maker,\'\') AS maker, COUNT(*) AS products, SUM(CASE WHEN image_count>0 THEN 1 ELSE 0 END) AS with_images FROM pim_products WHERE account_id=? GROUP BY COALESCE(maker,\'\') ORDER BY products DESC LIMIT 100'
  ).bind(acct).all();
  // ペース: 直近 7 日で「写真が付いた商品」の数 ÷ 稼働日数
  const week = new Date(Date.parse(jstDay(Date.now() - 6 * 86400000) + 'T00:00:00Z') - JST).toISOString();
  const pace = await env.DB.prepare(
    'SELECT COUNT(DISTINCT jan) AS products, COUNT(DISTINCT ' + DAY + ') AS days FROM pim_images WHERE account_id=? AND created_at>=?'
  ).bind(acct, week).first();
  const perDay = pace && pace.days ? pace.products / pace.days : 0;
  const daysLeft = perDay > 0 ? Math.ceil((totals.no_images || 0) / perDay) : null;
  return json({ ok: true, today, totals, by_day: byDay.results || [], by_user: byUser.results || [], by_maker: byMaker.results || [], pace: { products_7d: pace ? pace.products : 0, active_days_7d: pace ? pace.days : 0, avg_per_day: Math.round(perDay * 10) / 10, days_left: daysLeft } });
}

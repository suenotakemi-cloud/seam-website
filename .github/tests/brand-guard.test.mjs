// オージュアと TOKIO の検索順位を支える部分が、別の直しのついでに消えるのを止める（所有者・2026-12-22）。
// わざと変えるときは、変えたあとの順位を測る約束をしてから TITLES などを一緒に直す。
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
const root = new URL('../../', import.meta.url);
const read = f => readFileSync(new URL(f, root), 'utf8');
const areas = ['ginza', 'omotesando', 'sapporo', 'osaka', 'nagoya', 'fukuoka', 'utsunomiya'];
const TITLES = {
  aujua: 'オージュア（Aujua）はどこで買える？購入だけOKの取扱店・販売店｜全国7店舗と通販｜SEAM',
  'aujua-ginza': 'オージュア 銀座で買える・購入のみOK｜正規取扱店 SEAM',
  'aujua-tokyo': 'オージュア 東京で買える・購入のみOK｜正規取扱店 SEAM',
  tokio: 'TOKIO インカラミ（トキオ）はどこで買える？取扱店・販売店舗｜全国7店舗と通販｜SEAM',
  'tokio-ginza': 'トキオ インカラミ 銀座で買える・購入のみOK｜正規取扱店 SEAM',
  'tokio-tokyo': 'トキオ インカラミ 東京で買える・購入のみOK｜正規取扱店 SEAM',
};
const link = (html, to) => new RegExp(`href="/?${to}(\\.html)?"`).test(html);
const redirects = existsSync(new URL('_redirects', root)) ? read('_redirects') : '';
const sitemap = read('sitemap.xml');
let n = 0;
const ok = (v, msg) => { n++; assert.ok(v, msg); };
for (const [p, t] of Object.entries(TITLES)) ok(read(p + '.html').includes(`<title>${t}</title>`), `${p}: 題名が変わっています`);
for (const [brand, name] of [['aujua', 'オージュア'], ['tokio', 'TOKIO インカラミ']]) {
  const hub = read(brand + '.html');
  const h1 = (/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(hub) || [])[1]?.replace(/<[^>]+>/g, '') || '';
  ok(h1.includes(name) && h1.includes('正規取扱店'), `${brand}: 大見出しからブランド名か正規取扱店が消えています`);
  ok(hub.includes(`id="${brand}-where-title"`) && hub.includes(`${name}はどこで買える？</h2>`), `${brand}: 「どこで買える？」の答えが消えています`);
  ok(hub.includes('"FAQPage"'), `${brand}: よくある質問の構造化データが消えています`);
  ok(link(read('shop.html'), brand), `shop.html から /${brand} へのリンクが消えています`);
  for (const p of [brand, `${brand}-tokyo`, ...areas.map(a => `${brand}-${a}`)]) {
    const s = read(p + '.html');
    ok(s.includes(`rel="canonical" href="https://seam.site/${p}"`), `${p}: canonical が自分を指していません`);
    ok(!/<meta[^>]+name="robots"[^>]*noindex/i.test(s), `${p}: noindex が付いています`);
    ok(sitemap.includes(`<loc>https://seam.site/${p}</loc>`), `${p}: サイトマップにありません`);
    ok(!new RegExp(`^/${p}(\\.html)?\\s`, 'm').test(redirects), `${p}: 転送の設定が入っています`);
    if (p !== brand) { ok(link(s, brand), `${p}: /${brand} へ戻るリンクがありません`); ok(link(hub, p), `${brand}: /${p} へのリンクがありません`); }
  }
}
console.log(`PASS オージュアと TOKIO の守り ${n} 項目`);

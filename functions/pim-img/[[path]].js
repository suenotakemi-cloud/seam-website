// 商品画像の配信: GET /pim-img/products/<account_id>/<jan>/<slot>.webp  → R2 "PRODUCT_IMAGES" から返す
//   出力CSVに載る画像URLはこれ。EC側が読みに来るので合言葉は要らない（商品写真は公開情報）。
//   URL には ?v=保存時刻 が付くので長期キャッシュにしてよい。
import { blobGet } from '../api/pim/_lib.js';

export async function onRequestGet({ request, env, params }) {
  const parts = Array.isArray(params.path) ? params.path : [params.path];
  const key = parts.join('/');
  if (!/^products\/\d{1,10}\/\d{8,14}\/[1-5](_s)?\.webp$/.test(key) && !/^deleted\/\d{1,10}\/\d{1,12}\/[1-5](_s)?\.webp$/.test(key)) return new Response('Not found', { status: 404 }); // _s = 300px のサムネ。deleted/ は削除済みの商品の写真（同じ JAN で登録し直したときに写した分）
  const obj = await blobGet(env, key); // R2 → 無ければ D1（R2 未設定の実証実験でも配信できる）
  if (!obj) return new Response('Not found', { status: 404 });
  const etag = obj.etag;
  if (etag && request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { etag } });
  const h = new Headers();
  h.set('content-type', 'image/webp');
  h.set('cache-control', 'public, max-age=31536000, immutable');
  h.set('access-control-allow-origin', '*');
  if (etag) h.set('etag', etag);
  return new Response(obj.body, { headers: h });
}

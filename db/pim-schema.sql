-- 商品登録システム（PIM）用 D1 スキーマ
-- 投入: Cloudflare ダッシュボード D1 コンソールに貼付 OR
--       npx wrangler d1 execute seam-db --remote --file=db/pim-schema.sql
--
-- 目的: メーカーごとにバラバラな形式で届く商品データを、
--       「JAN・商品名・価格・税込/税抜・内容量・画像(最大5枚, webp)」の1つの形に揃えて保存する。
--       ここに入っている形＝出力される形。入口が何であれ、出口は必ず同じ。
--
-- 1ディーラー = 1アカウント（pim_accounts）。商品・画像・注意・取り込み履歴はすべて account_id で分かれる。
-- ★ テーブルは API の初回アクセス時にも自動で作られる（functions/api/pim/_lib.js ensureSchema）。

-- ▼ ディーラーアカウント（スタッフは同じ ID を共用。パスワード変更で token_version が進み、全端末のログインが無効になる）
CREATE TABLE IF NOT EXISTS pim_accounts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  login_id       TEXT NOT NULL UNIQUE,      -- 英数字（小文字に揃える）
  name           TEXT NOT NULL,             -- ディーラー名
  pass_hash      TEXT NOT NULL,             -- pbkdf2$iter$salt$hash（平文は保存しない）
  role           TEXT NOT NULL DEFAULT 'dealer',
  active         INTEGER NOT NULL DEFAULT 1,-- 0=停止（ログイン不可・トークン無効）
  token_version  INTEGER NOT NULL DEFAULT 1,-- パスワード変更/停止/全端末ログアウトで +1
  note           TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  pass_changed_at TEXT,
  last_login_at  TEXT,
  api_key        TEXT,                      -- EC 連携用の読み取り専用キー（seam_…）。再発行で差し替え、NULL で無効
  webhook_url    TEXT,                      -- 変更があったとき EC 側へ POST する URL（https）。空なら送らない
  webhook_secret TEXT,                      -- 署名用（x-seam-signature: sha256=HMAC(body)）
  webhook_last_at TEXT,                     -- 最後に送った時刻と結果（管理画面で確認）
  webhook_last_status TEXT,
  report_emails  TEXT,                      -- 日報の送り先（カンマ区切り）
  report_enabled INTEGER NOT NULL DEFAULT 0,-- 1 なら毎朝送る
  inbox_key      TEXT,                      -- 自動取り込み用 URL の鍵（inbox_…）
  ec_url         TEXT,                      -- SalonPro（EC）の URL。既定 https://pro-console.salon.town
  ec_key         TEXT,                      -- SalonPro の API キー（spk_…）。写真の送信に使う。画面には出さない
  ec_auto        INTEGER NOT NULL DEFAULT 0,-- 1 なら写真を撮るたびに自動で SalonPro へ送る
  master_synced_at TEXT                     -- SalonPro の商品マスタを最後に取り込んだときの「更新日時」のいちばん新しい値（次の差分の起点）
);
-- ▼ ログイン失敗の記録（10回で15分ロック）
CREATE TABLE IF NOT EXISTS pim_login_fail (login_id TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_at TEXT);

-- ▼ 商品（(account_id, jan) が主キー。JANが被るものはこの表に入れず pim_issues に積む）
CREATE TABLE IF NOT EXISTS pim_products (
  account_id     INTEGER NOT NULL,          -- どのディーラーの商品か
  jan            TEXT NOT NULL,             -- 13桁(JAN/EAN-13)・8桁(JAN-8)。12桁UPCは先頭0を足して13桁に揃える
  jan_valid      INTEGER NOT NULL DEFAULT 1,-- チェックデジットが合っていれば1（合わなくても登録は許す・注意扱い）
  name           TEXT NOT NULL,             -- 商品名（全角空白→半角・前後空白除去・連続空白を1つに）
  price          INTEGER,                   -- 入力された価格（円・整数）
  tax_included   INTEGER NOT NULL DEFAULT 0,-- price が税込なら1・税抜なら0
  tax_rate       INTEGER NOT NULL DEFAULT 10,-- 消費税率(%)
  price_ex       INTEGER,                   -- 税抜価格（price から算出）
  price_in       INTEGER,                   -- 税込価格（price から算出・端数切り捨て）
  retail_price   INTEGER,                   -- 上代（メーカー希望小売・税抜）任意
  cost_price     INTEGER,                   -- 仕入価格 任意
  amount         REAL,                      -- 内容量の数値（250 / 1000 など）
  unit           TEXT,                      -- 内容量の単位（g / ml / L / kg / 枚 / 本 / 個 / 包 / 粒 / 袋）
  maker          TEXT,                      -- メーカー名
  brand          TEXT,                      -- ブランド／シリーズ
  category       TEXT,                      -- カテゴリ（大＞中＞小 を「 > 」で結合）
  description    TEXT,                      -- 商品説明（HTMLタグ除去）
  sku            TEXT,                      -- 送り元の商品コード（任意・照合用）
  source         TEXT,                      -- 取り込み元（ファイル名やメーカー名）
  import_id      INTEGER,                   -- どの取り込みで入ったか
  image_count    INTEGER NOT NULL DEFAULT 0,-- 登録済み画像枚数（pim_images と同期）
  created_at     TEXT NOT NULL,             -- ISO8601
  updated_at     TEXT NOT NULL,             -- 楽観ロックの基準（編集時に「見ていた時刻」と違えば 409）
  updated_by     TEXT,                      -- 最後に触った担当者名（複数人同時登録の記録）
  raw            TEXT,                      -- 取り込んだ元CSVの1行（見出し→値の JSON）。「元CSVの形＋画像」出力に使う
  claimed_by     TEXT,                      -- いま撮影中の担当者名（スマホで商品を開くと付き、閉じると外れる）
  claimed_at     TEXT,                      -- 撮影中フラグの時刻。10分過ぎたら無効（閉じ忘れ対策）。撮影キューは他の人の撮影中商品を飛ばす
  name_key       TEXT,                      -- 商品名の「似ている判定」キー（全角半角・単位表記・記号を揃えたもの。取り込み時の表記ゆれ検出に使う）
  PRIMARY KEY (account_id, jan)
);
CREATE INDEX IF NOT EXISTS idx_pim_products_nkey  ON pim_products(account_id, name_key);
CREATE INDEX IF NOT EXISTS idx_pim_products_name  ON pim_products(account_id, name);
CREATE INDEX IF NOT EXISTS idx_pim_products_maker ON pim_products(account_id, maker);
CREATE INDEX IF NOT EXISTS idx_pim_products_imgs  ON pim_products(account_id, image_count);
CREATE INDEX IF NOT EXISTS idx_pim_products_upd   ON pim_products(account_id, updated_at);

-- ▼ 画像（1商品につき slot 1〜5・保存形式は必ず webp・実体は R2 "PRODUCT_IMAGES" に products/<account_id>/<jan>/<slot>.webp）
CREATE TABLE IF NOT EXISTS pim_images (
  account_id     INTEGER NOT NULL,
  jan            TEXT NOT NULL,
  slot           INTEGER NOT NULL,          -- 1..5（1がメイン画像）
  key            TEXT NOT NULL,             -- R2 オブジェクトキー
  bytes          INTEGER,                   -- 保存サイズ
  width          INTEGER,
  height         INTEGER,
  original_name  TEXT,                      -- 元ファイル名（jpg/png/heic など何で来たかの記録）
  original_type  TEXT,                      -- 元MIME
  created_at     TEXT NOT NULL,
  created_by     TEXT,                      -- 登録した担当者名
  review         TEXT,                      -- 検品: ok / retake / NULL(未検品)。撮り直すと NULL に戻る
  review_note    TEXT,                      -- 撮り直しの理由（スマホに表示）
  reviewed_by    TEXT,
  reviewed_at    TEXT,
  quality        TEXT,                      -- 登録時の自動チェック結果（JSON: 明るさ・ピント・元の大きさ）
  quality_warn   TEXT,                      -- 自動チェックの注意（「暗い」「ピンぼけ」「小さい」をカンマ区切り。無ければ NULL）
  phash          TEXT,                      -- 写真の指紋（同じ写真が別の商品に入っていないかの検出。完全一致で見る）
  has_thumb      INTEGER NOT NULL DEFAULT 0,-- 300px のサムネ（<slot>_s.webp）があるか
  PRIMARY KEY (account_id, jan, slot)       -- ★この主キーが「同時登録の取り合い」を裁く（slot=auto は INSERT が通った人の番号）
);
CREATE INDEX IF NOT EXISTS idx_pim_images_phash   ON pim_images(account_id, phash);

-- ▼ 取り込み履歴（CSV 1ファイル＝1行）
CREATE TABLE IF NOT EXISTS pim_imports (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id     INTEGER NOT NULL,
  ts             TEXT NOT NULL,
  filename       TEXT,
  source         TEXT,                      -- メーカー名など（画面で入力）
  mapping        TEXT,                      -- 列の対応（JSON）
  headers        TEXT,                      -- 元CSVの見出し（JSON 配列）。「元CSVの形＋画像」出力の列順
  kind           TEXT,                      -- normal（通常）/ update（更新取り込み・列が少ないので出力の見出しには使わない）/ fill（メーカーのデータ・空欄だけ埋める）
  total          INTEGER NOT NULL DEFAULT 0,-- 読み込んだ行数
  inserted       INTEGER NOT NULL DEFAULT 0,
  updated        INTEGER NOT NULL DEFAULT 0,
  skipped        INTEGER NOT NULL DEFAULT 0,-- JAN重複などで保留にした行数
  invalid        INTEGER NOT NULL DEFAULT 0,-- JAN無し・価格無しなど登録できなかった行数
  rolled_back_at TEXT,                      -- 「取り込みの取り消し」をした時刻（pim_import_backup から戻す）
  rolled_back_by TEXT,
  options        TEXT                       -- 税区分・税率・更新列など（JSON。同じ見出しのファイルを次に開いたとき自動で当てる）
);
-- ▼ 受信箱（メール転送・共有フォルダから届いた CSV。本体は pim_blobs / R2 の inbox/…）
CREATE TABLE IF NOT EXISTS pim_inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, ts TEXT NOT NULL, filename TEXT, bytes INTEGER, key TEXT NOT NULL, source TEXT,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending（PC で列合わせが必要）/ imported / failed
  import_id INTEGER, message TEXT
);
CREATE INDEX IF NOT EXISTS idx_pim_inbox_acct ON pim_inbox(account_id, id);
-- ▼ 連番（仮コード 20 + アカウント3桁 + 連番7桁 + チェックデジット）
CREATE TABLE IF NOT EXISTS pim_seq (account_id INTEGER NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, name));
-- ▼ 取り込み前の状態（取り消し用。before が NULL = その取り込みで新しく入った商品）
CREATE TABLE IF NOT EXISTS pim_import_backup (import_id INTEGER NOT NULL, account_id INTEGER NOT NULL, jan TEXT NOT NULL, before TEXT, chg_id INTEGER, PRIMARY KEY (import_id, jan)); -- chg_id … 取り込みが残した変更記録の番号（これより後に直された商品は、取り消しで戻さない）

-- ▼ 注意（JAN重複など。登録せずにここへ積み、画面で「どちらを残すか」を決める）
CREATE TABLE IF NOT EXISTS pim_issues (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id     INTEGER NOT NULL,
  ts             TEXT NOT NULL,
  import_id      INTEGER,
  kind           TEXT NOT NULL,             -- dup_db（登録済みと重複）/ dup_file（同じファイル内で重複）/ invalid_jan / missing
  jan            TEXT,
  message        TEXT NOT NULL,             -- 人が読む説明「〇〇 と △△ が同じJANです」
  existing       TEXT,                      -- 登録済み側（JSON・dup_db のとき）
  incoming       TEXT,                      -- 届いた側（JSON。dup_file のときは配列）
  status         TEXT NOT NULL DEFAULT 'open', -- open / resolved
  resolution     TEXT,                      -- keep_existing / keep_incoming / keep_index:N / dismissed
  resolved_at    TEXT,
  resolved_by    TEXT                       -- 解決した担当者名（2人が同時に押しても勝った1人だけ記録される）
);
CREATE INDEX IF NOT EXISTS idx_pim_imports_acct  ON pim_imports(account_id, id);
CREATE INDEX IF NOT EXISTS idx_pim_issues_status ON pim_issues(account_id, status, ts);
CREATE INDEX IF NOT EXISTS idx_pim_issues_jan    ON pim_issues(account_id, jan);

-- ▼ 担当者（1アカウント内のスタッフ一覧。登録があるときはスマホ・PC で名前をタップして選ぶ。PIN を付けると本人確認あり）
CREATE TABLE IF NOT EXISTS pim_staff (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id     INTEGER NOT NULL,
  name           TEXT NOT NULL,
  pin_hash       TEXT,                      -- 4〜6桁の PIN（pbkdf2）。NULL なら名前を選ぶだけ
  active         INTEGER NOT NULL DEFAULT 1,-- 0=退職など（選べなくなる。過去の記録は残る）
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (account_id, name)
);
-- ▼ 表記の辞書（メーカー・ブランド・カテゴリの揃え。取り込み・保存時に src → dst に置き換える）
-- 撮影の見本（お手本写真）: 同じ種類（形）・同じ枚目を撮るとき、この写真をカメラ画面に薄く重ねる。scope '' = 種類全体 / 'brand:<ブランド>' = そのブランドだけ
CREATE TABLE IF NOT EXISTS pim_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, kind TEXT NOT NULL, slot INTEGER NOT NULL, scope TEXT NOT NULL DEFAULT '',
  jan TEXT NOT NULL, src_slot INTEGER NOT NULL, note TEXT, created_at TEXT NOT NULL, created_by TEXT, UNIQUE (account_id, kind, slot, scope)
);
-- pim_staff.assign: 担当（ブランド／メーカー、カンマ区切り）。pim_products.ec_synced_at: EC が受け取り確認した日時（updated_at より古ければ未反映）
-- pim_products.images_at: 写真が最後に変わった日時（足した・差し替えた・消した・並べ替えた）。SalonPro の「送信待ち」はこれと ec_push_at で数える（商品名の修正や取り込みでは送信待ちにしない）
-- pim_products.ec_jan: SalonPro 側で見つかった JAN の形（頭の 0 を外した 12 桁で登録されている商品。NULL ならこちらの JAN のまま）
-- pim_products.ec_push_at / ec_push_status / ec_push_msg: SalonPro へ写真を送った日時・結果（'ok' か相手の error.code）・理由。ec_push_at < COALESCE(images_at, updated_at) なら送り直し待ち（写真が変わったときだけ）
CREATE TABLE IF NOT EXISTS pim_dict (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id     INTEGER NOT NULL,
  kind           TEXT NOT NULL,             -- maker / brand / category
  src            TEXT NOT NULL,             -- 届く表記（例: ㈱アリミノ）
  dst            TEXT NOT NULL,             -- 揃える表記（例: アリミノ）
  created_at     TEXT NOT NULL,
  created_by     TEXT,
  UNIQUE (account_id, kind, src)
);
-- ▼ 変更の記録（EC 側の差分取得 /api/pim/changes と Webhook 用）
CREATE TABLE IF NOT EXISTS pim_changes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id     INTEGER NOT NULL,
  jan            TEXT NOT NULL,
  kind           TEXT NOT NULL,             -- product（登録・更新）/ image（写真）/ delete（商品削除）
  ts             TEXT NOT NULL,
  by             TEXT
);
CREATE INDEX IF NOT EXISTS idx_pim_changes_acct ON pim_changes(account_id, id);
CREATE INDEX IF NOT EXISTS idx_pim_changes_jan ON pim_changes(account_id, jan, id); -- 取り込みの取り消しで「その商品のあとの記録」を引く

-- ▼ 画像の実体（R2 "PRODUCT_IMAGES" が未設定のときだけ使う暫定置き場。読みは R2 → ここ の順）
CREATE TABLE IF NOT EXISTS pim_blobs (key TEXT PRIMARY KEY, data BLOB NOT NULL, bytes INTEGER, created_at TEXT NOT NULL);

-- ▼ 削除済みの商品（要望 289）。SalonPro の「全件」の連携で SalonPro に無かった商品は、消さずにここへ移す。
--   product / images / stock は移す前の行（JSON）。写真の実体は products/... に残し、同じ JAN の登録し直しで枠が使われるときに deleted/<account_id>/<id>/<slot>.webp へ写す
--   restored_at が入っていれば「戻す」で戻した（または取り込みの取り消しで戻った）
CREATE TABLE IF NOT EXISTS pim_deleted (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, jan TEXT NOT NULL, name TEXT, sku TEXT, maker TEXT, brand TEXT,
  image_count INTEGER NOT NULL DEFAULT 0, reason TEXT, import_id INTEGER, deleted_at TEXT NOT NULL, deleted_by TEXT,
  product TEXT, images TEXT, stock TEXT, restored_at TEXT, restored_by TEXT);
CREATE INDEX IF NOT EXISTS idx_pim_deleted_acct ON pim_deleted(account_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_pim_deleted_jan  ON pim_deleted(account_id, jan);

-- 倉庫の在庫実績（2026-11 追加。PC「在庫」タブで CSV を取り込む）
--   取り込むたびに、そのディーラーの分をまるごと置き換える。行は batch（どの取り込みか）付きで入れ、最後に pim_stock_meta.batch を切り替えてから古い batch を消す
--   （途中で失敗しても、画面には前回の在庫が出たまま）。商品登録システムに登録済みの JAN の行だけを残す
CREATE TABLE IF NOT EXISTS pim_stock (
  account_id INTEGER NOT NULL, batch TEXT NOT NULL, jan TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL DEFAULT 0,          -- ロット・賞味期限別ロケ別在庫数
  allocated INTEGER NOT NULL DEFAULT 0,    -- 引当数
  exported_on TEXT,                        -- CSV の出力日（例 2026/11/10）
  row_no INTEGER);                         -- CSV の何行目か
CREATE INDEX IF NOT EXISTS idx_pim_stock_jan ON pim_stock(account_id, batch, jan);
-- いま表示している取り込み（batch）と、その結果（読んだ行・合致・不一致の内訳）
CREATE TABLE IF NOT EXISTS pim_stock_meta (
  account_id INTEGER PRIMARY KEY, batch TEXT, imported_at TEXT, imported_by TEXT, exported_on TEXT, filename TEXT, encoding TEXT,
  total INTEGER, matched INTEGER, unmatched INTEGER, not_jan INTEGER, unregistered INTEGER, products INTEGER,
  samples TEXT);                           -- 合わなかった行の例（先頭 100 件・JSON [{row_no, code, reason}]）。在庫タブで「どの行が合わなかったか」を見せる

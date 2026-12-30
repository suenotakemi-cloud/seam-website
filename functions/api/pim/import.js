// CSV/Excel 取り込み（pim/import.html から呼ぶ）。整形はブラウザ側で済ませ、ここは「重複の確認」と「保存」だけ。
//   POST /api/pim/import  body.action =
//     'check'  { jans:[...] }                        → { existing:{ jan: 登録済み商品 } }  ※登録前に「登録済みと被る」を知るため
//     'begin'  { filename, source, mapping, total }  → { import_id }
//     'commit' { import_id, products:[{..., _mode:'new'|'overwrite'}], issues:[...] } → { inserted, updated, conflicts }  ※300件ずつ呼ぶ
//              _mode 'new'       … check の時点で未登録だったもの。保存時にも「無いときだけ入れる」。
//                                  別の人が同時に取り込んでいて先に入っていたら、上書きせず dup_db の注意に回す（conflicts）
//              _mode 'overwrite' … 本人が「届いた方で上書き」と決めたもの
//              _mode 'update'    … 更新取り込み: 登録済みの商品の「選んだ列だけ」を上書き（fields:[...]）。写真・他の列はそのまま。
//                                  未登録なら新規として入れる
//              _mode 'fill'      … メーカーのデータ（空欄だけ埋める）: 登録済みの商品は 商品名・商品コード を絶対に変えず、
//                                  空いている項目（価格・上代・仕入・内容量・メーカー・ブランド・カテゴリ・説明）だけを埋める。
//                                  元CSVの行(raw)も触らない（ディーラーの CSV がベース）。写真は画面側が空いている枠に足す。
//                                  未登録の JAN は fill_new:true のときだけ新規として入れる（既定は入れない → unknown に数える）
//     'finish' { import_id, invalid }                → { import }
//     'rollback' { import_id }                       → その取り込みで入った商品を消し（写真が付いたものは残す）、上書きした商品を取り込み前の内容に戻す
//                                                      （commit のたびに pim_import_backup へ「前の状態」を残しているので戻せる）
//     'template' { headers:[...] }                    → 同じ見出しのファイルを前に取り込んでいれば { mapping, source, options } を返す（列合わせの記憶）
//   check には keys:[name_key...] も渡せる → { similar:{ key:[{jan,name,maker}] } }（登録済みと商品名が似ているものの検出）
//   保存時に「表記の辞書」（pim_dict: メーカー・ブランド・カテゴリ）を当てる
//
// 重複の扱い（要件: JANが被るものは登録せず「注意」として出す）
//   ・同じファイル内で JAN が被る … ブラウザが検知。決めなければ登録せず pim_issues(kind=dup_file) に積む
//   ・登録済みと JAN が被る     … 'check' で知らせる。決めなければ登録せず pim_issues(kind=dup_db) に積む
//   いずれも画面で「どちらを残す」を選ぶと、そのときだけ保存される（issues.js）
import { json, cleanJan, janShapeOk, sanitizeProduct, upsertStmt, nowIso, userOf, loadDict, applyDict, logChanges, notifyWebhook, PRODUCT_COLS, jstText, imageKey, thumbKey, blobDelete, copyBackDeleted, SLOT_MAX } from './_lib.js';

// 注意に残す「登録済み」の写し。元 CSV の行（raw）が長くて 20000 字に収まらないときは raw を外す（途中で切ると読めなくなり、
//   「届いた方で上書き」の確認（updated_at の比較）がいつまでも通らなくなる）
export function snapJson(o) {
  let t = JSON.stringify(o);
  if (t.length > 20000) { const c = Object.assign({}, o); delete c.raw; t = JSON.stringify(c); }
  return t.slice(0, 20000);
}
async function loadExistingOf(env, acct, jans) {
  const out = {};
  for (let i = 0; i < jans.length; i += 90) {
    const chunk = jans.slice(i, i + 90);
    const rs = await env.DB.prepare('SELECT * FROM pim_products WHERE account_id=? AND jan IN (' + chunk.map(() => '?').join(',') + ')').bind(acct, ...chunk).all();
    for (const r of (rs.results || [])) out[r.jan] = r;
  }
  return out;
}

// 保存の本体（PC の取り込み画面と、自動取り込み inbox.js の両方から使う）
//   b: { import_id, products:[...], issues:[...], fields:[...] } → { ok, inserted, updated, conflicts, issues } / { ok:false, status, reason, message }
export async function commitProducts(context, account, by, b) {
  const env = context.env, acct = account.id;
  const loadExisting = (jans) => loadExistingOf(env, acct, jans);
    const importId = parseInt(b.import_id, 10) || null;
    if (importId) {
      // 取り込み番号はこのディーラーのもので、取り消されていないこと（他のディーラーの番号・取り消し後の別タブからの続きで、取り消し用の控えを壊さない）
      const imp = await env.DB.prepare('SELECT id, rolled_back_at FROM pim_imports WHERE id=? AND account_id=?').bind(importId, acct).first();
      if (!imp) return { ok: false, status: 404, reason: 'import_not_found', message: '取り込みの記録が見つかりません。画面を読み直して、取り込みをやり直してください' };
      if (imp.rolled_back_at) return { ok: false, status: 409, reason: 'rolled_back', message: 'この取り込みは取り消されています。やり直す場合は、もう一度ファイルを選んでください' };
    }
    const ts = nowIso();
    const raw = (Array.isArray(b.products) ? b.products : []).filter((r) => r && typeof r === 'object').slice(0, 500); // null が混ざると 500 になっていた
    const ALLOWED_FIELDS = ['name', 'price', 'retail_price', 'cost_price', 'amount', 'maker', 'brand', 'category', 'description', 'sku'];
    const updFields = (Array.isArray(b.fields) ? b.fields : []).filter((f) => ALLOWED_FIELDS.indexOf(f) >= 0);
    if (raw.some((r) => r && r._mode === 'update') && !updFields.length) return { ok: false, status: 400, reason: 'no_fields', message: '更新取り込みでは、上書きする列を1つ以上選んでください' };
    const fillNew = !!b.fill_new;
    // SalonPro（商品マスタの親）からの連携は、表記の辞書を当てない（届いた値をそのまま。親の内容と食い違い、次の連携でも上書きにならなかった）
    const dict = b.sync ? null : await loadDict(env, acct);
    const products = raw.map((r) => {
      const p = applyDict(dict, sanitizeProduct(r, { asIs: !!b.sync })); // SalonPro（親）からは全角スペースも届いたまま
      // 元CSVの1行（見出し→値）。「菊池CSVの形＋画像」で出すために、そのまま保管する
      if (r && r._raw && typeof r._raw === 'object') { try { p.raw = JSON.stringify(r._raw); } catch (e) { /* */ } }
      const mode = r && r._mode === 'overwrite' ? 'upsert' : (r && r._mode === 'merge' ? 'merge' : (r && r._mode === 'update' ? 'update' : (r && r._mode === 'fill' ? 'fill' : 'insert_only'))); // merge … SalonPro の商品マスタで上書き（空の項目は今の値を残す）
      return { p, mode };
    }).filter((x) => x.p.jan && janShapeOk(x.p.jan) && (x.p.name || x.mode === 'fill')); // 空欄埋めは商品名が無い行（JAN＋写真だけ）も可
    // 保存（新規のつもりのものは「無いときだけ」。changes=0 なら他の人が先に入れている）
    let inserted = 0, updated = 0, conflicts = 0, filled = 0, unchanged = 0;
    const conflictJans = [], unknownJans = [];
    const noLog = new Set(); let mineAgain = 0; // 何も変えなかった行（変更の記録に残さない。残すと、前の取り込みの取り消しで「あとで直された」と取り違える）
    // 空欄埋め: 「今ある値が空のときだけ」入れる列。商品名・商品コードは絶対に触らない
    const FILL_TEXT = ['retail_price', 'cost_price', 'maker', 'brand', 'category', 'description'];
    const empty = (v) => v == null || String(v).trim() === '';
    const fillStmt = (p, cur) => { // cur: 登録済みの行。埋める列が無ければ null
      const sets = [], vals = [];
      // 書く瞬間にも空かどうかを確かめる（読み込んでから書くまでの間に、誰かが入れた値を上書きしない）
      const ifEmpty = (col) => col + "=CASE WHEN " + col + " IS NULL OR " + col + "='' THEN ? ELSE " + col + ' END';
      FILL_TEXT.forEach((f) => { if (empty(cur[f]) && !empty(p[f])) { sets.push(ifEmpty(f)); vals.push(p[f]); } });
      if (empty(cur.price_ex) && empty(cur.price_in) && p.price_ex != null) {
        const pe = '(price_ex IS NULL AND price_in IS NULL)';
        ['price', 'tax_included', 'tax_rate', 'price_ex', 'price_in'].forEach((c) => { sets.push(c + '=CASE WHEN ' + pe + ' THEN ? ELSE ' + c + ' END'); });
        vals.push(p.price, p.tax_included, p.tax_rate, p.price_ex, p.price_in);
      }
      if (empty(cur.amount) && p.amount != null) {
        sets.push('amount=CASE WHEN amount IS NULL THEN ? ELSE amount END'); vals.push(p.amount);
        if (empty(cur.unit) && !empty(p.unit)) { sets.push(ifEmpty('unit')); vals.push(p.unit); } // 単位が入っていれば消さない
      }
      if (!sets.length) return null;
      sets.push('updated_at=?', 'updated_by=?'); vals.push(ts, by || null);
      return env.DB.prepare('UPDATE pim_products SET ' + sets.join(', ') + ' WHERE account_id=? AND jan=?').bind(...vals, acct, p.jan);
    };
    // 更新取り込み: 選んだ列だけ UPDATE。無ければ INSERT（changes=0 のときに拾う）
    // 元CSVの行(raw)も、通常取り込みの列名に合わせて値を差し替える（改定CSVの「価格」→ 元CSVの「標準売上単価」列へ）
    let rawHeaderOf = {};
    if (products.some((x) => x.mode === 'update')) {
      const base = await env.DB.prepare('SELECT mapping, headers FROM pim_imports WHERE account_id=? AND headers IS NOT NULL AND (kind IS NULL OR kind=\'normal\') ORDER BY id DESC LIMIT 1').bind(acct).first();
      if (base) {
        try {
          const m = JSON.parse(base.mapping || '{}'), h = JSON.parse(base.headers || '[]');
          const F = { price: 'price', retail_price: 'retail', cost_price: 'cost', name: 'name', maker: 'maker', brand: 'brand', description: 'description', sku: 'sku', amount: 'amount' };
          Object.keys(F).forEach((f) => { const idx = m[F[f]]; if (typeof idx === 'number' && h[idx]) rawHeaderOf[f] = h[idx]; });
        } catch (e) { rawHeaderOf = {}; }
      }
    }
    // 空のセルは「変えない」（改定 CSV で一部の行だけ価格が空、などのときに、登録済みの値を消さない）
    const updFs = (p) => updFields.filter((f) => !empty(f === 'price' ? p.price_ex : p[f]));
    const updateStmt = (p) => {
      const sets = [], vals = [];
      const fs = updFs(p);
      if (!fs.length) return env.DB.prepare('UPDATE pim_products SET import_id=import_id WHERE account_id=? AND jan=?').bind(acct, p.jan); // 選んだ列がこの行は全部空 → 何も変えない（登録済みかどうかだけ確かめる）
      fs.forEach((f) => { sets.push(f + '=?'); vals.push(p[f]); });
      if (fs.indexOf('price') >= 0) { sets.push('tax_included=?', 'tax_rate=?', 'price_ex=?', 'price_in=?'); vals.push(p.tax_included, p.tax_rate, p.price_ex, p.price_in); }
      if (fs.indexOf('amount') >= 0) { sets.push('unit=?'); vals.push(p.unit); }
      if (fs.indexOf('name') >= 0) { sets.push('name_key=?'); vals.push(p.name_key); }
      // 元CSVの行は「上書き」でなく「足す」（改定CSVの2列で22列を潰さない）。更新した列は元CSVの列名で差し替える
      const patch = {};
      fs.forEach((f) => { const h = rawHeaderOf[f]; if (h && p[f] != null) patch[h] = String(p[f]); });
      if (Object.keys(patch).length) { sets.push('raw=CASE WHEN raw IS NULL OR NOT json_valid(raw) THEN ? ELSE json_patch(raw, ?) END'); vals.push(JSON.stringify(patch), JSON.stringify(patch)); } // 壊れた raw（前に長さで切られたもの）でも止まらない
      sets.push('updated_at=?', 'updated_by=?', 'import_id=?'); vals.push(ts, by || null, importId);
      return env.DB.prepare('UPDATE pim_products SET ' + sets.join(', ') + ' WHERE account_id=? AND jan=?').bind(...vals, acct, p.jan);
    };
    // この取り込みの控えに「変更記録の番号」がもう付いている JAN（送り直しで、最初の保存が記録まで済んでいたもの）
    const loggedJans = async (jans) => {
      const out = new Set();
      for (let u = 0; u < jans.length; u += 90) {
        const part = jans.slice(u, u + 90);
        const rs = await env.DB.prepare('SELECT jan FROM pim_import_backup WHERE import_id=? AND account_id=? AND chg_id IS NOT NULL AND jan IN (' + part.map(() => '?').join(',') + ')').bind(importId, acct, ...part).all();
        (rs.results || []).forEach((r) => out.add(r.jan));
      }
      return out;
    };
    for (let i = 0; i < products.length; i += 50) {
      const chunk = products.slice(i, i + 50);
      // 取り消し用に「前の状態」を残す（無かった＝NULL。同じ取り込みで2回目以降は最初のものを残す）
      // 「前の状態」は切らずに残す（途中で切ると JSON として読めず、取り消しで戻せなかった）
      const backupOf = (rows, before) => rows.map((x) => env.DB.prepare('INSERT OR IGNORE INTO pim_import_backup(import_id, account_id, jan, before) VALUES(?,?,?,?)')
        .bind(importId, acct, x.p.jan, before[x.p.jan] ? JSON.stringify(before[x.p.jan]) : null));
      const plain = chunk.filter((x) => x.mode !== 'fill');
      if (importId && plain.length) await env.DB.batch(backupOf(plain, await loadExisting(plain.map((x) => x.p.jan))));
      // 空欄埋め: 登録済みなら「空の列だけ」UPDATE（埋める列が無ければ何もしない）。未登録は fill_new のときだけ新規
      const fillChunk = chunk.filter((x) => x.mode === 'fill');
      if (fillChunk.length) {
        const cur = await loadExisting(fillChunk.map((x) => x.p.jan));
        const st = [], stIdx = [];
        fillChunk.forEach((x) => {
          if (cur[x.p.jan]) { const q = fillStmt(x.p, cur[x.p.jan]); if (q) { st.push(q); stIdx.push(x); } else { unchanged++; noLog.add(x.p.jan); } }
          else if (fillNew && x.p.name) { st.push(upsertStmt(env, acct, x.p, importId, ts, by, 'insert_only')); stIdx.push(x); x.isNew = true; }
          else unknownJans.push(x.p.jan);
        });
        if (st.length) {
          if (importId) await env.DB.batch(backupOf(stIdx, cur)); // 実際に触る行だけ「前の状態」を残す（触らない JAN を取り消しで消さないため）
          const rs = await env.DB.batch(st);
          const lost = []; // 書かなかった行（読んだあとに他で入った・埋める欄が埋まっていた）
          stIdx.forEach((x, k) => { const ch = rs[k] && rs[k].meta ? rs[k].meta.changes : 1; if (x.isNew) { if (ch) inserted++; else lost.push(x); } else if (ch) filled++; else { unchanged++; noLog.add(x.p.jan); lost.push(x); } });
          if (importId && lost.length) {
            // 新規のつもりが既にあった行のうち、この取り込み自身が入れたもの（送り直し）は「入れた」のまま控えを残す。
            //   それ以外（他の人が先に入れた・書かなかった）は控えを消す（残すと、取り消しでその人の商品を消したり古い内容に戻したりしていた）
            const now = await loadExisting(lost.map((x) => x.p.jan));
            const logged = await loggedJans(lost.filter((x) => x.isNew && now[x.p.jan] && now[x.p.jan].import_id === importId).map((x) => x.p.jan));
            const drop = [];
            lost.forEach((x) => {
              if (!x.isNew) { if (!(now[x.p.jan] && now[x.p.jan].import_id === importId)) drop.push(x.p.jan); return; } // 送り直しで、最初の保存が埋め済みの行の控えは残す
              if (now[x.p.jan] && now[x.p.jan].import_id === importId) { inserted++; mineAgain++; if (logged.has(x.p.jan)) noLog.add(x.p.jan); }
              else { unchanged++; noLog.add(x.p.jan); drop.push(x.p.jan); }
            });
            for (let u = 0; u < drop.length; u += 90) {
              const part = drop.slice(u, u + 90);
              await env.DB.prepare('DELETE FROM pim_import_backup WHERE import_id=? AND account_id=? AND jan IN (' + part.map(() => '?').join(',') + ')').bind(importId, acct, ...part).run();
            }
          } else lost.forEach((x) => { if (x.isNew) { unchanged++; noLog.add(x.p.jan); } });
        }
      }
      const rest = plain;
      const res = rest.length ? await env.DB.batch(rest.map((x) => x.mode === 'update' ? updateStmt(x.p) : upsertStmt(env, acct, x.p, importId, ts, by, x.mode))) : [];
      const missing = [], untouched = [];
      rest.forEach((x, k) => {
        const ch = res[k] && res[k].meta ? res[k].meta.changes : 1;
        if (x.mode === 'insert_only') { if (ch) inserted++; else { conflicts++; conflictJans.push(x.p.jan); untouched.push(x.p.jan); } }
        else if (x.mode === 'update') {
          if (!ch) missing.push(x);
          else if (!updFs(x.p).length) { unchanged++; noLog.add(x.p.jan); untouched.push(x.p.jan); } // 選んだ列が全部空の行: 登録済みと分かっただけ（控えも消す）
          else updated++;
        }
        else updated++;
      });
      // 「新規のつもりが既にあった」うち、この取り込み自身が入れたもの（返事が届かず、同じ 300 件を送り直したとき）は、自分と被っただけ。
      //   注意にせず「入れた」に数え、取り消し用の控え（前は無かった）も残す（消すと、取り消しで消えなくなる）
      if (importId && conflictJans.length) {
        const mine = await loadExisting(conflictJans.slice());
        const logged = await loggedJans(conflictJans.filter((j) => mine[j] && mine[j].import_id === importId));
        for (let q = conflictJans.length - 1; q >= 0; q--) {
          const j = conflictJans[q], ex = mine[j];
          if (ex && ex.import_id === importId) {
            conflictJans.splice(q, 1); const u = untouched.indexOf(j); if (u >= 0) untouched.splice(u, 1); conflicts--; inserted++; mineAgain++;
            // 記録・控えの番号はそのまま（最初の保存のもの。その後のスマホの修正を「取り込みより前」にしない）。
            //   ただし最初の保存が記録を書く前に止まっていたら（控えに番号が無い）、ここで記録する（EC に伝わらず、取り消しで後の修正まで消していた）
            if (logged.has(j)) noLog.add(j);
          }
        }
      }
      if (missing.length) { // 更新対象が無かった＝新規。入れる
        const r2 = await env.DB.batch(missing.map((x) => upsertStmt(env, acct, x.p, importId, ts, by, 'insert_only')));
        missing.forEach((x, k) => { const ch = r2[k] && r2[k].meta ? r2[k].meta.changes : 1; if (ch) inserted++; else { updated++; untouched.push(x.p.jan); } });
      }
      // 書かなかった行（新規のつもりが既にあった）の控えは消す。残すと、取り消したときに、この取り込みと関係ない商品を古い内容に戻してしまう
      if (importId && untouched.length) {
        for (let u = 0; u < untouched.length; u += 90) {
          const part = untouched.slice(u, u + 90);
          await env.DB.prepare('DELETE FROM pim_import_backup WHERE import_id=? AND account_id=? AND jan IN (' + part.map(() => '?').join(',') + ')').bind(importId, acct, ...part).run();
        }
      }
    }
    // 注意（未解決の重複）
    const issues = (Array.isArray(b.issues) ? b.issues : []).filter((r) => r && typeof r === 'object').slice(0, 500);
    // 同時取り込みで先を越されたものは、登録済み側を取り直して dup_db の注意にする
    if (conflictJans.length) {
      const cur = await loadExisting(conflictJans);
      for (const x of products) {
        if (x.mode !== 'insert_only' || !cur[x.p.jan]) continue;
        const ex = cur[x.p.jan];
        issues.push({ kind: 'dup_db', jan: x.p.jan, message: '取り込み中に' + (ex.updated_by ? ex.updated_by + ' さんが' : '他の人が') + '同じ JAN ' + x.p.jan + '「' + ex.name + '」を先に登録しました。届いた「' + x.p.name + '」は登録していません。どちらを残すか決めてください', existing: ex, incoming: b.sync ? Object.assign({}, x.p, { _mode: 'merge' }) : x.p });
      }
    }
    const stmts = issues.map((is) => {
      const kind = ['dup_db', 'dup_file', 'invalid_jan', 'missing', 'similar_name'].indexOf(is.kind) >= 0 ? is.kind : 'dup_file';
      const jn = cleanJan(is.jan || '').slice(0, 14), msg = String(is.message || '').slice(0, 1000);
      // 同じ取り込みで同じ注意がもうあれば積まない（返事が届かずに同じ分を送り直したとき、注意が二重にならないように）
      return env.DB.prepare(
        'INSERT INTO pim_issues(account_id, ts, import_id, kind, jan, message, existing, incoming) SELECT ?,?,?,?,?,?,?,? WHERE (? IS NULL OR NOT EXISTS (SELECT 1 FROM pim_issues WHERE account_id=? AND import_id=? AND kind=? AND jan=? AND message=?))' +
        // SalonPro からの連携では、ファイル内の重複・似た名前は、同じ JAN の未解決の注意がもうあれば積まない（全件の連携のたびに積み増さない）。
        //   ふつうの取り込みでは積む（前の別のファイルの注意に、今回の候補が入らなくなるため）
        " AND NOT (? = 1 AND ? IN ('dup_file','similar_name') AND EXISTS (SELECT 1 FROM pim_issues WHERE account_id=? AND kind=? AND jan=? AND status='open'))"
      ).bind(acct, ts, importId, kind, jn, msg,
        is.existing ? snapJson(is.existing) : null,
        is.incoming ? incomingJson(is.incoming) : null,
        importId, acct, importId, kind, jn, msg, b.sync ? 1 : 0, kind, acct, kind, jn);
    });
    let issuesIn = 0; // 実際に積んだ注意の数（同じ注意を積まなかった分は数えない）
    for (let i = 0; i < stmts.length; i += 50) { const rs = await env.DB.batch(stmts.slice(i, i + 50)); rs.forEach((r) => { issuesIn += (r.meta && r.meta.changes) || 0; }); }
    if (importId) {
      await env.DB.prepare('UPDATE pim_imports SET inserted=inserted+?, updated=updated+?, skipped=skipped+? WHERE id=? AND account_id=?')
        .bind(inserted - mineAgain, updated + filled, issuesIn + unknownJans.length, importId, acct).run(); // 送り直しで「自分の分」と分かった行は、最初の保存で数え済み
    }
    const changed = products.filter((x) => !(x.mode === 'insert_only' && conflictJans.indexOf(x.p.jan) >= 0) && !(x.mode === 'fill' && unknownJans.indexOf(x.p.jan) >= 0) && !noLog.has(x.p.jan)).map((x) => x.p.jan);
    if (changed.length) {
      const logTs = await logChanges(env, acct, changed, 'product', by); notifyWebhook(context, account, 'product', changed, by);
      // 控えに「この取り込みの変更記録の番号」を付ける。取り消すとき、これより後に誰かが直した商品（スマホ・PC の編集など）は戻さない
      if (importId) {
        const uniq = Array.from(new Set(changed));
        for (let u = 0; u < uniq.length; u += 90) {
          const part = uniq.slice(u, u + 90);
          // この取り込みが今書いた記録（ts が同じもの）の番号。最後の記録の番号にすると、保存の途中に入ったスマホの修正まで「取り込みより前」になる
          await env.DB.prepare("UPDATE pim_import_backup SET chg_id=COALESCE((SELECT MAX(c.id) FROM pim_changes c WHERE c.account_id=pim_import_backup.account_id AND c.jan=pim_import_backup.jan AND c.kind='product' AND c.ts=?), chg_id) WHERE import_id=? AND account_id=? AND jan IN (" + part.map(() => '?').join(',') + ')').bind(logTs || '', importId, acct, ...part).run();
        }
      }
    }
    return { ok: true, inserted, updated, conflicts, conflict_jans: conflictJans.slice(0, 500), filled, unchanged, unknown: unknownJans.length, unknown_jans: unknownJans.slice(0, 50), issues: issuesIn };
}

// 注意の「届いた内容」。長すぎるときは元の行（raw）を外す（途中で切ると JSON が壊れ、「届いた方で上書き」が選べなかった）
function incomingJson(x) {
  let t = JSON.stringify(x);
  if (t.length > 60000 && x && typeof x === 'object') {
    // 元の行（サーバーで作る注意は raw・画面から届く注意は _raw）を外す。ファイル内の重複は配列なので 1 件ずつ外す
    const strip = (o) => { if (!o || typeof o !== 'object') return o; const y = Object.assign({}, o); delete y.raw; delete y._raw; return y; };
    t = JSON.stringify(Array.isArray(x) ? x.map(strip) : strip(x));
  }
  return t.length > 60000 ? null : t;
}

export async function onRequestPost(context) {
  const { request, env, data } = context;
  const acct = data.account.id;
  const b = await request.json().catch(() => null);
  if (!b || typeof b !== 'object') return json({ ok: false, reason: 'bad_json' }, 400);
  const action = String(b.action || '');
  const by = userOf(request);
  const loadExisting = (jans) => loadExistingOf(env, acct, jans);

  if (action === 'check') {
    const jans = Array.from(new Set((Array.isArray(b.jans) ? b.jans : []).map(cleanJan).filter(janShapeOk)));
    const keys = Array.from(new Set((Array.isArray(b.keys) ? b.keys : []).map((k) => String(k || '').slice(0, 200)).filter(Boolean))).slice(0, 5000);
    const similar = {};
    for (let i = 0; i < keys.length; i += 90) {
      const chunk = keys.slice(i, i + 90);
      const rs = await env.DB.prepare('SELECT jan, name, maker, name_key FROM pim_products WHERE account_id=? AND name_key IN (' + chunk.map(() => '?').join(',') + ')').bind(acct, ...chunk).all();
      for (const r of (rs.results || [])) (similar[r.name_key] = similar[r.name_key] || []).push({ jan: r.jan, name: r.name, maker: r.maker });
    }
    return json({ ok: true, existing: await loadExisting(jans), similar });
  }

  if (action === 'template') {
    const headers = Array.isArray(b.headers) ? b.headers.map((h) => String(h == null ? '' : h).slice(0, 200)).slice(0, 200) : [];
    if (!headers.length) return json({ ok: true, template: null });
    const row = await env.DB.prepare('SELECT id, ts, filename, source, mapping, options, kind FROM pim_imports WHERE account_id=? AND headers=? AND rolled_back_at IS NULL ORDER BY id DESC LIMIT 1').bind(acct, JSON.stringify(headers)).first();
    if (!row) return json({ ok: true, template: null });
    let mapping = {}, options = {}; try { mapping = JSON.parse(row.mapping || '{}'); } catch (e) { /* */ } try { options = JSON.parse(row.options || '{}'); } catch (e) { /* */ }
    return json({ ok: true, template: { import_id: row.id, ts: row.ts, filename: row.filename, source: String(row.source || '').replace(/（[^）]*）$/, ''), mapping, options, kind: row.kind === 'update' || row.kind === 'fill' ? row.kind : 'normal' } });
  }

  if (action === 'begin') {
    const headers = Array.isArray(b.headers) ? b.headers.map((h) => String(h == null ? '' : h).slice(0, 200)).slice(0, 200) : null; // 元CSVの見出し（元の形で出力するため）
    const kind = b.kind === 'update' ? 'update' : (b.kind === 'fill' ? 'fill' : 'normal'); // update = 改定CSVなど（列が少ない）/ fill = メーカーのデータ（空欄だけ埋める）。元CSVの形の出力には normal の見出しを使う
    const options = b.options && typeof b.options === 'object' ? JSON.stringify(b.options).slice(0, 2000) : null; // 税区分・税率・更新列など（次回の自動適用用）
    const r = await env.DB.prepare(
      'INSERT INTO pim_imports(account_id, ts, filename, source, mapping, headers, kind, total, options) VALUES(?,?,?,?,?,?,?,?,?)'
    ).bind(acct, nowIso(), String(b.filename || '').slice(0, 200), (String(b.source || '').slice(0, 80) + (by ? '（' + by + '）' : '')).slice(0, 100), JSON.stringify(b.mapping || {}).slice(0, 4000), headers ? JSON.stringify(headers).slice(0, 20000) : null, kind, Math.max(0, parseInt(b.total, 10) || 0), options).run();
    return json({ ok: true, import_id: r.meta && r.meta.last_row_id });
  }

  if (action === 'commit') { const r = await commitProducts(context, data.account, by, b); return json(r, r.status || 200); }

  if (action === 'rollback') {
    const importId = parseInt(b.import_id, 10) || 0;
    const imp = await env.DB.prepare('SELECT * FROM pim_imports WHERE id=? AND account_id=?').bind(importId, acct).first();
    if (!imp) return json({ ok: false, reason: 'not_found' }, 404);
    if (imp.rolled_back_at) return json({ ok: false, reason: 'already', message: 'この取り込みは既に取り消されています（' + jstText(imp.rolled_back_at) + '）' }, 409);
    // 変更の記録は 90 日で捨てるので、それより古い取り込みは「あとで直された商品」を見分けられない。直した内容を古い内容で消さないよう、取り消さない
    if (imp.ts && Date.now() - Date.parse(imp.ts) > 85 * 86400000) return json({ ok: false, reason: 'too_old', message: 'この取り込みは 85 日より前のため取り消せません（そのあとに直した商品を見分けられないため）。直したい商品は、商品一覧で直すか、新しいファイルを取り込んでください' }, 409);
    // 先に「取り消し中」の印を付けて、2人が同時に押しても1回だけ走るようにする
    const ts = nowIso();
    const lock = await env.DB.prepare('UPDATE pim_imports SET rolled_back_at=?, rolled_back_by=? WHERE id=? AND account_id=? AND rolled_back_at IS NULL').bind(ts, by || null, importId, acct).run();
    if (!(lock.meta && lock.meta.changes)) return json({ ok: false, reason: 'already', message: '他の人が先に取り消しました' }, 409);
    let deleted = 0, restored = 0, keptWithImages = 0, missing = 0, keptLater = 0;
    const delJans = [], resJans = [];
    const logDone = async (dels, ress) => { // 戻す分の変更記録。書き換える前に残す（途中で止まっても、戻した商品の記録が抜けないように。記録だけ残って戻っていない商品は、EC が取り直すだけで害が無い）
      if (dels.length) await logChanges(env, acct, dels, 'delete', by);
      return ress.length ? logChanges(env, acct, ress, 'product', by) : null;
    };
    try {
    // 済んだ行の控えは消しながら進む（途中で止まってもう一度押したとき、続きから。戻した行を「後から直された」と取り違えない）
    for (let guard = 0; guard < 2000; guard++) {
      // later … この取り込みの記録より後に、その商品の変更の記録があるか。控えに記録の番号が無いとき（11/27 より前の取り込み・保存が記録の前に止まったもの）は、
      //   取り込みを始めた時刻より後の記録が 2 つ以上（取り込み自身の 1 つ＋だれかの修正）あれば「あとで直された」とみなす（番号が無いと必ず戻していた）
      const rs = await env.DB.prepare("SELECT b.jan, b.before, b.chg_id, CASE WHEN b.chg_id IS NULL THEN (SELECT COUNT(*) FROM pim_changes c WHERE c.account_id=b.account_id AND c.jan=b.jan AND c.kind IN ('product','delete') AND c.ts>?) >= 2 ELSE EXISTS(SELECT 1 FROM pim_changes c WHERE c.account_id=b.account_id AND c.jan=b.jan AND c.kind IN ('product','delete') AND c.id>b.chg_id) END AS later FROM pim_import_backup b WHERE b.import_id=? AND b.account_id=? ORDER BY b.jan LIMIT 90").bind(imp.ts || '', importId, acct).all();
      const rows = rs.results || [];
      if (!rows.length) break;
      const cur = await loadExisting(rows.map((r) => r.jan));
      const stmts = [], pageDel = [], pageRes = [], bumps = [], starts = [], pagePrunedImg = [];
      const done = (jan) => stmts.push(env.DB.prepare('DELETE FROM pim_import_backup WHERE import_id=? AND account_id=? AND jan=?').bind(importId, acct, jan));
      // 読んだときのままのときだけ書き換える文。効かなかった（その間にスマホで写真が付いた・直された）商品は、あとで「あとで直された」として数える
      const watch = [];
      for (const r of rows) {
        starts.push(stmts.length); // 1 商品ぶんの文の始まり（同じまとまりで送り、途中で分けない）
        const now = cur[r.jan];
        // この取り込みのあとに直された商品は戻さない（後の取り込み・スマホや PC での編集・注意の解決の内容を消さない）
        if (r.later || (now && now.import_id && now.import_id > importId)) { keptLater++; done(r.jan); continue; }
        if (!r.before) {
          // この取り込みで新しく入った商品 → 消す。ただし写真が付いていたら（撮影の成果を失わないよう）残す
          if (!now) { missing++; done(r.jan); continue; }
          if (now.image_count > 0) { keptWithImages++; done(r.jan); continue; }
          // 写真が 0 枚なので実体の削除は要らない（1 商品 5 回ずつ消しに行くと、大きな取り込みで D1 の回数上限に当たって途中で止まっていた）
          // 読んだときのままのときだけ消す（その間にスマホで最初の写真が付いた・直された商品を、写真ごと消していた）
          watch.push({ i: stmts.length, jan: r.jan, kind: 'del' });
          stmts.push(env.DB.prepare('DELETE FROM pim_products WHERE account_id=? AND jan=? AND updated_at=? AND image_count=0 AND NOT EXISTS (SELECT 1 FROM pim_images i WHERE i.account_id=? AND i.jan=?)').bind(acct, r.jan, now.updated_at, acct, r.jan));
          stmts.push(env.DB.prepare('DELETE FROM pim_stock WHERE account_id=? AND jan=? AND NOT EXISTS (SELECT 1 FROM pim_products x WHERE x.account_id=? AND x.jan=?)').bind(acct, r.jan, acct, r.jan)); // 在庫の行も（消した商品の在庫が数に残らないように）
          deleted++; pageDel.push(r.jan);
        } else {
          let prev = null; try { prev = JSON.parse(r.before); } catch (e) { prev = null; }
          if (!prev) { missing++; done(r.jan); continue; }
          if (prev._pruned) {
            // 「SalonPro に無い商品を消す」で消した商品 → 作り直す（その後に同じ JAN で登録し直されていたら、そちらを残す）
            if (now) { keptLater++; done(r.jan); continue; }
            const stock = Array.isArray(prev._stock) ? prev._stock : [];
            const cols = Object.keys(prev).filter((c) => c !== '_pruned' && c !== '_stock' && /^[a-z][a-z0-9_]*$/.test(c) && c !== 'updated_at' && c !== 'updated_by');
            stmts.push(env.DB.prepare('INSERT OR IGNORE INTO pim_products(' + cols.concat(['updated_at', 'updated_by']).join(',') + ') VALUES(' + cols.concat(['updated_at', 'updated_by']).map(() => '?').join(',') + ')').bind(...cols.map((c) => (prev[c] == null ? null : prev[c])), ts, by || null));
            for (const st of stock) {
              const sc = Object.keys(st).filter((c) => /^[a-z][a-z0-9_]*$/.test(c));
              if (sc.length) stmts.push(env.DB.prepare('INSERT INTO pim_stock(' + sc.join(',') + ') VALUES(' + sc.map(() => '?').join(',') + ')').bind(...sc.map((c) => (st[c] == null ? null : st[c]))));
            }
            // 写真の記録も戻す（12/30 から写真のある商品も「削除済み」に移すため）。実体は products/... に残してある
            for (const im of (Array.isArray(prev._images) ? prev._images : [])) {
              const ic = Object.keys(im).filter((c) => /^[a-z][a-z0-9_]*$/.test(c) && c !== 'thumb_key');
              if (ic.length) stmts.push(env.DB.prepare('INSERT OR IGNORE INTO pim_images(' + ic.join(',') + ') VALUES(' + ic.map(() => '?').join(',') + ')').bind(...ic.map((c) => (im[c] == null ? null : im[c]))));
            }
            stmts.push(env.DB.prepare('UPDATE pim_deleted SET restored_at=?, restored_by=? WHERE account_id=? AND jan=? AND import_id=? AND restored_at IS NULL').bind(ts, by || null, acct, r.jan, importId));
            if (prev._images && prev._images.length) pagePrunedImg.push(r.jan);
            restored++; pageRes.push(r.jan); done(r.jan); continue;
          }
          const cols = PRODUCT_COLS.filter((c) => c !== 'jan').concat(['raw', 'source', 'import_id']);
          const sets = cols.map((c) => c + '=?').join(', ') + ', updated_at=?, updated_by=?';
          const vals = cols.map((c) => (prev[c] == null ? null : prev[c])).concat([ts, by || null]);
          // 読んだときのままのときだけ戻す（読んでから書くまでの間に、スマホや PC で直された内容を上書きしない）
          if (now) watch.push({ i: stmts.length, jan: r.jan, kind: 'res' });
          stmts.push(env.DB.prepare('UPDATE pim_products SET ' + sets + ' WHERE account_id=? AND jan=? AND updated_at IS ?').bind(...vals, acct, r.jan, now ? now.updated_at : null));
          restored++; pageRes.push(r.jan);
          // 戻した内容が前の取り込み P の書いたものなら、P の控えの番号をこの取り消しの記録まで進める（新しい順に取り消したとき、
          //   P の取り消しが、この取り消しを「あとで直された」と取り違えて戻さない、を防ぐ）。P の記録とこの取り込みの記録の間に
          //   別の変更（スマホの修正など）があれば、戻したのはその修正なので進めない（P の取り消しはその修正を守る）
          if (r.chg_id) bumps.push({ jan: r.jan, mine: r.chg_id });
        }
        done(r.jan);
      }
      const logTs = await logDone(pageDel, pageRes);
      // 取り消し自身の変更の記録を、控えの「この取り込みの記録」として付け替える。続きの書き換えが途中で止まってもう一度押したとき、
      //   この記録を「あとで直された」と取り違えて、残りの商品を戻さず「あとで直されたため残した」と数えていた
      const own = pageDel.concat(pageRes).map((j) => env.DB.prepare("UPDATE pim_import_backup SET chg_id=(SELECT MAX(c.id) FROM pim_changes c WHERE c.account_id=?1 AND c.jan=?2 AND c.kind IN ('product','delete')) WHERE import_id=?3 AND account_id=?1 AND jan=?2").bind(acct, j, importId));
      for (let i = 0; i < own.length; i += 50) await env.DB.batch(own.slice(i, i + 50));
      // 1 商品ぶんの文（作り直し・在庫の行・控えの片付け）を別々のまとまりに分けない。分かれて後ろが止まると、もう一度押したときに
      //   商品だけあって在庫の行が戻らず、「あとで直された」と数えて控えを捨てていた
      starts.push(stmts.length);
      let buf = [];
      const results = [];
      const run = async (list) => { const rs = await env.DB.batch(list); results.push(...rs); };
      for (let g = 0; g < starts.length - 1; g++) {
        const grp = stmts.slice(starts[g], starts[g + 1]);
        if (buf.length + grp.length > 50 && buf.length) { await run(buf); buf = []; }
        if (grp.length > 50) { for (let i = 0; i < grp.length; i += 50) await run(grp.slice(i, i + 50)); continue; }
        buf.push(...grp);
      }
      if (buf.length) await run(buf);
      for (const w of watch) {
        const res = results[w.i];
        if (res && res.meta && res.meta.changes) continue;
        // 効かなかった: 消す・戻すをやめた商品として数え直す（控えはもう片付けてある）
        keptLater++;
        if (w.kind === 'del') { deleted--; const k = pageDel.indexOf(w.jan); if (k >= 0) pageDel.splice(k, 1); }
        else { restored--; const k = pageRes.indexOf(w.jan); if (k >= 0) pageRes.splice(k, 1); }
        for (let k = bumps.length - 1; k >= 0; k--) if (bumps[k].jan === w.jan) bumps.splice(k, 1);
      }
      // 削除済みのあいだに写真の実体を deleted/... へ写していたら（同じ JAN で登録し直して、また消したとき）、元の場所へ戻す
      for (const jan of pagePrunedImg) await copyBackDeleted(env, acct, jan, importId);
      delJans.push(...pageDel); resJans.push(...pageRes);
      const bst = bumps.map((x) => env.DB.prepare("UPDATE pim_import_backup SET chg_id=(SELECT MAX(c.id) FROM pim_changes c WHERE c.account_id=?1 AND c.jan=?2 AND c.kind='product' AND c.ts=?3) WHERE import_id<>?4 AND account_id=?1 AND jan=?2 AND chg_id IS NOT NULL AND chg_id<?5 AND NOT EXISTS (SELECT 1 FROM pim_changes c2 WHERE c2.account_id=?1 AND c2.jan=?2 AND c2.kind IN ('product','delete') AND c2.id>pim_import_backup.chg_id AND c2.id<?5)")
        .bind(acct, x.jan, logTs || '', importId, x.mine));
      for (let i = 0; i < bst.length; i += 50) await env.DB.batch(bst.slice(i, i + 50));
    }
    } catch (e) {
      // 途中で止まったら「取り消し済み」の印を外して、もう一度押せるようにする（済んだ行の控えは消してあるので、続きから戻す）
      await env.DB.prepare('UPDATE pim_imports SET rolled_back_at=NULL, rolled_back_by=NULL WHERE id=? AND account_id=?').bind(importId, acct).run();
      if (delJans.length) notifyWebhook(context, data.account, 'delete', delJans, by);
      if (resJans.length) notifyWebhook(context, data.account, 'product', resJans, by);
      return json({ ok: false, reason: 'rollback_failed', message: '取り消しの途中で止まりました。もう一度「取り消す」を押してください（' + String((e && e.message) || e).slice(0, 80) + '）', deleted, restored }, 500);
    }
    // この取り込みで積んだ未解決の注意も閉じる
    // SalonPro からの連携を取り消したら、次の「前回からの差分」の起点も消す（起点は進んだままなので、差分では取り消した商品が戻ってこなかった）。次は「全件」で取り込み直す
    let resync = false;
    if (/^SalonPro/.test(String(imp.source || ''))) { try { await env.DB.prepare('UPDATE pim_accounts SET master_synced_at=NULL WHERE id=?').bind(acct).run(); resync = true; } catch (e) { /* 列が無い */ } }
    await env.DB.prepare('UPDATE pim_issues SET status=\'resolved\', resolution=\'rolled_back\', resolved_at=?, resolved_by=? WHERE account_id=? AND import_id=? AND status=\'open\'').bind(ts, by || null, acct, importId).run();
    if (delJans.length) notifyWebhook(context, data.account, 'delete', delJans, by);
    if (resJans.length) notifyWebhook(context, data.account, 'product', resJans, by);
    return json({ ok: true, import_id: importId, deleted, restored, kept_with_images: keptWithImages, kept_later: keptLater, missing, resync });
  }

  // SalonPro の「全件」の連携で、SalonPro の商品マスタに無い商品を「削除済み」に移す（要望 289。画面で印を付けたときだけ）
  //   'prune_plan' { import_id, keep:[SalonPro にある JAN] } → { delete:[{jan,name,sku,maker,image_count}], with_images, touched }  … 候補を出すだけ（何も変えない）
  //   'prune'      { import_id, jans:[...] }                 → { deleted, skipped }                                                … 200 件ずつ移す
  //   12/26 のご要望で、写真の有無で分けない（写真のある商品も移す）。消してしまわず pim_deleted に商品・写真・在庫の行を残すので、
  //   「削除済みの商品」で履歴を追え、「戻す」で戻せる。写真の実体は消さない。取り込みを始めた後に直された商品は移さない。
  //   移す前の内容は pim_import_backup にも残すので、取り込み履歴の「取り消す」でも元に戻せる
  if (action === 'prune_plan' || action === 'prune') {
    const importId = parseInt(b.import_id, 10) || 0;
    const imp = await env.DB.prepare('SELECT * FROM pim_imports WHERE id=? AND account_id=?').bind(importId, acct).first();
    if (!imp) return json({ ok: false, reason: 'not_found', message: '取り込みが見つかりません' }, 404);
    if (imp.rolled_back_at) return json({ ok: false, reason: 'rolled_back', message: 'この取り込みは取り消されています' }, 409);
    const since = imp.ts || '';
    // 移すのは、いま保存したばかりの SalonPro の全件の取り込みでだけ（古い取り込みの番号で移すと、取り消しの期限を過ぎていて元に戻せない）
    let full = false; try { full = !!(JSON.parse(imp.options || '{}') || {}).syncFull; } catch (e) { full = false; }
    // 「前回からの差分」では移さない（差分の JAN だけを「SalonPro にある」とみなして、ほかを全部移してしまう）。全件の取り込みは画面が begin で印を付ける
    if (!full || !/^SalonPro/.test(String(imp.source || '')) || !imp.ts || Date.now() - Date.parse(imp.ts) > 86400000) return json({ ok: false, reason: 'not_sync', message: '削除済みに移せるのは、いま保存した SalonPro の「全件」の取り込みだけです。もう一度「全件」から取り込んでください' }, 409);
    if (action === 'prune_plan') {
      const keep = new Set((Array.isArray(b.keep) ? b.keep : []).map((j) => cleanJan(j)).filter(Boolean));
      if (!keep.size) return json({ ok: false, reason: 'no_keep', message: 'SalonPro の商品が 0 件のため、移すものを決められません' }, 400);
      const rs = await env.DB.prepare('SELECT jan, name, sku, maker, image_count, updated_at FROM pim_products WHERE account_id=? ORDER BY jan').bind(acct).all();
      const all = rs.results || [], del = [];
      let touched = 0, withImg = 0;
      for (const r of all) {
        if (keep.has(r.jan)) continue;
        if (String(r.updated_at || '') > since) { touched++; continue; } // 取り込みを始めた後に誰かが直した・登録した商品は移さない
        del.push({ jan: r.jan, name: r.name, sku: r.sku, maker: r.maker, image_count: r.image_count || 0 });
        if (r.image_count > 0) withImg++;
      }
      return json({ ok: true, total: all.length, keep: keep.size, delete: del, with_images: withImg, touched });
    }
    const jans = Array.from(new Set((Array.isArray(b.jans) ? b.jans : []).map((j) => cleanJan(j)).filter(Boolean))).slice(0, 200);
    if (!jans.length) return json({ ok: true, deleted: 0, skipped: 0 });
    const cur = await loadExisting(jans);
    const inBackup = new Set(), stockOf = {}, imgsOf = {};
    for (let i = 0; i < jans.length; i += 90) {
      const part = jans.slice(i, i + 90), q = part.map(() => '?').join(',');
      const br = await env.DB.prepare('SELECT jan FROM pim_import_backup WHERE import_id=? AND account_id=? AND jan IN (' + q + ')').bind(importId, acct, ...part).all();
      (br.results || []).forEach((r) => inBackup.add(r.jan)); // この取り込みで保存した商品（SalonPro にある）は移さない
      const sr = await env.DB.prepare('SELECT * FROM pim_stock WHERE account_id=? AND jan IN (' + q + ')').bind(acct, ...part).all();
      (sr.results || []).forEach((r) => { (stockOf[r.jan] = stockOf[r.jan] || []).push(r); });
      const ir = await env.DB.prepare('SELECT * FROM pim_images WHERE account_id=? AND jan IN (' + q + ') ORDER BY slot').bind(acct, ...part).all();
      (ir.results || []).forEach((r) => { (imgsOf[r.jan] = imgsOf[r.jan] || []).push(r); });
    }
    const ts = nowIso();
    const stmts = [], who = [], PER = 5;
    let skipped = 0;
    for (const jan of jans) {
      const p = cur[jan];
      if (!p || String(p.updated_at || '') > since || inBackup.has(jan)) { skipped++; continue; }
      const imgs = imgsOf[jan] || [];
      const before = JSON.stringify(Object.assign({}, p, { _pruned: 1, _stock: stockOf[jan] || [], _images: imgs }));
      const same = 'EXISTS (SELECT 1 FROM pim_products x WHERE x.account_id=? AND x.jan=? AND x.updated_at=?)'; // 読んだ後に写真が付いた・直された商品は移さない
      const arch = imgs.map((im) => Object.assign({}, im, { thumb_key: im.has_thumb ? thumbKey(acct, jan, im.slot) : null }));
      stmts.push(env.DB.prepare('INSERT OR IGNORE INTO pim_import_backup(import_id, account_id, jan, before) VALUES(?,?,?,?)').bind(importId, acct, jan, before));
      stmts.push(env.DB.prepare('INSERT INTO pim_deleted(account_id, jan, name, sku, maker, brand, image_count, reason, import_id, deleted_at, deleted_by, product, images, stock) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ' + same)
        .bind(acct, jan, p.name || null, p.sku || null, p.maker || null, p.brand || null, imgs.length, 'SalonPro に無い（全件の連携）', importId, ts, by || null,
          JSON.stringify(p), JSON.stringify(arch), JSON.stringify(stockOf[jan] || []), acct, jan, p.updated_at));
      stmts.push(env.DB.prepare('DELETE FROM pim_images WHERE account_id=? AND jan=? AND ' + same).bind(acct, jan, acct, jan, p.updated_at)); // 写真の実体（R2）は消さない
      stmts.push(env.DB.prepare('DELETE FROM pim_products WHERE account_id=? AND jan=? AND updated_at=?').bind(acct, jan, p.updated_at));
      stmts.push(env.DB.prepare('DELETE FROM pim_stock WHERE account_id=? AND jan=? AND NOT EXISTS (SELECT 1 FROM pim_products x WHERE x.account_id=? AND x.jan=?)').bind(acct, jan, acct, jan));
      who.push(jan);
    }
    const deleted = [], kept = [];
    const CH = PER * 9; // 1 商品ぶんの文を分けずに 45 文ずつ
    for (let i = 0; i < stmts.length; i += CH) {
      const rs = await env.DB.batch(stmts.slice(i, i + CH));
      for (let k = 3; k < rs.length; k += PER) { const jan = who[(i + k - 3) / PER]; if (rs[k].meta && rs[k].meta.changes) deleted.push(jan); else kept.push(jan); }
    }
    // 移せなかった（その間に変わった）商品の控えは外す（取り消しで「元に戻す」ものが無いので）
    for (let i = 0; i < kept.length; i += 90) { const part = kept.slice(i, i + 90); await env.DB.prepare('DELETE FROM pim_import_backup WHERE import_id=? AND account_id=? AND jan IN (' + part.map(() => '?').join(',') + ') AND EXISTS (SELECT 1 FROM pim_products x WHERE x.account_id=pim_import_backup.account_id AND x.jan=pim_import_backup.jan)').bind(importId, acct, ...part).run(); } // 同時に押した別の消去が移した商品の控えは残す（外すと元に戻せない）
    if (deleted.length) {
      await logChanges(env, acct, deleted, 'delete', by);
      // 取り消しで「あとで直された」を見分けるため、控えに削除の記録の番号を付ける
      const st = deleted.map((j) => env.DB.prepare("UPDATE pim_import_backup SET chg_id=(SELECT MAX(c.id) FROM pim_changes c WHERE c.account_id=?1 AND c.jan=?2 AND c.kind='delete') WHERE import_id=?3 AND account_id=?1 AND jan=?2").bind(acct, j, importId));
      for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
      notifyWebhook(context, data.account, 'delete', deleted, by);
    }
    return json({ ok: true, deleted: deleted.length, skipped: skipped + kept.length });
  }

  if (action === 'finish') {
    const importId = parseInt(b.import_id, 10) || null;
    if (importId) {
      await env.DB.prepare('UPDATE pim_imports SET invalid=? WHERE id=? AND account_id=?').bind(Math.max(0, parseInt(b.invalid, 10) || 0), importId, acct).run();
      const row = await env.DB.prepare('SELECT * FROM pim_imports WHERE id=? AND account_id=?').bind(importId, acct).first();
      return json({ ok: true, import: row });
    }
    return json({ ok: true });
  }

  return json({ ok: false, reason: 'bad_action' }, 400);
}

// GET /api/pim/import → 取り込み履歴
export async function onRequestGet({ env, data }) {
  const rs = await env.DB.prepare('SELECT i.id, i.ts, i.filename, i.source, i.kind, i.total, i.inserted, i.updated, i.skipped, i.invalid, i.headers IS NOT NULL AS has_headers, i.rolled_back_at, i.rolled_back_by, (SELECT COUNT(*) FROM pim_import_backup b WHERE b.import_id=i.id) AS backup_rows FROM pim_imports i WHERE i.account_id=? ORDER BY i.id DESC LIMIT 50').bind(data.account.id).all();
  return json({ ok: true, imports: rs.results || [] });
}

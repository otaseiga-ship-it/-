/**
 * 棚卸ターミナル用 Google Apps Script（担当者色分け・同一商品まとめ表示版）
 * スプレッドシートの「拡張機能 > Apps Script」に貼り付けて使います。
 *
 * ▼ 変更後は「デプロイ > デプロイを管理 > 編集(鉛筆) > バージョン：新しいバージョン」で更新
 *    （アクセスできるユーザー：全員）
 */
// 合言葉はコードに書かず、Apps Script の「プロジェクトの設定 > スクリプト プロパティ」に入れます
//   TOKEN       … アプリの「合言葉」と同じ文字列
//   ADMIN_TOKEN … n8n など自動化から管理操作（精査・CSV取り込み・翌月ファイル作成）をする時の合言葉
// どちらも未設定なら、その操作は使えません（誰でも使える状態にはなりません）
const SCRIPT_PROPS = PropertiesService.getScriptProperties();
const CONFIG = {
  TOKEN: SCRIPT_PROPS.getProperty('TOKEN') || '',
  ADMIN_TOKEN: SCRIPT_PROPS.getProperty('ADMIN_TOKEN') || '',
  MASTER_SHEET: '商品マスタ',       // 商品一覧のシート名
  HEADER_ROWS: 1,                   // 商品マスタの見出し行数
  COL_JAN: 1,                       // JANの列（A=1, B=2 ...）
  COL_NAME: 2,                      // 商品名の列
  COL_WAREHOUSE: 3,                 // 倉庫在庫の列
  COL_STORE: 4,                     // 店舗在庫の列

  LOG_PREFIX: '棚卸_',              // 記録シート名の頭（「棚卸_2026-11」のように月ごとに作られます）
  STAFF_SHEET: '担当者',            // 担当者と色の一覧シート（自動作成）
  GROUP_BY_LOCATION: true,          // true: 同じ商品でも店舗と倉庫は別々にまとめる / false: 場所に関係なくまとめる
  UPDATE_STOCK: false,              // true: 送信時に商品マスタの在庫数を実在庫で上書き

  // 在庫管理ファイルとの連携
  LINK_SHEET: '連携設定',           // 書き込み先を指定するシート（無ければ自動で作成）
  LINK_TAB_DEFAULT: '棚卸結果',     // 書き込み先のタブ名（連携設定で変更可）
  LINK_ONLY_NO_DIFF: false,         // true: 差異0の記録だけ書き込む / false: 確定した数をすべて書き込む（漏れなく期末数を出すため）
  BOOK_FROM_LINK: true,             // true: 帳簿在庫を在庫管理ファイルの「月次在庫」の理論値から読む（このファイルの商品マスタは使わない）
  MONTHLY_TAB: '月次在庫',
  // 翌月のファイルを作る時に中身を空にするタブ（見出し行は残す）
  CLEAR_TABS: ['仕入', 'スマレジ売上', 'EC売上', '販促配布', '在庫移動', '棚卸結果'],
  SMAREGI_TAB: 'スマレジ売上',

  // 自動実行（Google のサーバーで動くので、パソコンの電源は不要）
  AUTO_INSPECT_HOUR: 8,             // 毎朝この時刻に精査（問題がある時だけ通知）
  AUTO_ROLLOVER_HOUR: 9,            // 毎月1日〜ROLLOVER_UNTIL_DAY日のこの時刻に、締めと翌月ファイル作成を試す
  ROLLOVER_UNTIL_DAY: 7,            // 問題が残っていて作れなかった日は通知し、この日まで毎日やり直す
};

// 記録シートの列
const LOG_HEADER = ['記録日時', '担当者', '場所', 'JAN', '商品名', '帳簿在庫', '実在庫', '差異', '確認回数', '前回との差', '棚卸ID', '送信ID'];
const C = { TIME: 0, STAFF: 1, LOC: 2, JAN: 3, NAME: 4, SYS: 5, ACT: 6, DIFF: 7, TIMES: 8, PREV: 9, SESSION: 10, SUBID: 11 };

// 担当者に順番に割り当てるパステルカラー
const LOCATIONS = ['店舗', '倉庫'];
const PASTELS = ['#FDE2E4', '#DDEFCB', '#D3E8F5', '#FFF1C1', '#E7DCF3', '#FFDCC7', '#D2F0EC', '#F4E3D0', '#E0E8F8', '#F9D7EA'];

/* ---------- 受付 ---------- */
function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    if (!auth_(p.token)) return json_({ status: 'error', message: '合言葉が違います' });

    if (p.action === 'master') {
      return json_({ status: 'success', items: readMaster_(), updatedAt: new Date().toISOString() });
    }
    if (p.action === 'events') return json_({ status: 'success', events: listEvents_() });              // イベント一覧
    if (p.action === 'event_status') return json_({ status: 'success', ...eventStatus_(p.eventId) }); // イベントの記録と売上
    if (p.action === 'status') { // 全員のカウント状況（商品・場所ごとの最新の記録）
      return json_({ status: 'success', items: teamStatus_(p.startedAt) });
    }
    if (p.barcode) {
      const jan = String(p.barcode).trim();
      const it = readMaster_().find(i => i.jan === jan);
      if (!it) return json_({ status: 'not_found' });
      return json_({ status: 'success', name: it.name, stock_warehouse: it.warehouse, stock_store: it.store, total: it.total });
    }
    return json_({ status: 'error', message: '不明なリクエストです' });
  } catch (err) {
    return json_({ status: 'error', message: String(err.message || err) });
  }
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    if (body.action === 'admin') { // 管理用（管理用の合言葉で確認。n8n では URL の ?adminToken= で送る）
      if (!body.adminToken && e.parameter) body.adminToken = e.parameter.adminToken;
      return json_(admin_(body));
    }
    if (!auth_(body.token)) return json_({ status: 'error', message: '合言葉が違います' });
    if (body.action === 'submit') return json_(submit_(body));
    if (body.action === 'event_create') return json_(createEvent_(body));
    if (body.action === 'event_submit') return json_(eventSubmit_(body));
    if (body.action === 'event_import_sales') return json_({ status: 'success', message: withLock_(() => importSmaregiCsv(body.csv || '')) });
    if (body.action === 'event_finish') return json_(finishEvent_(body));
    return json_({ status: 'error', message: '不明なリクエストです' });
  } catch (err) {
    return json_({ status: 'error', message: String(err.message || err) });
  }
}

/* ---------- 商品マスタ ---------- */
// 在庫管理ファイルが連携されていれば、その「月次在庫」から商品と理論値（店舗＋倉庫の合計）を読む
function readMaster_() {
  if (CONFIG.BOOK_FROM_LINK) {
    const cfg = getLinkSettings_();
    if (cfg.url) return readLinkedMaster_(cfg.url);
  }
  const sh = SpreadsheetApp.getActive().getSheetByName(CONFIG.MASTER_SHEET);
  if (!sh) throw new Error('シート「' + CONFIG.MASTER_SHEET + '」が見つかりません');
  const last = sh.getLastRow();
  if (last <= CONFIG.HEADER_ROWS) return [];
  const width = Math.max(CONFIG.COL_JAN, CONFIG.COL_NAME, CONFIG.COL_WAREHOUSE, CONFIG.COL_STORE);
  return sh.getRange(CONFIG.HEADER_ROWS + 1, 1, last - CONFIG.HEADER_ROWS, width).getValues()
    .map(r => ({
      jan: janToString_(r[CONFIG.COL_JAN - 1]),
      name: String(r[CONFIG.COL_NAME - 1]),
      warehouse: Number(r[CONFIG.COL_WAREHOUSE - 1]) || 0,
      store: Number(r[CONFIG.COL_STORE - 1]) || 0
    }))
    .filter(i => i.jan);
}

// 月次在庫の列：A 管理No / C 商品コード / E 商品名 / Q 理論値
// total があると、アプリは「理論値 − もう一方の場所で数えた数」を帳簿在庫として使う
function readLinkedMaster_(url) {
  const sh = SpreadsheetApp.openByUrl(url).getSheetByName(CONFIG.MONTHLY_TAB);
  if (!sh) throw new Error('在庫管理ファイルにタブ「' + CONFIG.MONTHLY_TAB + '」がありません');
  const last = sh.getLastRow();
  if (last < 2) return [];
  const byJan = {}, order = [];
  sh.getRange(2, 1, last - 1, 17).getValues().forEach(r => {
    const jan = janToString_(r[2]);
    if (r[0] === '' || !jan) return;
    if (!byJan[jan]) { byJan[jan] = { jan: jan, name: String(r[4]), total: 0, warehouse: 0, store: 0 }; order.push(jan); }
    byJan[jan].total += Number(r[16]) || 0; // 同じコードが2行あれば合算
  });
  return order.map(j => byJan[j]);
}

/* ---------- 記録 ---------- */
function submit_(body) {
  const records = body.records || [];
  if (!records.length) return { status: 'error', message: '記録するデータがありません' };

  const lock = LockService.getScriptLock(); // 複数人が同時に送っても崩れないように
  lock.waitLock(30000);
  try {
    const sh = getLogSheet_(body.sessionStartedAt);
    const width = Math.max(sh.getLastColumn(), LOG_HEADER.length); // 右側に自分で足した列（備考など）も一緒に動かす
    const n = sh.getLastRow() - 1;
    const data = n > 0 ? sh.getRange(2, 1, n, width).getValues() : [];

    // 圏外からの再送などで同じデータが2回届いても、二重記録しない（1件ごとのIDで判定）
    const seen = new Set(data.map(r => String(r[C.SUBID])));
    const fresh = records.filter(r => !seen.has(String(r.id || '')));
    if (!fresh.length) return { status: 'success', duplicated: true, count: 0, team: summarize_(data) };

    // 既存の行を「商品（＋場所）」ごとにまとめる。並びは最初に記録された順
    const order = [], groups = {};
    data.forEach(row => {
      const k = key_(row[C.JAN], row[C.LOC]);
      if (!groups[k]) { groups[k] = []; order.push(k); }
      groups[k].push(row);
    });

    // 新しい行を、同じ商品のグループの一番下に追記
    const now = new Date();
    const staff = String(body.staff || '').trim() || '未設定';
    fresh.forEach(r => {
      const loc = r.location || body.location || '';
      const k = key_(r.jan, loc);
      if (!groups[k]) { groups[k] = []; order.push(k); }
      const g = groups[k];
      const prev = g.length ? g[g.length - 1] : null;
      const actual = Number(r.actual) || 0;
      const row = new Array(width).fill('');
      row[C.TIME] = now;
      row[C.STAFF] = staff;
      row[C.LOC] = loc;
      row[C.JAN] = String(r.jan);
      row[C.NAME] = r.name || '';
      row[C.SYS] = Number(r.system) || 0;
      row[C.ACT] = actual;
      row[C.DIFF] = Number(r.diff) || 0;
      row[C.TIMES] = g.length + 1;
      row[C.PREV] = prev ? actual - (Number(prev[C.ACT]) || 0) : '';
      row[C.SESSION] = body.sessionId || '';
      row[C.SUBID] = r.id || '';
      g.push(row);
    });

    // 並べ直したデータと、担当者ごとの背景色・差異の文字色をまとめて書き込む
    const out = [];
    order.forEach(k => groups[k].forEach(row => out.push(row)));
    const colors = staffColors_(out.map(r => String(r[C.STAFF] || '未設定')));
    const bgs = out.map(r => new Array(width).fill(colors[String(r[C.STAFF] || '未設定')]));
    const fonts = out.map(r => {
      const f = new Array(width).fill('#1F2933');
      if (Number(r[C.DIFF])) f[C.DIFF] = '#C62828';
      if (r[C.PREV] !== '' && Number(r[C.PREV])) f[C.PREV] = '#C62828';
      return f;
    });

    const range = sh.getRange(2, 1, out.length, width);
    sh.getRange(2, C.JAN + 1, out.length, 1).setNumberFormat('@'); // JAN先頭の0を守る
    range.setValues(out).setBackgrounds(bgs).setFontColors(fonts);

    if (CONFIG.UPDATE_STOCK) {
      LOCATIONS.forEach(l => {
        const recs = fresh.filter(r => (r.location || body.location) === l);
        if (recs.length) updateStock_(l, recs);
      });
    }

    // 在庫管理ファイルの棚卸結果にも書き込む。失敗しても棚卸の記録そのものは成功扱い
    let link = null;
    try {
      link = pushNoDiff_(fresh, staff, body.location, now);
    } catch (err) {
      link = { ok: false, message: '在庫管理ファイルへの書き込みに失敗：' + String(err.message || err) };
      writeLinkStatus_(link.message);
    }
    return { status: 'success', count: fresh.length, team: summarize_(out), link: link };
  } finally {
    lock.releaseLock();
  }
}

// 担当者シートから色を取得。初めての担当者には次のパステルカラーを割り当てて追加
function staffColors_(names) {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(CONFIG.STAFF_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.STAFF_SHEET);
    sh.getRange(1, 1, 1, 2).setValues([['担当者', '← 名前のセルの背景色を変えると、次の送信から記録の色も変わります']])
      .setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.setColumnWidth(1, 160);
  }
  const map = {};
  const n = sh.getLastRow() - 1;
  if (n > 0) {
    const vals = sh.getRange(2, 1, n, 1).getValues();
    const bgs = sh.getRange(2, 1, n, 1).getBackgrounds();
    vals.forEach((v, i) => { const name = String(v[0]).trim(); if (name) map[name] = bgs[i][0]; });
  }
  let count = Object.keys(map).length;
  [...new Set(names)].forEach(name => {
    if (map[name]) return;
    const color = name === '未設定' ? '#F2F2F2' : PASTELS[count % PASTELS.length];
    sh.appendRow([name]);
    sh.getRange(sh.getLastRow(), 1).setBackground(color);
    map[name] = color;
    count++;
  });
  return map;
}

function updateStock_(location, records) {
  const sh = SpreadsheetApp.getActive().getSheetByName(CONFIG.MASTER_SHEET);
  const col = location === '倉庫' ? CONFIG.COL_WAREHOUSE : CONFIG.COL_STORE;
  const last = sh.getLastRow();
  if (last <= CONFIG.HEADER_ROWS) return;
  const n = last - CONFIG.HEADER_ROWS;
  const jans = sh.getRange(CONFIG.HEADER_ROWS + 1, CONFIG.COL_JAN, n, 1).getValues().map(r => janToString_(r[0]));
  const stockRange = sh.getRange(CONFIG.HEADER_ROWS + 1, col, n, 1);
  const stock = stockRange.getValues();
  const index = {};
  jans.forEach((j, i) => { if (j) index[j] = i; });
  records.forEach(r => {
    const i = index[String(r.jan)];
    if (i !== undefined) stock[i][0] = Number(r.actual) || 0;
  });
  stockRange.setValues(stock);
}

/* ---------- 在庫管理ファイルとの連携 ---------- */
// 連携設定シート：B2 に在庫管理ファイルのURL、B3 に書き込むタブ名、B5 に最後の連携結果
function getLinkSettings_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(CONFIG.LINK_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.LINK_SHEET);
    sh.getRange(1, 1, 5, 3).setValues([
      ['項目', '値', '説明'],
      ['在庫管理ファイルのURL', '', '毎月、その月の在庫管理ファイル（Googleスプレッドシート形式）のURLを貼る。空欄なら連携しない'],
      ['書き込むタブ名', CONFIG.LINK_TAB_DEFAULT, '在庫管理ファイルの棚卸結果タブの名前'],
      ['', '', ''],
      ['最後の連携結果', '', '（自動で記入）']
    ]);
    sh.getRange('A1:C1').setFontWeight('bold').setBackground('#4A5568').setFontColor('#FFFFFF');
    sh.getRange('B2:B3').setBackground('#FFF2CC');
    sh.setColumnWidth(1, 170); sh.setColumnWidth(2, 420); sh.setColumnWidth(3, 520);
  }
  const v = sh.getRange('B2:B3').getValues();
  return { sheet: sh, url: String(v[0][0] || '').trim(), tab: String(v[1][0] || '').trim() || CONFIG.LINK_TAB_DEFAULT };
}

function writeLinkStatus_(msg) {
  try {
    const sh = SpreadsheetApp.getActive().getSheetByName(CONFIG.LINK_SHEET);
    if (sh) sh.getRange('B5').setValue(Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy/MM/dd HH:mm') + '　' + msg);
  } catch (e) { /* 結果の記入に失敗しても棚卸は止めない */ }
}

// 確定した数を、在庫管理ファイルの棚卸結果タブに書き込む（LINK_ONLY_NO_DIFF が true なら差異0だけ）
// 列：棚卸日 / 場所 / 商品コード / 商品名（確認用）/ 数量 / 担当
// 同じ「商品コード＋場所」の行がすでにあれば上書きする（実棚が二重に数えられないように）
function pushNoDiff_(records, staff, defaultLoc, now) {
  const onlyZero = CONFIG.LINK_ONLY_NO_DIFF;
  const targets = onlyZero ? records.filter(r => (Number(r.diff) || 0) === 0) : records.slice();
  const cfg = getLinkSettings_();
  if (!cfg.url) return { ok: true, count: 0, message: '連携先が未設定のため書き込みなし' };
  if (!targets.length) return { ok: true, count: 0, message: onlyZero ? '差異0の記録なし' : '記録なし' };

  const book = SpreadsheetApp.openByUrl(cfg.url);
  const sh = book.getSheetByName(cfg.tab);
  if (!sh) throw new Error('在庫管理ファイルにタブ「' + cfg.tab + '」がありません');

  const last = sh.getLastRow();
  const data = last > 1 ? sh.getRange(2, 1, last - 1, 6).getValues() : [];
  const index = {};
  data.forEach((row, i) => { const k = janToString_(row[2]) + '|' + String(row[1]); if (janToString_(row[2])) index[k] = i; });

  const appended = [], appendedIndex = {};
  let updated = 0;
  targets.forEach(r => {
    const loc = r.location || defaultLoc || '';
    const jan = janToString_(r.jan);
    const code = /^\d{1,15}$/.test(jan) ? Number(jan) : jan; // 在庫管理ファイルの商品コード（数値）と合わせる
    const row = [now, loc, code, r.name || '', Number(r.actual) || 0, staff];
    const k = jan + '|' + loc;
    if (index[k] !== undefined) { data[index[k]] = row; updated++; }              // 既にある行を上書き
    else if (appendedIndex[k] !== undefined) { appended[appendedIndex[k]] = row; } // 同じ送信内で2回目
    else { appendedIndex[k] = appended.length; appended.push(row); }
  });

  if (data.length) sh.getRange(2, 1, data.length, 6).setValues(data);
  if (appended.length) sh.getRange(data.length + 2, 1, appended.length, 6).setValues(appended);
  const total = data.length + appended.length;
  if (total) {
    sh.getRange(2, 1, total, 1).setNumberFormat('yyyy/mm/dd');
    sh.getRange(2, 3, total, 1).setNumberFormat('0');
  }
  const msg = `${onlyZero ? '差異0の記録' : '棚卸の記録'}を ${targets.length} 件書き込み（追加 ${appended.length} 件・上書き ${updated} 件）`;
  writeLinkStatus_(msg);
  return { ok: true, count: targets.length, message: msg };
}

/* ---------- スプレッドシートのメニュー（このファイルを開くと「在庫管理」メニューが出ます） ---------- */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('在庫管理')
    .addItem('スマレジの取引明細CSVを取り込む', 'showSmaregiImport')
    .addItem('棚卸の進み具合を確認', 'showProgress')
    .addItem('イベントの集計を更新', 'refreshEventSheets')
    .addSeparator()
    .addItem('翌月の在庫管理ファイルを作る', 'createNextMonth')
    .addSeparator()
    .addItem('自動実行を設定（毎朝の精査・月初の締め）', 'setupAutomation')
    .addItem('自動実行を止める', 'stopAutomation')
    .addToUi();
}

function linkedBook_() {
  const cfg = getLinkSettings_();
  if (!cfg.url) throw new Error('「連携設定」B2 に在庫管理ファイルのURLを入れてください');
  return SpreadsheetApp.openByUrl(cfg.url);
}

// 集計タブのチェック欄と合計を読む（数値で返す。読めない欄は null）
function readSummary_(book) {
  const sx = book.getSheetByName('集計');
  const v = sx.getRange('A1:N40').getValues();
  const num = x => (x === '' || x === null || isNaN(Number(x)) ? null : Number(x));
  const find = label => { const r = v.find(row => String(row[0]).indexOf(label) === 0); return r ? num(r[1]) : null; };
  const total = v.find(row => row[0] === '合計') || [];
  const grand = v.find(row => row[0] === '全体合計') || [];
  // キャラ別・区分別の表（21行目以降）：キャラ名は各ブロックの1行目にだけある
  const byChara = [];
  let chara = '';
  v.forEach(row => {
    if (row[0] && row[0] !== '全体合計' && ['PT在庫', '対象外', '委託在庫', '計'].indexOf(row[1]) >= 0) chara = row[0];
    if (chara && row[1] === '計') byChara.push({ chara: chara, openQty: num(row[2]), openAmount: num(row[3]), purchaseQty: num(row[4]), purchaseAmount: num(row[5]), theory: num(row[6]), endQty: num(row[7]), endAmount: num(row[8]), diff: num(row[9]) });
  });
  return {
    title: String(v[0][0]),
    checks: {
      unknownSales: find('商品マスタにないコードのスマレジ売上'),
      unknownCounts: find('商品マスタにない商品コードの棚卸結果'),
      duplicateCodes: find('商品マスタで重複している商品コード'),
      diff: find('差異が出ている商品'),
      uncounted: find('まだ数えていない商品'),
      blank: find('棚卸結果で担当・数量が未記入')
    },
    endQty: num(total[11]), endAmount: num(total[12]),
    total: grand.length ? { openQty: num(grand[2]), openAmount: num(grand[3]), purchaseQty: num(grand[4]), purchaseAmount: num(grand[5]), theory: num(grand[6]), endQty: num(grand[7]), endAmount: num(grand[8]), diff: num(grand[9]) } : null,
    byChara: byChara
  };
}

// 精査：集計のチェックに加え、棚卸結果の数量の未記入・委託在庫の棚卸数の未入力などを調べる
// blockers   … 棚卸が終わっていない（翌月ファイルを作らない理由になる）
// warnings   … 確認してほしいが、締めは進めてよいもの（差異・担当の未記入など）
// dataIssues … 月の途中でも直すべきデータの問題（新商品の登録漏れ・コード重複）。毎朝の精査で通知する
function inspect_() {
  const book = linkedBook_();
  const s = readSummary_(book);
  const blockers = [], warnings = [], dataIssues = [];
  const add = (list, n, msg) => { if (n === null) list.push(msg.replace('{n}', '?') + '（読み取れません）'); else if (n) list.push(msg.replace('{n}', n)); };
  add(dataIssues, s.checks.unknownSales, 'スマレジ売上に、商品マスタにないコードが {n} 行あります（新商品の登録漏れ）');
  add(dataIssues, s.checks.duplicateCodes, '商品マスタで商品コードが重複している行が {n} 行あります');
  add(blockers, s.checks.uncounted, 'まだ数えていない商品が {n} 件あります');
  add(blockers, s.checks.unknownCounts, '棚卸結果に、商品マスタにないコードが {n} 行あります');

  // 棚卸結果：数量が空欄の行は期末数が出ないので止める。担当だけ空欄は注意のみ
  const res = book.getSheetByName(CONFIG.LINK_TAB_DEFAULT);
  let qtyBlank = 0, staffBlank = 0;
  if (res && res.getLastRow() > 1) {
    res.getRange(2, 1, res.getLastRow() - 1, 6).getValues().forEach(r => {
      if (r[2] === '') return;
      if (r[4] === '') qtyBlank++;
      else if (r[5] === '') staffBlank++;
    });
  }
  add(blockers, qtyBlank, '棚卸結果で数量が未記入の行が {n} 行あります');
  add(warnings, s.checks.diff, '理論値と棚卸の数に差異がある商品が {n} 件あります（数え直し済みなら、そのまま締めて大丈夫です）');
  add(warnings, staffBlank, '棚卸結果で担当が未記入の行が {n} 行あります');

  const it = book.getSheetByName('委託在庫');
  let consignBlank = 0;
  if (it && it.getLastRow() > 1) {
    it.getRange(2, 1, it.getLastRow() - 1, 11).getValues().forEach(r => {
      if ((r[1] !== '' || r[2] !== '') && Number(r[9]) && r[10] === '') consignBlank++;
    });
  }
  add(warnings, consignBlank, '委託在庫で、理論値があるのに棚卸数が空欄の商品が {n} 件あります（委託先の数を入れてください。空欄のままなら理論値で引き継ぎます）');

  const issues = blockers.concat(dataIssues, warnings);
  return { status: 'success', file: book.getName(), url: book.getUrl(), month: String(book.getSheetByName('設定').getRange('B2').getDisplayValue()),
           summary: s, blockers: blockers, warnings: warnings, dataIssues: dataIssues, issues: issues,
           ok: blockers.length === 0, checkedAt: new Date().toISOString() };
}

function showProgress() {
  const r = inspect_();
  const s = r.summary;
  const fmt = n => (n === null ? '?' : Number(n).toLocaleString('ja-JP'));
  SpreadsheetApp.getUi().alert(s.title,
    (r.issues.length ? '確認が必要なこと：\n・' + r.issues.join('\n・') : '問題は見つかりませんでした') +
    `\n\n期末数（数えた数の合計）：${fmt(s.endQty)}\n期末在庫高：${fmt(s.endAmount)} 円`, SpreadsheetApp.getUi().ButtonSet.OK);
}

// 翌月ファイルの名前などを決める
function nextMonthPlan_(src) {
  const cur = parseMonth_(src.getSheetByName('設定').getRange('B2').getValue());
  if (!cur) throw new Error('在庫管理ファイルの「設定」B2 の対象月が読めません（例：2026年11月）');
  const next = new Date(cur.getFullYear(), cur.getMonth() + 1, 1);
  return { next: next, label: next.getFullYear() + '年' + (next.getMonth() + 1) + '月',
           name: '在庫管理_' + Utilities.formatDate(next, Session.getScriptTimeZone(), 'yyyy-MM') };
}

// メニューから：確認してから翌月のファイルを作る
function createNextMonth() {
  const ui = SpreadsheetApp.getUi();
  const src = linkedBook_();
  const plan = nextMonthPlan_(src);
  const r = inspect_();
  const fmt = n => (n === null ? '?' : Number(n).toLocaleString('ja-JP'));
  const warn = r.issues.length ? '\n\n⚠ 確認が必要なこと：\n・' + r.issues.join('\n・') + '\n（数えていない商品は期首0個として引き継がれます）' : '';
  const ok = ui.alert('翌月のファイルを作成',
    `「${src.getName()}」をコピーして「${plan.name}」（${plan.label}）を作ります。\n` +
    `期首在庫は今月の期末数 ${fmt(r.summary.endQty)}・${fmt(r.summary.endAmount)} 円 になります。${warn}\n\n続けますか？`, ui.ButtonSet.OK_CANCEL);
  if (ok !== ui.Button.OK) return;
  const res = rollover_(src, plan);
  ui.alert('作成しました',
    `「${res.name}」を作り、棚卸アプリの書き込み先も切り替えました。\n\n${res.url}\n\n` +
    `棚卸アプリでは「設定 → 新しい棚卸を始める」を押してから使ってください。`, ui.ButtonSet.OK);
}

// 今月の在庫管理ファイルをコピーして翌月分を作る（メニューからも n8n からも使う）
// 期首在庫 ← 今月の期末（棚卸の数）、委託在庫の期首 ← 棚卸数、入力用タブは空に、連携先も新しいファイルへ
function rollover_(src, plan) {
  const file = DriveApp.getFileById(src.getId());
  const parents = file.getParents();
  const folder = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
  // 二重に作らない（n8n の再実行などに備える）
  if (folder.getFilesByName(plan.name).hasNext()) throw new Error(`「${plan.name}」はすでにあります。作り直す場合は古いファイルの名前を変えてください`);
  const copy = file.makeCopy(plan.name, folder);
  const nb = SpreadsheetApp.openById(copy.getId());

  // 1) 期首在庫 ← 今月の 期末数・期末在庫高（月次在庫 C:商品コード E:商品名 U:期末数 V:期末在庫高）
  const mo = src.getSheetByName(CONFIG.MONTHLY_TAB);
  const mv = mo.getRange(2, 1, Math.max(mo.getLastRow() - 1, 1), 22).getValues();
  const opening = mv.filter(r => r[0] !== '' && r[2] !== '' && Number(r[20]))
    .map(r => [r[2], r[4], Number(r[20]) || 0, Number(r[21]) || 0]);
  const op = nb.getSheetByName('期首在庫');
  if (op.getLastRow() > 1) op.getRange(2, 1, op.getLastRow() - 1, 4).clearContent();
  if (opening.length) {
    if (opening.length + 1 > op.getMaxRows()) op.insertRowsAfter(op.getMaxRows(), opening.length + 1 - op.getMaxRows());
    op.getRange(2, 1, opening.length, 4).setValues(opening);
    op.getRange(2, 1, opening.length, 1).setNumberFormat('0');
  }

  // 2) 委託在庫：期首数 ← 棚卸数（空欄なら理論値）、入荷・売上・返品・棚卸数は空に
  const it = nb.getSheetByName('委託在庫');
  if (it && it.getLastRow() > 1) {
    const n = it.getLastRow() - 1;
    const v = it.getRange(2, 1, n, 11).getValues(); // A..K
    const ef = v.map(r => {
      if (r[1] === '' && r[2] === '') return [r[4], r[5], r[6], r[7], r[8]];
      const qty = r[10] === '' ? (Number(r[9]) || 0) : (Number(r[10]) || 0);
      return [qty, qty * (Number(r[3]) || 0), 0, 0, 0];
    });
    it.getRange(2, 5, n, 5).setValues(ef);
    it.getRange(2, 11, n, 1).clearContent();
  }

  // 3) 入力用タブを空にする（見出しは残す）
  CONFIG.CLEAR_TABS.forEach(t => {
    const sh = nb.getSheetByName(t);
    if (sh && sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).clearContent();
  });

  // 4) 対象月を変え、棚卸アプリの書き込み先を新しいファイルにする
  nb.getSheetByName('設定').getRange('B2').setValue(plan.label);
  const cfg = getLinkSettings_();
  cfg.sheet.getRange('B2').setValue(nb.getUrl());
  writeLinkStatus_(`連携先を「${plan.name}」に切り替えました`);
  return { name: plan.name, url: nb.getUrl(), label: plan.label, openingItems: opening.length, previous: src.getName() };
}

/* ---------- n8n などから呼ぶ管理用の窓口（POST・管理用合言葉が必要） ---------- */
// body: { action: 'admin', adminToken, op: 'inspect' | 'import_smaregi' | 'rollover', ... }
function admin_(body) {
  if (!CONFIG.ADMIN_TOKEN || String(body.adminToken || '') !== CONFIG.ADMIN_TOKEN) return { status: 'error', message: '管理用の合言葉が違います' };
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    if (body.op === 'inspect') return inspect_();

    if (body.op === 'import_smaregi') {
      // csvBase64：CSVファイルをBase64にしたもの（文字コードは自動判定）／csv：文字列そのまま
      let text = body.csv;
      if (!text && body.csvBase64) {
        const bytes = Utilities.base64Decode(String(body.csvBase64));
        text = Utilities.newBlob(bytes).getDataAsString('UTF-8');
        if (text.indexOf('�') >= 0) text = Utilities.newBlob(bytes).getDataAsString('Shift_JIS');
      }
      if (!text) return { status: 'error', message: 'CSVがありません（csv か csvBase64 を送ってください）' };
      const msg = importSmaregiCsv(text);
      return { status: 'success', message: msg, fileName: body.fileName || '' };
    }

    if (body.op === 'rollover') return tryRollover_(body.expectMonth, body.force);
    return { status: 'error', message: '不明な op です：' + body.op };
  } finally {
    lock.releaseLock();
  }
}

// 締めと翌月ファイル作成を試す（自動実行・管理用窓口で共通）
// expectMonth：作る月（'2026-12' など）。今の連携先の翌月と違えば何もしない（作成済みのはず）
function tryRollover_(expectMonth, force) {
  const src = linkedBook_();
  const plan = nextMonthPlan_(src);
  if (expectMonth && Utilities.formatDate(plan.next, Session.getScriptTimeZone(), 'yyyy-MM') !== String(expectMonth)) {
    return { status: 'skipped', message: `今の連携先の翌月は ${plan.label} です。${expectMonth} ではないので作りませんでした（もう作成済みかもしれません）` };
  }
  const r = inspect_();
  if (!r.ok && !force) {
    return { status: 'blocked', message: '棚卸が終わっていないため、翌月のファイルはまだ作っていません', issues: r.blockers, warnings: r.warnings.concat(r.dataIssues), inspect: r };
  }
  const res = rollover_(src, plan);
  return { status: 'success', message: `「${res.name}」を作り、棚卸アプリの書き込み先を切り替えました`, result: res, closing: r.summary,
           warnings: r.warnings.concat(r.dataIssues), forced: !r.ok };
}

/* ---------- 自動実行（時間主導型トリガー。Google のサーバーで動くので、パソコンの電源は不要） ---------- */
const AUTO_HANDLERS = ['autoInspect', 'autoRollover', 'autoImportCsv']; // autoImportCsv は廃止（以前の設定を消すために残す）

// メニューから：自動実行を設定（何度押しても、古い設定を消して作り直すだけ）
function setupAutomation() {
  const ui = SpreadsheetApp.getUi();
  removeAutoTriggers_();
  ScriptApp.newTrigger('autoInspect').timeBased().everyDays(1).atHour(CONFIG.AUTO_INSPECT_HOUR).inTimezone('Asia/Tokyo').create();
  ScriptApp.newTrigger('autoRollover').timeBased().everyDays(1).atHour(CONFIG.AUTO_ROLLOVER_HOUR).inTimezone('Asia/Tokyo').create();
  // 設定した月の翌月から自動で締める（設定した直後に、思わぬタイミングでファイルが作られないように）
  const now = new Date();
  const from = Utilities.formatDate(new Date(now.getFullYear(), now.getMonth() + 1, 1), 'Asia/Tokyo', 'yyyy-MM');
  SCRIPT_PROPS.setProperty('AUTO_ROLLOVER_FROM', from);
  writeLinkStatus_('自動実行を設定しました');
  ui.alert('自動実行を設定しました',
    `・毎朝${CONFIG.AUTO_INSPECT_HOUR}時ごろ：在庫管理ファイルを精査し、新商品の登録漏れなどがあれば通知\n` +
    `・毎月1日〜${CONFIG.ROLLOVER_UNTIL_DAY}日の${CONFIG.AUTO_ROLLOVER_HOUR}時ごろ：棚卸が終わっていれば締めて翌月ファイルを作成（${from} から）\n\n` +
    `通知先：${notifyTargetLabel_()}\n\nスマレジの売上は、メニュー「スマレジの取引明細CSVを取り込む」から取り込んでください。`, ui.ButtonSet.OK);
}

function stopAutomation() {
  const n = removeAutoTriggers_();
  writeLinkStatus_('自動実行を止めました');
  SpreadsheetApp.getUi().alert(`自動実行を止めました（${n} 件）`);
}

function removeAutoTriggers_() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(t => {
    if (AUTO_HANDLERS.indexOf(t.getHandlerFunction()) >= 0) { ScriptApp.deleteTrigger(t); n++; }
  });
  return n;
}

// 毎朝：月の途中でも直すべきデータの問題（登録漏れ・コード重複）があれば通知
function autoInspect() {
  runAuto_('毎朝の精査', () => {
    const r = inspect_();
    if (!r.dataIssues.length) return;
    notify_('確認が必要なデータがあります', `${r.month}（${r.file}）\n・` + r.dataIssues.join('\n・') + '\n\n' + r.url);
  });
}

// 毎日9時：1日〜7日だけ、棚卸が終わっていれば締めて翌月ファイルを作る
function autoRollover() {
  runAuto_('月初の締め', () => {
    const now = new Date();
    if (now.getDate() > CONFIG.ROLLOVER_UNTIL_DAY) return;
    const month = Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy-MM');
    const from = SCRIPT_PROPS.getProperty('AUTO_ROLLOVER_FROM') || '';
    if (from && month < from) return;
    const r = withLock_(() => tryRollover_(month, false));
    if (r.status === 'skipped') return;
    const yen = n => (n === null || n === undefined ? '?' : Number(n).toLocaleString('ja-JP'));
    const lines = [];
    if (r.status === 'success') {
      const t = (r.closing && r.closing.total) || {};
      lines.push(`✅ ${r.result.previous} を締めて、${r.result.name} を作りました`);
      lines.push(`期末（＝翌月の期首）：${yen(t.endQty)} 個・${yen(t.endAmount)} 円`);
      ((r.closing && r.closing.byChara) || []).forEach(c => lines.push(`　${c.chara}：${yen(c.endQty)} 個・${yen(c.endAmount)} 円（理論値との差 ${yen(c.diff)}）`));
      if (r.warnings.length) lines.push('', '参考：', '・' + r.warnings.join('\n・'));
      lines.push('', '棚卸アプリでは、次の棚卸の前に「設定 → 新しい棚卸を始める」を押してください', r.result.url);
      notify_('月初の締めが終わりました', lines.join('\n'));
    } else {
      lines.push(`⚠ ${r.message}。次を確認してください`, '・' + r.issues.join('\n・'));
      if (r.warnings.length) lines.push('', '参考：', '・' + r.warnings.join('\n・'));
      lines.push('', `${CONFIG.ROLLOVER_UNTIL_DAY}日まで毎朝${CONFIG.AUTO_ROLLOVER_HOUR}時に自動でやり直します。すぐ作るときは、棚卸ファイルのメニュー「在庫管理 → 翌月の在庫管理ファイルを作る」から`);
      if (r.inspect && r.inspect.url) lines.push(r.inspect.url);
      notify_('翌月ファイルをまだ作っていません', lines.join('\n'));
    }
  });
}

// 自動実行の共通処理：エラーが出たら通知する
function runAuto_(name, fn) {
  try { fn(); } catch (e) {
    try { notify_(`${name}でエラー`, String(e.message || e)); } catch (e2) { /* 通知もできない時はあきらめる */ }
    writeLinkStatus_(`${name}でエラー：${e.message || e}`);
  }
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}

// 通知：スクリプト プロパティ SLACK_WEBHOOK_URL があれば Slack、なければこのスクリプトの持ち主にメール
function notify_(subject, text) {
  const hook = SCRIPT_PROPS.getProperty('SLACK_WEBHOOK_URL');
  if (hook) {
    UrlFetchApp.fetch(hook, { method: 'post', contentType: 'application/json',
      payload: JSON.stringify({ text: `【在庫管理】${subject}\n${text}` }), muteHttpExceptions: true });
    return;
  }
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(), `【在庫管理】${subject}`, text);
}

function notifyTargetLabel_() {
  return SCRIPT_PROPS.getProperty('SLACK_WEBHOOK_URL') ? 'Slack（SLACK_WEBHOOK_URL）' : `メール（${Session.getEffectiveUser().getEmail()}）`;
}

function parseMonth_(v) {
  if (v instanceof Date) return new Date(v.getFullYear(), v.getMonth(), 1);
  const m = String(v).match(/(\d{4})\D+(\d{1,2})/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, 1) : null;
}

/* ---------- スマレジの取引明細CSVの取り込み ---------- */
function showSmaregiImport() {
  const html = HtmlService.createHtmlOutput(`
    <div style="font-family:sans-serif;font-size:14px;line-height:1.6">
      <p>スマレジの管理画面からダウンロードした<b>取引明細CSV</b>を選んでください。<br>
      在庫管理ファイルの「スマレジ売上」タブの下に追加します。すでに入っている明細（取引ID＋取引明細IDが同じもの）は飛ばすので、期間が重なっても大丈夫です。</p>
      <input type="file" id="f" accept=".csv,text/csv">
      <p><button id="b" onclick="go()" style="font-size:14px;padding:6px 16px">取り込む</button></p>
      <div id="msg" style="white-space:pre-wrap"></div>
    </div>
    <script>
      async function go(){
        const file = document.getElementById('f').files[0];
        const msg = document.getElementById('msg');
        if(!file){ msg.textContent = 'ファイルを選んでください'; return; }
        const buf = await file.arrayBuffer();
        let text = new TextDecoder('utf-8').decode(buf);
        if(text.indexOf('\\uFFFD') >= 0) text = new TextDecoder('shift_jis').decode(buf); // スマレジのCSVはShift_JISのことが多い
        document.getElementById('b').disabled = true;
        msg.textContent = '取り込み中…';
        google.script.run
          .withSuccessHandler(m => { msg.textContent = m; document.getElementById('b').disabled = false; })
          .withFailureHandler(e => { msg.textContent = 'エラー：' + e.message; document.getElementById('b').disabled = false; })
          .importSmaregiCsv(text);
      }
    </script>`).setWidth(480).setHeight(300);
  SpreadsheetApp.getUi().showModalDialog(html, 'スマレジCSVの取り込み');
}

// メニュー・管理用窓口から：取り込んで結果の文を返す
function importSmaregiCsv(text) {
  return importSmaregiCsv_(text).message;
}

// CSVの「取引日時」（例 2026/11/29 19:20、2026-11-29 19:20:00）を日時にする。読めなければ null
function parseSmaregiTime_(v) {
  if (v instanceof Date) return v;
  const m = String(v || '').match(/(\d{4})\D(\d{1,2})\D(\d{1,2})(?:\D+(\d{1,2}):(\d{2}))?/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0)) : null;
}

// 取り込み本体。在庫管理ファイルの対象月（設定 B2）の取引だけを入れる
// 対象月より後の行は入れずに数だけ返す（翌月ファイルを作った後に同じCSVを取り込めば入る）
function importSmaregiCsv_(text) {
  const rows = Utilities.parseCsv(String(text).replace(/^﻿/, ''));
  if (rows.length < 2) throw new Error('CSVにデータがありません');
  const book = linkedBook_();
  const sh = book.getSheetByName(CONFIG.SMAREGI_TAB);
  if (!sh) throw new Error('在庫管理ファイルにタブ「' + CONFIG.SMAREGI_TAB + '」がありません');
  const month = parseMonth_(book.getSheetByName('設定').getRange('B2').getValue());
  const monthEnd = month ? new Date(month.getFullYear(), month.getMonth() + 1, 1) : null;

  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const csvHead = rows[0].map(h => String(h).trim());
  const pos = head.map(h => csvHead.indexOf(h));      // タブの各列が、CSVの何列目にあるか
  const need = ['預かり金', '商品コード', '数量', '取引ID', '取引明細ID'];
  const missing = need.filter(h => head.indexOf(h) < 0 || csvHead.indexOf(h) < 0);
  if (missing.length) throw new Error('CSVまたはタブに次の列がありません：' + missing.join('、') + '\n（取引明細のCSVを選んでいるか確認してください）');

  const iTx = head.indexOf('取引ID'), iLine = head.indexOf('取引明細ID');
  const last = sh.getLastRow();
  const seen = new Set();
  if (last > 1) sh.getRange(2, 1, last - 1, head.length).getValues()
    .forEach(r => seen.add(String(r[iTx]) + '|' + String(r[iLine])));

  const iTime = csvHead.indexOf('取引日時');
  const add = [];
  let skipped = 0, earlier = 0, later = 0;
  rows.slice(1).forEach(r => {
    if (r.every(c => c === '')) return;
    if (month && iTime >= 0) {
      const t = parseSmaregiTime_(r[iTime]);
      if (t && t < month) { earlier++; return; }
      if (t && t >= monthEnd) { later++; return; }
    }
    const row = pos.map(p => (p < 0 ? '' : toCell_(r[p])));
    const k = String(row[iTx]) + '|' + String(row[iLine]);
    if (seen.has(k)) { skipped++; return; }
    seen.add(k);
    add.push(row);
  });
  if (add.length) {
    const start = sh.getLastRow() + 1;
    if (start + add.length - 1 > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), start + add.length - 1 - sh.getMaxRows());
    sh.getRange(start, 1, add.length, head.length).setValues(add);
  }
  let msg = `${add.length} 行を追加しました（すでにあった ${skipped} 行は飛ばしました）`;
  const label = month ? `${month.getFullYear()}年${month.getMonth() + 1}月` : '';
  if (earlier) msg += `\n${label}より前の取引 ${earlier} 行は取り込んでいません`;
  if (later) msg += `\n${label}より後の取引 ${later} 行は取り込んでいません。翌月の在庫管理ファイルを作った後に、同じCSVをもう一度取り込んでください`;
  writeLinkStatus_('スマレジCSV：' + msg.split('\n')[0]);
  return { message: msg + '\n\n集計タブの「商品マスタにないコードのスマレジ売上」が0か確認してください。', added: add.length, later: later };
}

// 数字だけの値は数値にする（月次在庫のSUMIFSが数値で照合するため）。先頭0のコードは文字のまま
function toCell_(v) {
  const s = String(v == null ? '' : v).trim();
  if (/^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/* ---------- イベント物販 ---------- */
// イベントごとに「持ち出し → 毎日の締め（残数を数える） → 戻し」を記録し、スマレジの売上と照らし合わせる
// 「イベント物販管理」スプレッドシート（棚卸ファイルの「連携設定」B8 のURL。空なら棚卸ファイル自身）のシートを使う
//   イベント       … 一覧（1行＝1イベント）。端末ID を入れると、その端末の売上だけをイベントの売上として数える
//   持ち出し予定   … イベントごとに持っていく商品と予定数（任意）。アプリの持ち出しで予定数との差が出る
//   イベント記録   … アプリから届いた記録（持ち出し・締め・戻し）をすべて残す
//   EV_イベントID  … イベントごとの集計（商品ごとに 持ち出し・日別の売上と締め・差異・戻し・金額）
const EVENT = { LIST: 'イベント', PLAN: '持ち出し予定', LOG: 'イベント記録', SHEET_PREFIX: 'EV_' };
const EVENT_LIST_HEADER = ['イベントID', 'イベント名', '開始日', '終了日', '端末ID（任意）', '状態', '作成日時', '作成者', 'メモ'];
const EVENT_PLAN_HEADER = ['イベントID', 'JAN', '商品名（確認用）', '予定数', 'メモ'];
const EVENT_LOG_HEADER = ['記録日時', 'イベントID', 'イベント名', '種類', '日付', 'JAN', '商品名', '数量', '担当者', '送信ID'];
const EVENT_KINDS = ['持ち出し', '締め', '戻し'];

// イベント物販管理ファイル（連携設定 B8）。1回の実行の中では開き直さない
let EVENT_BOOK_CACHE = null;
function eventBook_() {
  if (EVENT_BOOK_CACHE) return EVENT_BOOK_CACHE;
  const cfg = getLinkSettings_();
  const url = String(cfg.sheet.getRange('B8').getValue() || '').trim();
  EVENT_BOOK_CACHE = url ? SpreadsheetApp.openByUrl(url) : SpreadsheetApp.getActive();
  return EVENT_BOOK_CACHE;
}

function eventSheet_(name, header) {
  const ss = eventBook_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold').setBackground('#5B3E96').setFontColor('#FFFFFF');
    sh.setFrozenRows(1);
  }
  return sh;
}

const ymd_ = d => Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy-MM-dd');
function toYmd_(v) {
  if (v instanceof Date) return ymd_(v);
  const t = parseSmaregiTime_(v);
  return t ? ymd_(t) : '';
}

// イベントの日付の一覧（開始日〜終了日）
function eventDays_(ev) {
  const days = [];
  const s = parseSmaregiTime_(ev.start), e = parseSmaregiTime_(ev.end || ev.start);
  if (!s) return days;
  for (let d = new Date(s.getTime()); d <= (e || s) && days.length < 14; d.setDate(d.getDate() + 1)) days.push(ymd_(d));
  return days;
}

function listEvents_() {
  const sh = eventSheet_(EVENT.LIST, EVENT_LIST_HEADER);
  const n = sh.getLastRow() - 1;
  if (n <= 0) return [];
  return sh.getRange(2, 1, n, EVENT_LIST_HEADER.length).getValues()
    .filter(r => r[0] !== '')
    .map(r => ({ id: String(r[0]), name: String(r[1]), start: toYmd_(r[2]), end: toYmd_(r[3]) || toYmd_(r[2]),
                 terminal: String(r[4]).trim(), status: String(r[5] || '準備中'), memo: String(r[8] || '') }))
    .map(ev => Object.assign(ev, { days: eventDays_(ev) }));
}

function findEvent_(id) {
  const ev = listEvents_().find(e => e.id === String(id || ''));
  if (!ev) throw new Error('イベントが見つかりません（' + id + '）。一覧を読み込み直してください');
  return ev;
}

// アプリから：イベントを作る（イベントIDは EV-yyyyMMdd-連番）
function createEvent_(body) {
  const name = String(body.name || '').trim();
  const start = parseSmaregiTime_(body.start), end = parseSmaregiTime_(body.end || body.start);
  if (!name) return { status: 'error', message: 'イベント名を入れてください' };
  if (!start || !end || end < start) return { status: 'error', message: '日付を正しく入れてください（終了日は開始日以降）' };
  return withLock_(() => {
    const sh = eventSheet_(EVENT.LIST, EVENT_LIST_HEADER);
    const base = 'EV-' + Utilities.formatDate(start, 'Asia/Tokyo', 'yyyyMMdd');
    const ids = listEvents_().map(e => e.id);
    let id = base, n = 1;
    while (ids.indexOf(id) >= 0) id = base + '-' + (++n);
    sh.appendRow([id, name, ymd_(start), ymd_(end), '', '準備中', new Date(), String(body.staff || ''), '']);
    sh.getRange(sh.getLastRow(), 3, 1, 2).setNumberFormat('@');
    return { status: 'success', event: findEvent_(id), events: listEvents_() };
  });
}

function finishEvent_(body) {
  return withLock_(() => {
    const sh = eventSheet_(EVENT.LIST, EVENT_LIST_HEADER);
    const ids = sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 1).getValues().map(r => String(r[0]));
    const i = ids.indexOf(String(body.eventId || ''));
    if (i < 0) return { status: 'error', message: 'イベントが見つかりません' };
    sh.getRange(i + 2, 6).setValue(body.reopen ? '開催中' : '終了');
    return { status: 'success', events: listEvents_() };
  });
}

// アプリから：持ち出し・締め・戻しの記録（1件ずつのIDで二重記録を防ぐ）
function eventSubmit_(body) {
  const records = body.records || [];
  if (!records.length) return { status: 'error', message: '記録するデータがありません' };
  const ev = findEvent_(body.eventId);
  if (ev.status === '終了') return { status: 'error', message: `「${ev.name}」は終了しています。記録できません` };
  return withLock_(() => {
    const sh = eventSheet_(EVENT.LOG, EVENT_LOG_HEADER);
    const n = sh.getLastRow() - 1;
    const seen = new Set(n > 0 ? sh.getRange(2, 10, n, 1).getValues().map(r => String(r[0])) : []);
    const now = new Date();
    const staff = String(body.staff || '').trim() || '未設定';
    const rows = records.filter(r => !seen.has(String(r.id || ''))).map(r => {
      const kind = EVENT_KINDS.indexOf(r.kind) >= 0 ? r.kind : '';
      if (!kind) throw new Error('記録の種類が正しくありません：' + r.kind);
      return [now, ev.id, ev.name, kind, kind === '締め' ? String(r.day || '') : '', String(r.jan), r.name || '', Number(r.qty) || 0, staff, r.id || ''];
    });
    if (rows.length) {
      const start = sh.getLastRow() + 1;
      sh.getRange(start, 6, rows.length, 1).setNumberFormat('@'); // JAN先頭の0を守る
      sh.getRange(start, 5, rows.length, 1).setNumberFormat('@');
      sh.getRange(start, 1, rows.length, EVENT_LOG_HEADER.length).setValues(rows);
      sh.getRange(start, 1, rows.length, 1).setNumberFormat('yyyy/mm/dd hh:mm');
      // 持ち出しが記録されたら「開催中」にする
      if (ev.status === '準備中') {
        const list = eventSheet_(EVENT.LIST, EVENT_LIST_HEADER);
        const ids = list.getRange(2, 1, list.getLastRow() - 1, 1).getValues().map(r => String(r[0]));
        list.getRange(ids.indexOf(ev.id) + 2, 6).setValue('開催中');
      }
    }
    let sheetMsg = '';
    try { buildEventSheet_(ev.id); } catch (e) { sheetMsg = '集計シートの更新に失敗：' + e.message; }
    return { status: 'success', count: rows.length, sheet: sheetMsg, ...eventStatus_(ev.id) };
  });
}

// イベントの状況：商品ごとの最新の 持ち出し数・日別の締め残数・戻し数（＋担当者）と、日別のスマレジ売上
function eventStatus_(eventId) {
  const ev = findEvent_(eventId);
  const items = {};
  const get = jan => (items[jan] = items[jan] || { out: null, closes: {}, ret: null, sales: {}, amount: {} });
  const sh = eventSheet_(EVENT.LOG, EVENT_LOG_HEADER);
  const n = sh.getLastRow() - 1;
  if (n > 0) {
    sh.getRange(2, 1, n, EVENT_LOG_HEADER.length).getValues().forEach(r => {
      if (String(r[1]) !== ev.id) return;
      const jan = janToString_(r[5]); if (!jan) return;
      const rec = { qty: Number(r[7]) || 0, staff: String(r[8]), time: r[0] instanceof Date ? r[0].toISOString() : '' };
      const it = get(jan);
      if (!it.name) it.name = String(r[6]);
      if (r[3] === '持ち出し') it.out = rec;                       // 後の記録で上書き（＝入力し直し）
      else if (r[3] === '締め') it.closes[toYmd_(r[4]) || String(r[4])] = rec;
      else if (r[3] === '戻し') it.ret = rec;
    });
  }
  // 持ち出し予定（予定数・まだ持ち出していない商品も一覧に出す）
  const plan = eventSheet_(EVENT.PLAN, EVENT_PLAN_HEADER);
  const pn = plan.getLastRow() - 1;
  if (pn > 0) {
    plan.getRange(2, 1, pn, 4).getValues().forEach(r => {
      if (String(r[0]).trim() !== ev.id) return;
      const jan = janToString_(r[1]); if (!jan) return;
      const it = get(jan);
      it.plan = (it.plan || 0) + (Number(r[3]) || 0);
      if (!it.name) it.name = String(r[2] || '');
    });
  }
  // スマレジ売上（在庫管理ファイル）：イベントの日付・端末の分
  let salesNote = '';
  try {
    const sales = eventSales_(ev);
    Object.keys(sales).forEach(jan => {
      if (!items[jan]) return; // 持ち出していない商品の売上は、イベントの集計に入れない
      items[jan].sales = sales[jan].qty;
      items[jan].amount = sales[jan].amount;
    });
    salesNote = sales.__days ? '' : 'スマレジの売上はまだ取り込まれていません';
    delete items.__days;
  } catch (e) { salesNote = 'スマレジの売上を読めませんでした：' + e.message; }
  return { event: ev, items: items, salesNote: salesNote, updatedAt: new Date().toISOString() };
}

// 在庫管理ファイルのスマレジ売上から、イベントの日付（＋端末ID）の売上を商品・日別に集計
function eventSales_(ev) {
  const out = {};
  const sh = linkedBook_().getSheetByName(CONFIG.SMAREGI_TAB);
  if (!sh || sh.getLastRow() < 2) return out;
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const c = name => head.indexOf(name);
  const iDep = c('預かり金'), iCode = c('商品コード'), iQty = c('数量'), iTime = c('取引日時'), iTerm = c('端末ID'), iPrice = c('販売単価');
  if (iCode < 0 || iQty < 0 || iTime < 0) return out;
  const days = new Set(ev.days);
  let any = false;
  sh.getRange(2, 1, sh.getLastRow() - 1, head.length).getValues().forEach(r => {
    const day = toYmd_(r[iTime]);
    if (!days.has(day)) return;
    if (ev.terminal && iTerm >= 0 && String(r[iTerm]).trim() !== ev.terminal) return;
    const jan = janToString_(r[iCode]); if (!jan) return;
    const sign = iDep >= 0 && Number(r[iDep]) < 0 ? -1 : 1; // 返品は差し引く
    const qty = sign * Math.abs(Number(r[iQty]) || 0);
    const o = out[jan] = out[jan] || { qty: {}, amount: {} };
    o.qty[day] = (o.qty[day] || 0) + qty;
    o.amount[day] = (o.amount[day] || 0) + qty * (iPrice >= 0 ? Number(r[iPrice]) || 0 : 0);
    any = true;
  });
  out.__days = any;
  return out;
}

// 在庫管理ファイルの商品マスタから原価を引く（商品コード → 原価）
function costMap_() {
  const sh = linkedBook_().getSheetByName('商品マスタ');
  const map = {};
  if (!sh || sh.getLastRow() < 2) return map;
  sh.getRange(2, 1, sh.getLastRow() - 1, 7).getValues().forEach(r => {
    const code = janToString_(r[2]);
    if (code) map[code] = Number(r[6]) || 0;
  });
  return map;
}

// イベントごとの集計シート「EV_イベントID」を作り直す
// 列：JAN / 商品名 / 原価 / 持ち出し数 / 持ち出し原価額 / 日ごとに（売上数・売上金額・見込み残・締め残・差異）/ 戻し数 / 戻し差異 / 売上数計 / 売上金額計
// 見込み残 ＝ 前日の締め残（初日は持ち出し数）− その日の売上数。差異 ＝ 締め残 − 見込み残（マイナスは足りない）
function buildEventSheet_(eventId) {
  const st = eventStatus_(eventId);
  const ev = st.event;
  let cost = {};
  try { cost = costMap_(); } catch (e) { /* 在庫管理ファイルが読めない時は原価なし */ }
  const head = ['JAN', '商品名', '原価', '持ち出し予定数', '持ち出し数', '予定との差', '持ち出し原価額'];
  ev.days.forEach((d, i) => {
    const lbl = `${i + 1}日目(${d.slice(5).replace('-', '/')})`;
    head.push(`${lbl} 売上数`, `${lbl} 売上金額`, `${lbl} 見込み残`, `${lbl} 締め残`, `${lbl} 差異`);
  });
  head.push('戻し数', '戻し差異（戻し−最後の締め）', '売上数計', '売上金額計');

  const rows = Object.keys(st.items).sort((a, b) => (st.items[a].name || '').localeCompare(st.items[b].name || '', 'ja')).map(jan => {
    const it = st.items[jan];
    const out = it.out ? it.out.qty : 0;
    const unit = cost[jan] || 0;
    const planned = it.plan === undefined ? '' : it.plan;
    const row = [jan, it.name || '', unit, planned, it.out ? out : '', planned === '' ? '' : out - planned, it.out ? out * unit : ''];
    let prev = it.out ? out : null, lastClose = null, salesQty = 0, salesAmt = 0;
    ev.days.forEach(d => {
      const s = it.sales[d] || 0, a = it.amount[d] || 0;
      salesQty += s; salesAmt += a;
      const expect = prev === null ? '' : prev - s;
      const close = it.closes[d] ? it.closes[d].qty : '';
      row.push(s || '', a || '', expect, close, close === '' || expect === '' ? '' : close - expect);
      if (close !== '') { prev = close; lastClose = close; } else if (expect !== '') prev = expect;
    });
    const ret = it.ret ? it.ret.qty : '';
    row.push(ret, ret === '' || lastClose === null ? '' : ret - lastClose, salesQty || '', salesAmt || '');
    return row;
  });
  // 合計行
  const total = head.map((h, i) => {
    if (i === 0) return '合計';
    if (i < 2) return '';
    if (i === 2) return '';
    const vals = rows.map(r => r[i]).filter(v => typeof v === 'number');
    return vals.length ? vals.reduce((a, b) => a + b, 0) : '';
  });

  const name = EVENT.SHEET_PREFIX + ev.id;
  const ss = eventBook_();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  sh.clear();
  const title = [[`${ev.name}（${ev.start}${ev.end !== ev.start ? '〜' + ev.end : ''}）　状態：${ev.status}　端末ID：${ev.terminal || '指定なし（その日のスマレジ売上すべて）'}`]];
  sh.getRange(1, 1).setValue(title[0][0]).setFontWeight('bold');
  sh.getRange(2, 1).setValue(st.salesNote || `更新：${Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm')}　見込み残＝前日の締め残（初日は持ち出し数）−その日の売上数／差異＝締め残−見込み残（マイナスは足りない）`).setFontColor('#5A6572');
  sh.getRange(3, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#5B3E96').setFontColor('#FFFFFF').setWrap(true);
  if (rows.length) {
    sh.getRange(4, 1, rows.length, 1).setNumberFormat('@');
    sh.getRange(4, 1, rows.length, head.length).setValues(rows);
    sh.getRange(4 + rows.length, 1, 1, head.length).setValues([total]).setFontWeight('bold').setBackground('#EFE9F8');
    sh.getRange(4, 3, rows.length + 1, head.length - 2).setNumberFormat('#,##0');
    // 差異のある所を赤字に
    const diffCols = head.map((h, i) => (/差異|予定との差/.test(h) ? i : -1)).filter(i => i >= 0);
    diffCols.forEach(ci => {
      const rng = sh.getRange(4, ci + 1, rows.length, 1);
      rng.setFontColors(rows.map(r => [typeof r[ci] === 'number' && r[ci] !== 0 ? '#C62828' : '#1F2933']));
    });
  }
  sh.setFrozenRows(3); sh.setFrozenColumns(2);
  sh.setColumnWidth(2, 220);
  return name;
}

// メニューから：終了していないイベント（と、指定があれば全部）の集計シートを作り直す
function refreshEventSheets() {
  const evs = listEvents_().filter(e => e.status !== '終了');
  const done = evs.map(e => buildEventSheet_(e.id));
  SpreadsheetApp.getUi().alert('イベントの集計を更新しました', done.length ? done.join('\n') : '開催中・準備中のイベントはありません（終了したイベントは「イベント」シートで状態を変えると更新できます）', SpreadsheetApp.getUi().ButtonSet.OK);
}

/* ---------- 全員のカウント状況 ---------- */
function teamStatus_(startedAt) {
  const sh = SpreadsheetApp.getActive().getSheetByName(logSheetName_(startedAt));
  if (!sh || sh.getLastRow() < 2) return [];
  return summarize_(sh.getRange(2, 1, sh.getLastRow() - 1, LOG_HEADER.length).getValues());
}

// 商品×場所ごとに、いちばん新しい記録だけを返す
function summarize_(rows) {
  const m = {};
  rows.forEach(r => {
    const jan = janToString_(r[C.JAN]);
    if (!jan) return;
    const k = jan + '|' + r[C.LOC];
    const t = r[C.TIME] instanceof Date ? r[C.TIME].getTime() : 0;
    if (!m[k] || t >= m[k].t) {
      m[k] = { jan: jan, location: String(r[C.LOC]), actual: Number(r[C.ACT]) || 0,
               staff: String(r[C.STAFF]), time: t ? new Date(t).toISOString() : '', times: Number(r[C.TIMES]) || 1, t: t };
    }
  });
  return Object.keys(m).map(k => { const x = m[k]; delete x.t; return x; });
}

/* ---------- 補助 ---------- */
function logSheetName_(startedAt) {
  const d = startedAt ? new Date(startedAt) : new Date();
  return CONFIG.LOG_PREFIX + Utilities.formatDate(isNaN(d) ? new Date() : d, Session.getScriptTimeZone(), 'yyyy-MM');
}

// 棚卸を始めた月のシート（月をまたいで作業しても同じシートに入る）
function getLogSheet_(startedAt) {
  const name = logSheetName_(startedAt);
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name, 0);
    sh.getRange(1, 1, 1, LOG_HEADER.length).setValues([LOG_HEADER])
      .setFontWeight('bold').setBackground('#4A5568').setFontColor('#FFFFFF');
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('yyyy/mm/dd hh:mm');
    sh.setColumnWidth(C.NAME + 1, 220);
  }
  return sh;
}

function key_(jan, loc) {
  const j = janToString_(jan);
  return CONFIG.GROUP_BY_LOCATION ? j + '|' + loc : j;
}

function janToString_(v) {
  if (v === '' || v === null) return '';
  if (typeof v === 'number') return v.toFixed(0);
  return String(v).trim();
}

function auth_(token) {
  return !!CONFIG.TOKEN && String(token || '') === CONFIG.TOKEN; // 未設定なら全て拒否
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

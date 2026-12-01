/**
 * 在庫管理・買い物リスト PWA — バックエンドAPI
 *
 * 使い方:
 *  1. スプレッドシートの「拡張機能 → Apps Script」にこのファイルを全文貼り付け
 *  2. setupSheets() を一度実行してシートを初期化
 *  3. 「サービス」から Google Sheets API (v4、識別子 Sheets) を追加
 *  4. デプロイ → 新しいデプロイ → ウェブアプリ
 *     （実行ユーザー: 自分 / アクセス: 全員）
 *
 * API_KEY を空文字以外にすると、リクエストに同じ key が必要になります。
 */
var API_KEY = '';

var SHEET_ITEMS = '品目マスタ';
var SHEET_LOG = '購入履歴';
var SHEET_STORES = '購入先マスタ';

var ITEM_HEADERS = [
  'id', '品名', 'カテゴリ', '購入先', '在庫数', '単位', '目標在庫数', '購入単位数',
  '緊急度', '買い物リスト', '購入期日', 'メモ', '更新日時', '削除', '画像ID', '購入予定数', '除外期限'
];
var LOG_HEADERS = ['日時', '品目ID', '品名', '購入数', '購入先', '購入後在庫', '単価', '購入ID'];
var STORE_HEADERS = ['店名', '表示順'];
// 由来が不明な従来の「不要」は手動指定として保護する。シートの同じ列で区別できる。
var AUTO_UNNEEDED = '不要（自動）';
var MANUAL_UNNEEDED = '不要（手動）';

// 品目の写真を保存するDriveフォルダ名。スプレッドシートと同じ場所（親フォルダ）に自動作成する。
var IMAGE_FOLDER_NAME = '在庫管理_画像';

// ---------------------------------------------------------------- エントリポイント

function doGet(e) {
  try {
    checkKey(e && e.parameter);
    return json({ ok: true, data: readAll() });
  } catch (err) {
    return json({ ok: false, error: String(err && err.message || err) });
  }
}

/**
 * フロントからは Content-Type: text/plain で送る（CORSプリフライト回避のため）。
 * body: { key, action, payload }
 */
function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var req = JSON.parse(e.postData.contents);
    checkKey(req);

    lock.waitLock(25000);

    var result;
    switch (req.action) {
      case 'upsertItems':   result = upsertItems(req.payload || []); break;
      case 'purchase':      result = recordPurchase(req.payload || {}); break;
      case 'syncV2':        result = syncBatch(req.payload || {}); break;
      case 'sync':
        // 旧版の購入は絶対在庫と履歴を別送する。書き込み前に止め、更新後の端末で再送する。
        if (req.payload && ((req.payload.items || []).length || (req.payload.logs || []).length)) {
          throw new Error('未送信の変更があります。アプリを閉じて最新版で開き、再同期してください。');
        }
        result = { data: readAll() };
        break;
      case 'appendLogs':    throw new Error('購入の記録には最新版のアプリが必要です。');
      case 'uploadImage':   result = uploadImage(req.payload || {}); break;
      default: throw new Error('unknown action: ' + req.action);
    }
    return json({ ok: true, data: result });
  } catch (err) {
    return json({ ok: false, error: String(err && err.message || err) });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}

function checkKey(obj) {
  if (!API_KEY) return;
  if (!obj || obj.key !== API_KEY) throw new Error('unauthorized');
}

function json(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------- 読み取り

function readAll() {
  return {
    items: readItems(),
    logs: readLogs(),
    stores: readStores(),
    serverTime: new Date().toISOString()
  };
}

function readItems() {
  var rows = getRows(SHEET_ITEMS, ITEM_HEADERS);
  return rows.map(function (r) {
    return {
      id: String(r['id'] || ''),
      name: String(r['品名'] || ''),
      category: String(r['カテゴリ'] || ''),
      stores: splitStores(r['購入先']),
      stock: numOrZero(r['在庫数']),
      unit: String(r['単位'] || ''),
      targetStock: emptyToNull(r['目標在庫数']),
      defaultQty: emptyToNull(r['購入単位数']),
      planQty: emptyToNull(r['購入予定数']),
      urgency: r['緊急度'] === AUTO_UNNEEDED || r['緊急度'] === MANUAL_UNNEEDED ? '不要' : String(r['緊急度'] || '通常'),
      autoUnneeded: r['緊急度'] === AUTO_UNNEEDED,
      legacyUnneeded: r['緊急度'] === '不要',
      onList: toBool(r['買い物リスト']),
      dueDate: toDateStr(r['購入期日']),
      memo: String(r['メモ'] || ''),
      updatedAt: toIso(r['更新日時']),
      deleted: toBool(r['削除']),
      imageId: emptyToNullStr(r['画像ID']),
      excludedUntil: emptyToNullStr(toDateStr(r['除外期限']))
    };
  }).filter(function (it) { return it.id && it.name; });
}

function readLogs() {
  var rows = getRows(SHEET_LOG, LOG_HEADERS);
  return rows.map(function (r) {
    return {
      at: toIso(r['日時']),
      purchaseId: emptyToNullStr(r['購入ID']),
      itemId: String(r['品目ID'] || ''),
      name: String(r['品名'] || ''),
      qty: numOrZero(r['購入数']),
      store: String(r['購入先'] || ''),
      stockAfter: numOrZero(r['購入後在庫']),
      unitPrice: emptyToNull(r['単価'])
    };
  }).filter(function (l) { return l.itemId && l.at; });
}

function readStores() {
  var rows = getRows(SHEET_STORES, STORE_HEADERS);
  return rows
    .filter(function (r) { return String(r['店名'] || '').trim(); })
    .map(function (r) {
      return { name: String(r['店名']).trim(), order: numOrZero(r['表示順']) };
    })
    .sort(function (a, b) { return a.order - b.order; });
}

/** ヘッダ行を見出しとして各行をオブジェクト化。列順が変わっても壊れないようにする。 */
function getRows(sheetName, expectedHeaders) {
  var sh = ss().getSheetByName(sheetName);
  if (!sh) return [];
  var values = sh.getDataRange().getValues();
  if (values.length < 2) return [];

  var header = values[0].map(function (h) { return String(h).trim(); });
  var out = [];
  for (var i = 1; i < values.length; i++) {
    var row = values[i];
    if (row.join('') === '') continue;
    var obj = {};
    for (var c = 0; c < header.length; c++) {
      if (header[c]) obj[header[c]] = row[c];
    }
    out.push(obj);
  }
  return out;
}

// ---------------------------------------------------------------- 書き込み

/**
 * Last-Write-Wins で品目を更新。
 * シート側の更新日時が受信データより新しければ書き込まない。
 * 戻り値には「勝った側の最新レコード」を返し、クライアントがそれで上書きできるようにする。
 */
function upsertItems(items) {
  var sh = ensureSheet(SHEET_ITEMS, ITEM_HEADERS);
  var values = sh.getDataRange().getValues();
  var header = values[0].map(function (h) { return String(h).trim(); });
  var colOf = {};
  header.forEach(function (h, i) { if (h) colOf[h] = i; });

  var rowOfId = {};
  for (var i = 1; i < values.length; i++) {
    var id = String(values[i][colOf['id']] || '');
    if (id) rowOfId[id] = i;
  }

  var applied = [];
  items.forEach(function (it) {
    if (!it || !it.id) return;
    var rowIdx = rowOfId[it.id];

    if (rowIdx === undefined) {
      sh.appendRow(itemToRow(it, header, null));
      applied.push({ id: it.id, result: 'inserted' });
      return;
    }

    var serverUpdated = toIso(values[rowIdx][colOf['更新日時']]);
    // 更新日時が空（＝シート直編集の可能性）またはクライアントが新しければ書き込む
    var serverStock = Number(values[rowIdx][colOf['在庫数']]);
    var repeatedStockEdit = serverUpdated === it.updatedAt && it.stock === serverStock;
    var stockChanged = it.baseStock !== undefined && it.stock !== undefined &&
      it.baseStock !== serverStock && !repeatedStockEdit;
    if (stockChanged || (serverUpdated && it.updatedAt && serverUpdated > it.updatedAt)) {
      applied.push({ id: it.id, result: 'rejected-stale' });
      return;
    }
    var row = itemToRow(it, header, values[rowIdx]);
    sh.getRange(rowIdx + 1, 1, 1, header.length).setValues([row]);
    applied.push({ id: it.id, result: 'updated' });
  });

  if (applied.length) SpreadsheetApp.flush(); // 次にロックを取る購入処理から最新在庫が見えるようにする
  return { applied: applied };
}

/**
 * クライアントから届いた品目データをシートの1行分の配列に変換する。
 *
 * 更新（existingRow が渡された）場合は、既存の行の値を土台にして、
 * it に実際に存在するフィールドだけを上書きする。it に無いフィールド（undefined）は
 * 既存値をそのまま残すため、キャッシュの古いクライアントや通信の欠落で
 * 一部フィールドが送られてこなくても、シート側のデータが消えることはない。
 * 新規追加（existingRow が null）の場合は、無いフィールドは空欄で作る。
 */
function itemToRow(it, header, existingRow) {
  var colOf = {};
  header.forEach(function (h, i) { colOf[h] = i; });
  var out = existingRow ? existingRow.slice() : header.map(function () { return ''; });

  function set(key, value) {
    if (colOf.hasOwnProperty(key)) out[colOf[key]] = value;
  }
  function has(field) { return it[field] !== undefined; }

  if (has('id')) set('id', it.id);
  if (has('name')) set('品名', it.name || '');
  if (has('category')) set('カテゴリ', it.category || '');
  if (has('stores')) set('購入先', (it.stores || []).join(','));
  if (has('stock')) set('在庫数', numOrZero(it.stock));
  if (has('unit')) set('単位', it.unit || '');
  if (has('targetStock')) set('目標在庫数', (it.targetStock === null || it.targetStock === '') ? '' : Number(it.targetStock));
  if (has('defaultQty')) set('購入単位数', (it.defaultQty === null || it.defaultQty === '') ? '' : Number(it.defaultQty));
  if (has('planQty')) set('購入予定数', (it.planQty === null || it.planQty === '') ? '' : Number(it.planQty));
  if (has('urgency') || has('autoUnneeded')) {
    var stored = out[colOf['緊急度']];
    var wasAuto = stored === AUTO_UNNEEDED;
    var urgency = has('urgency') ? it.urgency : (wasAuto || stored === MANUAL_UNNEEDED ? '不要' : stored);
    var auto = has('autoUnneeded') ? it.autoUnneeded === true : wasAuto;
    set('緊急度', urgency === '不要' ? (auto ? AUTO_UNNEEDED : (it.legacyUnneeded ? '不要' : MANUAL_UNNEEDED)) : urgency || '通常');
  }
  if (has('onList')) set('買い物リスト', it.onList ? true : false);
  if (has('dueDate')) set('購入期日', it.dueDate || '');
  if (has('memo')) set('メモ', it.memo || '');
  set('更新日時', it.updatedAt || new Date().toISOString());
  if (has('deleted')) set('削除', it.deleted ? true : false);
  if (has('imageId')) set('画像ID', it.imageId || '');
  if (has('excludedUntil')) set('除外期限', it.excludedUntil || '');

  if (it.listRule) {
    var base = existingRow || [];
    var choice = it.listRule.urgency;
    if (choice !== undefined && ['通常', '急ぎ', '必須', '不要', AUTO_UNNEEDED, MANUAL_UNNEEDED].indexOf(choice) < 0) {
      throw new Error('緊急度の選択を確認してください');
    }
    var decision = stockListState(
      choice === '不要' ? MANUAL_UNNEEDED : choice || base[colOf['緊急度']] || '通常', toBool(base[colOf['買い物リスト']]),
      numOrZero(out[colOf['在庫数']]), emptyToNull(out[colOf['目標在庫数']]), toDateStr(out[colOf['除外期限']]),
      choice === undefined && existingRow ? numOrZero(base[colOf['在庫数']]) : undefined
    );
    set('緊急度', decision.urgency);
    set('買い物リスト', decision.onList);
  }
  return out;
}

/** 購入・在庫編集・🎯を、現在のシートの手動指定と除外期限で確定する。 */
function stockListState(urgency, onList, stock, target, excludedUntil, previousStock) {
  if (urgency === '不要' || urgency === MANUAL_UNNEEDED) return { urgency: urgency, onList: false };
  if (stock <= 0) return { urgency: '必須', onList: true };
  var short = target > 0 && stock < target;
  var overstock = target > 0 && stock >= target * 1.2;
  if ((urgency === AUTO_UNNEEDED && !overstock) || (urgency === '必須' && previousStock <= 0)) urgency = '通常';
  if (overstock) return { urgency: AUTO_UNNEEDED, onList: false };
  if (excludedUntil && excludedUntil >= new Date().toISOString().slice(0, 10)) return { urgency: urgency, onList: false };
  return { urgency: urgency, onList: short || onList };
}

/** doPost のスクリプトロック内で実行する。履歴の購入IDが、応答消失後も残る受領証になる。 */
function recordPurchase(p) {
  if (typeof p.purchaseId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(p.purchaseId) || typeof p.itemId !== 'string' || !p.itemId ||
      typeof p.at !== 'string' || !isFinite(Date.parse(p.at))) throw new Error('購入ID・品目ID・日時を確認してください');
  if (p.store != null && typeof p.store !== 'string') throw new Error('購入先を確認してください');
  var logSheet = ensureSheet(SHEET_LOG, LOG_HEADERS);
  // 既存シートには不足する列だけを追記する。
  ensureColumns(SHEET_LOG, LOG_HEADERS);
  SpreadsheetApp.flush();
  var history = logSheet.getDataRange().getValues();
  var logHeader = history[0].map(function (h) { return String(h).trim(); });
  var idCol = logHeader.indexOf('購入ID');
  function samePurchase(row) {
    return String(row[logHeader.indexOf('品目ID')]) === p.itemId && toIso(row[logHeader.indexOf('日時')]) === p.at &&
      Number(row[logHeader.indexOf('購入数')]) === p.qty && String(row[logHeader.indexOf('購入先')] || '') === (p.store || '') &&
      emptyToNull(row[logHeader.indexOf('単価')]) === (p.unitPrice == null ? null : p.unitPrice);
  }
  var prior = history.findIndex(function (r, i) { return i > 0 && r[idCol] === p.purchaseId; });
  if (prior < 0 && p.fromLegacyQueue === true) {
    // 旧版で書き込み済み・応答だけ消失した場合。この1行にだけIDを結び、在庫は触らない。
    prior = history.findIndex(function (r, i) { return i > 0 && !r[idCol] && samePurchase(r); });
    if (prior > 0) {
      logSheet.getRange(prior + 1, idCol + 1).setValue(p.purchaseId);
      SpreadsheetApp.flush();
    }
  }
  if (prior > 0) {
    if (!samePurchase(history[prior])) throw new Error('購入IDが別の購入と重複しています');
    return { purchaseId: p.purchaseId, stockAfter: Number(history[prior][logHeader.indexOf('購入後在庫')]) };
  }
  if (typeof p.qty !== 'number' || !isFinite(p.qty) || p.qty <= 0) throw new Error('購入数は正の数を入力してください');
  if (p.unitPrice != null && (typeof p.unitPrice !== 'number' || !isFinite(p.unitPrice) || p.unitPrice < 0)) throw new Error('単価を確認してください');
  if (typeof Sheets === 'undefined') throw new Error('Apps Scriptの「サービス」に Google Sheets API を追加してください');

  var book = ss();
  var items = book.getSheetByName(SHEET_ITEMS);
  var values = items.getDataRange().getValues();
  var header = values[0].map(function (h) { return String(h).trim(); });
  function column(h) {
    var index = header.indexOf(h);
    if (index < 0) throw new Error('品目マスタの列が見つかりません: ' + h);
    return index;
  }
  var idColumn = column('id');
  var index = values.findIndex(function (r, i) { return i > 0 && String(r[idColumn]) === p.itemId; });
  var row = values[index];
  if (!row || toBool(row[column('削除')])) throw new Error('購入対象の品目が見つかりません: ' + p.itemId);
  var stock = Number(row[column('在庫数')]);
  var stockAfter = stock + p.qty;
  if (stock < 0 || !isFinite(stockAfter)) throw new Error('品目マスタの在庫数を確認してください');
  var target = emptyToNull(row[column('目標在庫数')]);
  // 購入後の既存ルール。受信した端末の在庫・判定値は使わず、確定在庫で再判定する。
  var previousUrgency = row[column('緊急度')];
  var startUrgency = ['不要', AUTO_UNNEEDED, MANUAL_UNNEEDED].indexOf(previousUrgency) >= 0 ? previousUrgency : '通常';
  var decision = stockListState(startUrgency, false, stockAfter, target, toDateStr(row[column('除外期限')]));
  var updatedAt = toIso(row[column('更新日時')]);
  var changes = {
    '在庫数': stockAfter, '緊急度': decision.urgency, '買い物リスト': decision.onList,
    '購入期日': null, '購入予定数': null, '更新日時': updatedAt > p.at ? updatedAt : p.at
  };
  var requests = Object.keys(changes).map(function (h) {
    return { updateCells: {
      start: { sheetId: items.getSheetId(), rowIndex: index, columnIndex: column(h) },
      rows: [{ values: [purchaseCell(changes[h])] }], fields: 'userEnteredValue'
    } };
  });
  var log = {
    '購入ID': p.purchaseId, '日時': p.at, '品目ID': p.itemId, '品名': String(row[column('品名')]),
    '購入数': p.qty, '購入先': p.store || '', '購入後在庫': stockAfter, '単価': p.unitPrice
  };
  requests.push({ appendCells: {
    sheetId: logSheet.getSheetId(), fields: 'userEnteredValue',
    rows: [{ values: logHeader.map(function (h) { return purchaseCell(log[h]); }) }]
  } });
  // 別々の setValues / appendRow では、片方だけ成功したとき再送で二重加算になる。
  Sheets.Spreadsheets.batchUpdate({ requests: requests }, book.getId());
  return { purchaseId: p.purchaseId, stockAfter: stockAfter };
}

function purchaseCell(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'number') return { userEnteredValue: { numberValue: value } };
  if (typeof value === 'boolean') return { userEnteredValue: { boolValue: value } };
  return { userEnteredValue: { stringValue: String(value) } };
}

/** 通常の品目更新と最新データ取得。購入は専用の purchase で確定する。 */
function syncBatch(payload) {
  if (payload.logs && payload.logs.length) throw new Error('購入履歴は購入操作と一緒に送信してください');
  var res = {};
  if (payload.items && payload.items.length) res.items = upsertItems(payload.items);
  res.data = readAll();
  return res;
}

// ---------------------------------------------------------------- 画像

/**
 * 品目の写真をDriveに保存する。
 * クライアント側で既にサムネイルサイズに縮小・圧縮した画像を dataURL (base64) で受け取り、
 * スプレッドシートと同じ場所の「在庫管理_画像」フォルダに保存する。
 * 誰でもリンクを知っていれば閲覧できる設定にする（PWA側から認証無しで<img>表示するため。
 * GAS APIのアクセス設定自体が既に「全員」なので、セキュリティレベルはそれに合わせている）。
 *
 * 差し替え時も新しい画像を作る。旧版の端末が送る oldFileId は無視し、既存ファイルは保持する。
 * payload: { itemId, dataUrl }
 * 戻り値: { fileId }
 */
function uploadImage(payload) {
  if (!payload || !payload.itemId || !payload.dataUrl) throw new Error('itemId と dataUrl が必要です');

  var match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(payload.dataUrl);
  if (!match) throw new Error('画像データの形式が不正です');
  var mimeType = match[1];
  var bytes = Utilities.base64Decode(match[2]);
  var ext = mimeType.indexOf('png') >= 0 ? 'png' : 'jpg';
  var blob = Utilities.newBlob(bytes, mimeType, payload.itemId + '_' + Date.now() + '.' + ext);

  var folder = getOrCreateImageFolder();
  var file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  return { fileId: file.getId() };
}

function getOrCreateImageFolder() {
  var ssFile = DriveApp.getFileById(ss().getId());
  var parents = ssFile.getParents();
  var parent = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
  var existing = parent.getFoldersByName(IMAGE_FOLDER_NAME);
  if (existing.hasNext()) return existing.next();
  return parent.createFolder(IMAGE_FOLDER_NAME);
}

// ---------------------------------------------------------------- 初期化

function setupSheets() {
  var book = ss();
  ensureSheet(SHEET_ITEMS, ITEM_HEADERS);
  ensureSheet(SHEET_LOG, LOG_HEADERS);
  var stores = ensureSheet(SHEET_STORES, STORE_HEADERS);

  // 既存シートにコードが期待する列が無い場合、末尾に追加する（データは保持したまま）。
  // main.gs を更新した後にもう一度 setupSheets を実行すれば、この移行が自動で走る。
  ensureColumns(SHEET_ITEMS, ITEM_HEADERS);
  ensureColumns(SHEET_LOG, LOG_HEADERS);

  if (stores.getLastRow() < 2) {
    stores.getRange(2, 1, 4, 2).setValues([
      ['コストコ', 1],
      ['業務スーパー', 2],
      ['ダイソー', 3],
      ['スーパー', 4]
    ]);
  }

  var items = book.getSheetByName(SHEET_ITEMS);
  if (items.getLastRow() < 2) {
    var now = new Date().toISOString();
    items.getRange(2, 1, 3, ITEM_HEADERS.length).setValues([
      [newId(), '牛乳', '食材', 'コストコ,業務スーパー', 3, 'パック', 4, 2, '通常', false, '', '', now, false],
      [newId(), 'トイレットペーパー', '日用品', 'コストコ', 0, 'パック', 12, 18, '必須', true, '', '', now, false],
      [newId(), 'セロテープ', '日用品', 'ダイソー', 1, '個', '', '', '通常', false, '2026-09-30', '急ぎではない', now, false]
    ]);
  }

  setupUrgencyChoices();
  items.setFrozenRows(1);
  SpreadsheetApp.flush();
}

/** 稼働中のDBではこの関数だけを実行して、緊急度の入力候補を更新できる。 */
function setupUrgencyChoices() {
  var sheet = ss().getSheetByName(SHEET_ITEMS);
  if (!sheet || !sheet.getLastColumn()) throw new Error('品目マスタが見つかりません');
  var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var index = header.findIndex(function (h) { return String(h).trim() === '緊急度'; });
  if (index < 0) throw new Error('品目マスタの「緊急度」列が見つかりません');
  var rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(['通常', '急ぎ', '必須', '不要', AUTO_UNNEEDED, MANUAL_UNNEEDED], true).build();
  var count = sheet.getMaxRows() - 1;
  if (count > 0) sheet.getRange(2, index + 1, count, 1).setDataValidation(rule);
}

function ensureSheet(name, headers) {
  var book = ss();
  var sh = book.getSheetByName(name);
  if (!sh) sh = book.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** 既存シートのヘッダ行に無い列を末尾に追加する。データ列の並びには依存しないコードなので、追加位置は末尾で問題ない。 */
function ensureColumns(sheetName, headers) {
  var sh = ss().getSheetByName(sheetName);
  if (!sh || sh.getLastRow() === 0) return [];
  var lastCol = sh.getLastColumn();
  var current = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  var missing = headers.filter(function (h) { return current.indexOf(h) === -1; });
  if (missing.length) {
    sh.getRange(1, lastCol + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
  }
  return missing;
}

/**
 * シート上で行を直接追加したとき用のメニュー。
 * id や更新日時が空の行を自動で埋める。
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('在庫管理')
    .addItem('空のID/更新日時を埋める', 'fillMissingIds')
    .addItem('シート初期化', 'setupSheets')
    .addToUi();
}

function fillMissingIds() {
  var sh = ss().getSheetByName(SHEET_ITEMS);
  var values = sh.getDataRange().getValues();
  var header = values[0].map(function (h) { return String(h).trim(); });
  var idCol = header.indexOf('id');
  var upCol = header.indexOf('更新日時');
  var nameCol = header.indexOf('品名');
  var now = new Date().toISOString();
  var changed = 0;

  for (var i = 1; i < values.length; i++) {
    if (!String(values[i][nameCol] || '').trim()) continue;
    if (!String(values[i][idCol] || '').trim()) {
      sh.getRange(i + 1, idCol + 1).setValue(newId());
      changed++;
    }
    if (!String(values[i][upCol] || '').trim()) {
      sh.getRange(i + 1, upCol + 1).setValue(now);
      changed++;
    }
  }
  SpreadsheetApp.getActive().toast(changed + ' セルを補完しました');
}

// ---------------------------------------------------------------- ユーティリティ

function ss() { return SpreadsheetApp.getActiveSpreadsheet(); }

function newId() {
  return 'itm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
}

function splitStores(v) {
  return String(v || '').split(/[,、]/)
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return s; });
}

function numOrZero(v) {
  var n = Number(v);
  return isNaN(n) ? 0 : n;
}

/** 空セルは null（未設定）として扱う。0とは区別する。 */
function emptyToNull(v) {
  if (v === '' || v === null || v === undefined) return null;
  var n = Number(v);
  return isNaN(n) ? null : n;
}

/** 文字列版。空文字・空白のみは null として扱う。 */
function emptyToNullStr(v) {
  var s = String(v || '').trim();
  return s ? s : null;
}

function toBool(v) {
  if (v === true) return true;
  var s = String(v).trim().toUpperCase();
  return s === 'TRUE' || s === '1' || s === 'YES' || s === '○';
}

function toIso(v) {
  if (!v) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') return v.toISOString();
  return String(v).trim();
}

/** 購入期日は yyyy-MM-dd の文字列で扱う */
function toDateStr(v) {
  if (!v) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return String(v).trim();
}

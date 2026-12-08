import { DB, itemPatch, logKey } from './db.js?v=receipt-1';

// ---------------------------------------------------------------- 状態

const state = {
  items: [],
  logs: [],
  stores: [],
  view: 'list',          // 'list' | 'shopping'
  storeFilter: null,     // null = すべて
  categoryFilter: null,  // null = すべて / '食品' / '日用品'
  searchText: '',        // 品名・メモの検索文字列（空なら絞り込まない）
  apiUrl: '',
  apiKey: '',
  syncing: false,
  ready: false,          // 起動後、最初の同期が完了したか（古いキャッシュのまま編集させないためのガード）
  clockOffsetMs: 0,       // サーバー時刻 - この端末の時計、のズレ。複数端末間の時計のズレによる
                           // Last-Write-Winsの誤判定（新しい編集が古いと誤認されて棄却される）を防ぐための補正値
  imageUrls: new Map()    // 画像ID(DriveのファイルID) -> 表示用URL。ローカルキャッシュがあれば objectURL、
                           // 無ければDriveのサムネイルURLを都度使う（imgSrcFor参照）
};

const $ = sel => document.querySelector(sel);
const nowIso = () => new Date(Date.now() + state.clockOffsetMs).toISOString();
const newId = () => 'itm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
const fmtNum = n => (Math.round(n * 10) / 10).toString();

// ---------------------------------------------------------------- 画像

const IMAGE_MAX_DIM = 240;      // サムネイルの長辺の最大px。これ以上は保存しない＝常に軽い
const IMAGE_QUALITY = 0.7;      // JPEG圧縮率

/** Driveのサムネイル配信URL（誰でもリンクを知っていれば閲覧可能な設定で保存している） */
function driveThumbUrl(fileId, size = 160) {
  return `https://drive.google.com/thumbnail?id=${fileId}&sz=w${size}`;
}

/** 品目の写真の表示用URL。ローカルにキャッシュ済みならそれを優先し、無ければDriveから直接取得する。 */
function imgSrcFor(item) {
  if (!item.imageId) return null;
  return state.imageUrls.get(item.imageId) || driveThumbUrl(item.imageId);
}

/** 選択された画像ファイルを、長辺 IMAGE_MAX_DIM px 以内のJPEGサムネイルに縮小する。 */
function resizeImageFile(file, maxDim = IMAGE_MAX_DIM, quality = IMAGE_QUALITY) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width >= height) { height = Math.round(height * maxDim / width); width = maxDim; }
        else { width = Math.round(width * maxDim / height); height = maxDim; }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        blob => blob ? resolve(blob) : reject(new Error('画像の変換に失敗しました')),
        'image/jpeg',
        quality
      );
    };
    img.onerror = () => { URL.revokeObjectURL(objectUrl); reject(new Error('画像を読み込めませんでした')); };
    img.src = objectUrl;
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('画像の読み取りに失敗しました'));
    reader.readAsDataURL(blob);
  });
}

// ---------------------------------------------------------------- 起動

init();

async function init() {
  state.apiUrl = await DB.getMeta('apiUrl', '');
  state.apiKey = await DB.getMeta('apiKey', '');

  state.items = await DB.getAll('items');
  state.logs = await DB.getAll('logs');
  state.stores = await DB.getMeta('stores', []);

  // 画像はローカルにキャッシュしたBlobから objectURL を作っておく。
  // 描画（render）は同期処理なので、表示のたびにIndexedDBへ問い合わせずに済むよう起動時にまとめて読む。
  const images = await DB.getAll('images');
  images.forEach(row => state.imageUrls.set(row.id, URL.createObjectURL(row.blob)));

  // 保存処理などは非同期なので、握り潰さずステータス行に出す
  window.addEventListener('unhandledrejection', ev => {
    setStatus('エラー: ' + (ev.reason?.message || ev.reason), true);
  });

  bindUI();
  render();

  if (!state.apiUrl) {
    setStatus('GASのURLが未設定です。右上の⚙から設定してください。', true);
    openSettings();
    state.ready = true;
  } else {
    // 起動直後の同期が終わるまで待ってから編集を許可する。
    // 待たずに編集できてしまうと、まだ他の端末の最新の変更を取得していない
    // 古いキャッシュを元に保存してしまい、その変更を巻き戻すことがある。
    await sync();
    state.ready = true;
  }

  window.addEventListener('online', () => sync());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') sync();
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

// ---------------------------------------------------------------- 同期

async function sync() {
  if (state.syncing || !state.apiUrl) return;
  if (!navigator.onLine) { setStatus('オフライン（変更は復帰時に送信します）'); return; }

  state.syncing = true;
  $('#btnSync').classList.add('spin');
  setStatus('同期中…');

  try {
    const rejectedIds = new Set();
    let receiptAlreadySynced = false;
    const missingReceiptItems = new Set();
    for (;;) {
      const queue = await DB.queueForSync();
      if (queue[0]?.kind === 'log') {
        const { purchaseId, itemId, at, qty, store, unitPrice, fromLegacyQueue } = queue[0].payload;
        try {
          const receipt = await post('purchase', { purchaseId, itemId, at, qty, store, unitPrice, fromLegacyQueue });
          if (receipt?.purchaseId !== purchaseId) throw new Error('購入の受領を確認できませんでした');
        } catch (error) {
          if (!/^rcpt_[0-9a-f]{64}_[0-9a-f]{32}$/.test(purchaseId)) throw error;
          if (error.message === '購入対象の品目が見つかりません: ' + itemId) {
            // オフラインの間に他端末が品目を削除した。残りの明細は引き続き送る。
            missingReceiptItems.add(queue[0].payload.name || itemId);
          } else if (error.message === '購入IDが別の購入と重複しています') {
            // 同じ写真を2台で確定した。既存履歴で同一明細を確認してから受領済みとする。
            const snapshot = await post('syncV2', { items: [] });
            if (!snapshot?.data?.logs?.some(log => log.purchaseId === purchaseId && log.itemId === itemId)) throw error;
            receiptAlreadySynced = true;
          } else {
            throw error;
          }
        }
        await DB.removeQueue([queue[0].seq]);
        continue;
      }

      // オフラインでの新規登録→購入→編集の順序を維持する。購入をまたいで品目をまとめない。
      const items = new Map();
      const seqs = [];
      for (const q of queue) {
        if (q.kind === 'log') break;
        if (q.kind !== 'item') throw new Error('未対応の送信データがあります');
        const patch = q.payload;
        const earlier = items.get(patch.id);
        // 除外・手動リスト操作と自動判定が続く場合、その品目は操作順にサーバーでも判定する。
        if (earlier && (earlier.listRule || patch.listRule)) break;
        const merged = { ...earlier, ...patch };
        if (earlier?.baseStock !== undefined) merged.baseStock = earlier.baseStock;
        items.set(patch.id, merged);
        seqs.push(q.seq);
      }
      const res = await post('syncV2', { items: [...items.values()] });
      if (!Array.isArray(res?.data?.items) || !Array.isArray(res.data.logs) || !Array.isArray(res.data.stores)) {
        throw new Error('同期データを確認できませんでした');
      }
      for (const a of res.items?.applied || []) {
        if (a.result === 'rejected-stale') rejectedIds.add(a.id);
      }
      if (seqs.length) await DB.removeQueue(seqs);
      if (await inLocalOrder(() => applyServerData(res.data))) break;
    }
    const warnings = [];
    if (rejectedIds.size) {
      const names = [...rejectedIds].map(id => state.items.find(i => i.id === id)?.name || id);
      warnings.push(`在庫または更新日時が変わったため、反映されなかった編集があります: ${names.join('、')}`);
    }
    if (missingReceiptItems.size) warnings.push('品目が削除されていたため補充を見送りました（' + [...missingReceiptItems].join('、') + '）。');
    if (receiptAlreadySynced) warnings.push('同じレシートの明細には先に登録された数量を使用しました。');
    setStatus(warnings.join(' ') || '最終同期 ' + new Date().toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }), !!(rejectedIds.size || missingReceiptItems.size));
  } catch (e) {
    setStatus('同期できませんでした: ' + e.message, true);
  } finally {
    state.syncing = false;
    $('#btnSync').classList.remove('spin');
    renderAfterChange();
    updateBadge();
  }
}

/** 送信待ちがなくなった時点で、GASが両端末の購入を合算した確定値に揃える。 */
async function applyServerData(data) {
  // この端末の時計とサーバー時刻のズレを都度更新しておく。
  // 次にこの端末で保存するときの updatedAt はこのズレを補正した値になるため、
  // 端末間で時計がずれていても、本当に後から行った編集が正しく「新しい」と判定されるようになる。
  if (data.serverTime) {
    state.clockOffsetMs = new Date(data.serverTime).getTime() - Date.now();
  }

  const logs = data.logs.map(l => ({ ...l, key: l.purchaseId || logKey(l.itemId, l.at) }));
  const stores = data.stores.map(s => s.name);
  if (!await DB.cacheIfQueueEmpty(data.items, logs, stores, nowIso())) return false;
  state.items = data.items;
  state.logs = logs;
  state.stores = stores;
  return true;
}

function post(action, payload) {
  // Content-Type を指定しない＝text/plain となり、CORSプリフライトが発生しない
  return fetch(state.apiUrl, {
    method: 'POST',
    body: JSON.stringify({ key: state.apiKey, action, payload }),
    redirect: 'follow'
  })
    .then(r => r.json())
    .then(j => {
      if (!j.ok) {
        if (/unknown action: (syncV2|purchase)/.test(j.error)) throw new Error('GASを最新版にデプロイしてから再同期してください');
        throw new Error(j.error || 'サーバエラー');
      }
      return j.data;
    });
}

async function updateBadge() {
  const q = await DB.takeQueue();
  const badge = $('#syncBadge');
  badge.textContent = q.length;
  badge.hidden = q.length === 0;
}

// ---------------------------------------------------------------- データ操作

// 同じ端末のタップ・購入・同期結果は、直前の IndexedDB 保存と画面状態の更新が
// 終わってから扱う。通信自体は待たない。失敗は呼び出し元に返し、次の操作は続ける。
let lastLocalWrite = Promise.resolve();
async function inLocalOrder(work) {
  const next = lastLocalWrite.then(work);
  lastLocalWrite = next.catch(() => {});
  return next;
}

function currentItem(id) {
  const item = state.items.find(i => i.id === id && !i.deleted);
  if (!item) throw new Error('対象の品目が見つかりません。一覧を確認してください');
  return item;
}

// 直前の連打が保存途中でも、購入画面・直接入力などには最新の数量を渡す。
function withCurrentItem(id, action) {
  if (!requireReady()) return;
  return lastLocalWrite.then(() => action(currentItem(id)));
}

function replaceLocalItem(item) {
  const idx = state.items.findIndex(i => i.id === item.id);
  if (idx >= 0) state.items[idx] = item; else state.items.push(item);
}

/** メモなどの編集で、別端末の購入前の古い在庫を送り返さないよう差分だけを送る。 */
function saveItem(item, options) {
  return inLocalOrder(() => persistItem(item, options));
}

async function persistItem(item, { immediateSync = true, original, listRule } = {}) {
  const previous = state.items.find(i => i.id === item.id);
  const base = original || previous;
  const now = nowIso();
  // 通信後の時計補正で時刻が戻っても、編集の起点より古い変更として却下されないようにする。
  const patch = itemPatch(base, { ...item, updatedAt: base?.updatedAt > now ? base.updatedAt : now });
  const next = { ...previous, ...patch };
  delete next.baseStock; // 競合判定用。品目の属性には保存しない。
  if (listRule) patch.listRule = listRule; // 端末の仮判定をGASで確定する。品目本体には保存しない。
  await DB.saveChange(next, { kind: 'item', isPatch: true, payload: patch });
  replaceLocalItem(next);
  renderAfterChange();
  updateBadge();
  if (immediateSync) sync();
}

/**
 * 全品目に対して applyAutoListRules を再適用し、買い物リストの出し入れをまとめて反映する。
 * スプレッドシート側で目標在庫数だけ後から入力した場合など、
 * 個別の在庫増減や保存を経由しない変更を拾うための手動トリガー。
 */
async function runAutoListCheck() {
  if (!requireReady()) return;
  const targets = state.items.filter(i => !i.deleted);
  let changed = 0;

  for (const item of targets) {
    const next = applyAutoListRules(item);
    if (next.onList !== item.onList || next.urgency !== item.urgency || !!next.autoUnneeded !== !!item.autoUnneeded) {
      changed++;
      await saveItem(next, { immediateSync: false, original: item, listRule: {} });
    }
  }

  render();
  updateBadge();
  setStatus(changed ? `目標在庫チェック: ${changed}件をリストに反映しました` : '目標在庫チェック: 変更はありませんでした');
  if (changed) sync();
}

// 自動の「不要」はこの境界を上下するたびに再判定する。リスト追加は目標未満で行う。
const OVERSTOCK_RATIO = 1.2;
const AUTO_UNNEEDED_CHOICE = '不要（自動）';
const MANUAL_UNNEEDED_CHOICE = '不要（手動）';

// 「リストから除外」ボタンを押してから、自動で買い物リストに再登場するまでの日数。
// 将来的に品目ごとの消費ペース（購入履歴の周期）が十分に溜まったら、
// 固定の14日ではなく実際の周期に応じた日数に変えることも検討している。
const EXCLUDE_DAYS = 14;

/** 端末の時計をサーバー時刻で補正した「今日」の日付文字列（YYYY-MM-DD）。 */
function todayDateStr() {
  return new Date(Date.now() + state.clockOffsetMs).toISOString().slice(0, 10);
}

/**
 * 買い物リストへの自動追加ルール。すべての更新経路（保存・在庫増減・購入・手動チェック）で共通して使う。
 *
 * 在庫0は「リストから除外」中でも最優先で「必須」にして自動でリスト入りさせる
 * （14日間の除外はあくまで通常の補充提案を抑制するものであり、完全に切らした場合の
 * 緊急シグナルまでは止めない）。ただし手動で緊急度を「不要」にしている品目は、
 * その明示的な指定を尊重して在庫0でも変更しない。
 *
 * それ以外の品目は、「リストから除外」した品目なら除外期限（除外した日から14日後）を
 * 過ぎるまで自動では一切リストに追加しない。
 *
 * さらにそれ以外は、目標在庫数が設定されていれば在庫数によって以下の状態に分かれる。
 *   在庫 >= 目標×1.2 … 「不要」にしてリストから外す（十分すぎるほど足りている）
 *   目標 <= 在庫 < 目標×1.2 … 自動の「不要」は通常に戻す。リスト追加はしない
 *   0 < 在庫 < 目標 … 自動の「不要」は通常に戻し、リスト入りさせる
 * 目標在庫数が未設定の品目は、在庫0の判定だけ行う（比較対象が無いため過不足は判定しない）。
 * 手動・由来不明の「不要」は在庫数を問わず維持する。
 * どれにも該当しない場合は、呼び出し元が設定した onList / urgency をそのまま尊重する。
 */
function applyAutoListRules(item, previousStock) {
  const wasAuto = item.urgency === '不要' && item.autoUnneeded === true;
  if (item.urgency === '不要' && !wasAuto) return { ...item, onList: false };
  if (item.stock <= 0) {
    return { ...item, onList: true, urgency: '必須', autoUnneeded: false, legacyUnneeded: false };
  }

  const hasTarget = item.targetStock > 0;
  const short = hasTarget && item.stock < item.targetStock;
  const overstock = hasTarget && item.stock >= item.targetStock * OVERSTOCK_RATIO;
  if ((wasAuto && !overstock) || (item.urgency === '必須' && previousStock <= 0)) {
    item = { ...item, urgency: '通常', autoUnneeded: false, legacyUnneeded: false };
  }

  if (overstock) {
    return { ...item, urgency: '不要', autoUnneeded: true, legacyUnneeded: false, onList: false };
  }

  if (item.excludedUntil && item.excludedUntil >= todayDateStr()) {
    return { ...item, onList: false };
  }

  if (short) {
    return { ...item, onList: true };
  }
  return item;
}

/** 買い物リストから今すぐ外し、EXCLUDE_DAYS 日間は自動で再登場しないようにする。 */
async function excludeFromList(item) {
  if (!requireReady()) return;
  const until = new Date(Date.now() + state.clockOffsetMs + EXCLUDE_DAYS * 86400000);
  const next = { ...item, onList: false, excludedUntil: until.toISOString().slice(0, 10) };
  await saveItem(next, { original: item });
}

function quantityOf(item, field) {
  return field === 'stock' ? item.stock : item.planQty ?? defaultPlanQty(item);
}

function updateQuantity(id, field, calculate) {
  if (!requireReady()) return;
  return inLocalOrder(() => {
    const item = currentItem(id);
    const value = calculate(quantityOf(item, field));
    if (field === 'stock') {
      const next = applyAutoListRules({ ...item, stock: value }, item.stock);
      if (value === item.stock && next.onList === item.onList && next.urgency === item.urgency &&
          !!next.autoUnneeded === !!item.autoUnneeded) return;
      return persistItem(next, { original: item, listRule: {} });
    }
    if (value === item.planQty) return;
    return persistItem({ ...item, planQty: value }, { original: item });
  });
}

function changeStock(item, delta) {
  return updateQuantity(item.id, 'stock', n => Math.max(0, n + delta));
}

function changePlanQty(item, delta) {
  return updateQuantity(item.id, 'planQty', n => Math.max(0, n + delta));
}

function setQuantity(original, field, value) {
  return updateQuantity(original.id, field, current => {
    if (!Number.isSafeInteger(value * 2) || !Number.isFinite(value) || value < 0) {
      throw new Error('0以上の数値を0.5刻みで入力してください');
    }
    if (current !== quantityOf(original, field) && current !== value) {
      throw new Error('編集中に数量が ' + current + ' に変わりました。一度閉じて最新の値を確認してください');
    }
    return value;
  });
}

async function toggleList(item) {
  if (!requireReady()) return;
  const next = { ...item, onList: !item.onList };
  if (!next.onList && next.urgency === '必須' && next.stock > 0) next.urgency = '通常';
  // 手動でリストに戻す操作は「もう除外しなくていい」という意思表示とみなし、除外期限を解除する
  if (next.onList) next.excludedUntil = null;
  await saveItem(next, { original: item });
}

/** 購入済み: リストから外し、在庫を加算し、履歴を記録。購入予定数は次回のために未設定へ戻す。 */
function markPurchased(item, qty, store, unitPrice) {
  return inLocalOrder(async () => {
    const purchase = buildPurchase(currentItem(item.id), qty, store, unitPrice, crypto.randomUUID(), nowIso());
    await DB.saveChange(purchase.item, { kind: 'log', payload: purchase.log });
    showPurchases([purchase]);
  });
}

function buildPurchase(current, qty, store, unitPrice, purchaseId, at) {
  if (!Number.isFinite(qty) || qty <= 0) throw new Error('購入数は正の数を入力してください');
  const stockAfter = current.stock + qty;
  const log = { key: purchaseId, purchaseId, at, itemId: current.id, name: current.name,
    qty, store: store || '', stockAfter, unitPrice: unitPrice ?? null };
  const urgency = current.urgency === '不要' ? '不要' : '通常';
  const next = applyAutoListRules({ ...current, stock: stockAfter, onList: false, urgency, dueDate: '', planQty: null, updatedAt: at });
  return { item: next, log };
}

function showPurchases(purchases) {
  for (const { item, log } of purchases) {
    replaceLocalItem(item);
    state.logs.push(log);
  }
  render();
  updateBadge();
  sync();
}

function saveReceiptPurchases(prefix, entries, store) {
  return inLocalOrder(async () => {
    const at = nowIso();
    const purchases = entries.map(entry => buildPurchase(currentItem(entry.itemId), entry.qty, store, null, entry.purchaseId, at));
    if (!await DB.saveReceipt(prefix, purchases)) throw new Error('この写真の購入はすでに登録されています。');
    showPurchases(purchases);
    setStatus(purchases.length + '品目を在庫と購入履歴に反映しました。' + (navigator.onLine ? '' : '接続が戻ると同期します。'));
  });
}

/** ある品目について、単価が記録された最新の購入履歴から前回単価を取得する（無ければ null） */
function lastUnitPrice(itemId) {
  const logs = state.logs
    .filter(l => l.itemId === itemId && l.unitPrice != null)
    .sort((a, b) => a.at.localeCompare(b.at));
  return logs.length ? logs[logs.length - 1].unitPrice : null;
}

// ---------------------------------------------------------------- 消費ペース

/**
 * 購入履歴から1日あたりの消費量を推定する。
 * 「最初の購入から最後の購入までの期間に、最後の購入を除く購入分を消費した」とみなす。
 * 購入が2回未満の品目は推定不能（null）。
 */
function estimatePace(itemId) {
  const logs = state.logs
    .filter(l => l.itemId === itemId)
    .sort((a, b) => a.at.localeCompare(b.at));
  if (logs.length < 2) return null;

  const spanMs = new Date(logs[logs.length - 1].at) - new Date(logs[0].at);
  const days = spanMs / 86400000;
  if (days < 1) return null;

  const consumed = logs.slice(0, -1).reduce((s, l) => s + l.qty, 0);
  if (consumed <= 0) return null;

  return consumed / days; // 1日あたりの消費量
}

function paceLabel(item) {
  const pace = estimatePace(item.id);
  if (!pace) return '';
  const daysLeft = item.stock / pace;
  if (!isFinite(daysLeft)) return '';
  if (daysLeft < 1) return '残り1日未満';
  if (daysLeft < 60) return `残り約${Math.round(daysLeft)}日`;
  return `残り約${Math.round(daysLeft / 30)}ヶ月`;
}

function dueLabel(item) {
  if (!item.dueDate) return '';
  const days = Math.ceil((new Date(item.dueDate + 'T23:59:59') - Date.now()) / 86400000);
  if (days < 0) return `期日超過 ${-days}日`;
  if (days === 0) return '期日は今日';
  return `あと${days}日`;
}

/** 「リストから除外」中の品目に、あと何日で自動追加が再開するかを表示する */
function excludedLabel(item) {
  if (!item.excludedUntil || item.excludedUntil < todayDateStr()) return '';
  const days = Math.ceil((new Date(item.excludedUntil + 'T23:59:59') - Date.now()) / 86400000);
  return days > 0 ? `🚫非表示あと${days}日` : '🚫非表示は今日まで';
}

/**
 * 購入予定数の初期値を計算する。
 * 購入単位数（デフォルト）が1、または未設定の場合は「1個ずつ買い足す」品目とみなし、
 * 目標在庫数との不足数を初期値にする（目標未設定なら1）。
 * 購入単位数が1以外（トイレットペーパー18ロール等、まとめ買いのロット数）の場合は、
 * その数量をそのまま初期値として使う。
 */
function defaultPlanQty(item) {
  if (item.defaultQty != null && item.defaultQty !== 1) return item.defaultQty;
  if (item.targetStock != null) {
    const need = item.targetStock - item.stock;
    return need > 0 ? need : 1;
  }
  return item.defaultQty ?? 1;
}

// ---------------------------------------------------------------- 描画

let stepperTimer = null;

// 連打中に緊急度順でカードが移動したり、指の下のボタンが作り直されたりするのを防ぐ。
// 保留するのは並べ替え・再描画だけ。各タップの数値表示・保存・送信はそのまま続ける。
function holdStepperLayout() {
  clearTimeout(stepperTimer);
  stepperTimer = setTimeout(() => { stepperTimer = null; render(); }, 600);
}

function renderAfterChange() {
  if (stepperTimer === null) return render();
  const byId = new Map(state.items.map(item => [item.id, item]));
  for (const button of $('#listView').querySelectorAll('button[data-quantity]')) {
    const item = byId.get(button.dataset.itemId);
    if (item) showQuantity(button, item);
  }
}

function render() {
  renderCategoryChips();
  renderChips();
  renderList();
}

// カテゴリの絞り込みボタン。品目のカテゴリ名と完全一致で絞り込む。
// 「すべて」以外に増やしたいときは、ここに追加するだけでよい。
const CATEGORY_FILTERS = ['食品', '日用品'];

function renderCategoryChips() {
  const box = $('#categoryChips');
  box.innerHTML = '';
  [['すべて', null], ...CATEGORY_FILTERS.map(c => [c, c])].forEach(([label, value]) => {
    const b = document.createElement('button');
    b.className = 'chip' + (state.categoryFilter === value ? ' is-active' : '');
    b.textContent = label;
    b.onclick = () => { state.categoryFilter = value; render(); };
    box.appendChild(b);
  });
}

/** 検索用の正規化。全角/半角・大文字/小文字の違いを吸収する（ひらがな/カタカナは区別する） */
const normalizeText = s => String(s || '').normalize('NFKC').toLowerCase();

function matchesSearch(item) {
  const q = normalizeText(state.searchText).trim();
  if (!q) return true;
  return normalizeText(item.name).includes(q) || normalizeText(item.memo).includes(q);
}

function renderChips() {
  const box = $('#storeChips');
  const names = state.stores.length ? state.stores : collectStores();
  box.innerHTML = '';

  const mk = (label, value) => {
    const b = document.createElement('button');
    b.className = 'chip' + (state.storeFilter === value ? ' is-active' : '');
    b.textContent = label;
    b.onclick = () => { state.storeFilter = value; render(); };
    box.appendChild(b);
  };

  mk('すべて', null);
  names.forEach(n => mk(n, n));
}

function collectStores() {
  const set = new Set();
  state.items.forEach(i => (i.stores || []).forEach(s => set.add(s)));
  return [...set];
}

function visibleItems() {
  return state.items
    .filter(i => !i.deleted)
    .filter(i => state.view !== 'shopping' || i.onList)
    .filter(i => !state.storeFilter || (i.stores || []).includes(state.storeFilter))
    .filter(i => !state.categoryFilter || i.category === state.categoryFilter)
    .filter(matchesSearch)
    .sort(sortItems);
}

/** 購入先・カテゴリ・検索のいずれかで絞り込み中か */
const isFiltering = () => !!(state.storeFilter || state.categoryFilter || state.searchText.trim());

const URGENCY_RANK = { '必須': 0, '急ぎ': 1, '通常': 2, '不要': 3 };

function sortItems(a, b) {
  const ua = URGENCY_RANK[a.urgency] ?? 2;
  const ub = URGENCY_RANK[b.urgency] ?? 2;
  if (ua !== ub) return ua - ub;
  if (a.dueDate !== b.dueDate) return (a.dueDate || '9999').localeCompare(b.dueDate || '9999');
  return a.name.localeCompare(b.name, 'ja');
}

function renderList() {
  const root = $('#listView');
  root.innerHTML = '';
  const items = visibleItems();

  if (!items.length) {
    root.innerHTML = `<p class="empty">${
      isFiltering() ? '条件に一致する品目がありません。' :
      state.view === 'shopping' ? '買い物リストは空です。' : '品目がありません。右下の＋から追加してください。'
    }</p>`;
    return;
  }

  if (state.view === 'shopping') {
    root.appendChild(groupTitle(`買うもの ${items.length}件${state.storeFilter ? '（' + state.storeFilter + '）' : ''}`));
    items.forEach(it => root.appendChild(shoppingCard(it)));
    return;
  }

  // カテゴリごとにまとめる。カテゴリの並びは「そのカテゴリ内で最も高い緊急度」順とし、
  // 緊急な品目を含むカテゴリが上に来るようにする（同カテゴリが分断されない）。
  const groups = new Map();
  items.forEach(it => {
    const cat = it.category || 'その他';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(it);
  });

  [...groups.entries()]
    .sort((a, b) => {
      const rank = g => Math.min(...g.map(i => URGENCY_RANK[i.urgency] ?? 2));
      const d = rank(a[1]) - rank(b[1]);
      return d !== 0 ? d : a[0].localeCompare(b[0], 'ja');
    })
    .forEach(([cat, list]) => {
      root.appendChild(groupTitle(cat));
      list.forEach(it => root.appendChild(stockCard(it)));
    });
}

function groupTitle(text) {
  const d = document.createElement('div');
  d.className = 'group-title';
  d.textContent = text;
  return d;
}

/**
 * カードは上下2段構成にする。
 * 上段（.card-top）: サムネイル＋品名・タグ。ここは折り返しても構わないので幅を優先する。
 * 下段（.card-bottom）: ステッパーや操作ボタン。stockCard/shoppingCard が中身を追加する。
 * サムネイルとボタン類を横1列に並べると、特に長い品名やステッパーの大型化と重なって
 * 品名の表示幅が極端に狭くなってしまうため、2段に分けている。
 */
function cardShell(item) {
  const card = document.createElement('div');
  card.className = 'card' + (
    item.urgency === '必須' ? ' urgent' :
    item.urgency === '急ぎ' ? ' soon' :
    item.urgency === '不要' ? ' skip' : ''
  );

  const top = document.createElement('div');
  top.className = 'card-top';

  const thumbSrc = imgSrcFor(item);
  if (thumbSrc) {
    const thumb = document.createElement('img');
    thumb.className = 'card-thumb';
    thumb.src = thumbSrc;
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.decoding = 'async';
    // Driveの共有設定変更やオフライン等で読み込めない場合は、崩れた画像アイコンのままにせず控えめなプレースホルダーに差し替える
    thumb.onerror = () => {
      const ph = document.createElement('span');
      ph.className = 'card-thumb card-thumb-placeholder';
      ph.textContent = '📦';
      thumb.replaceWith(ph);
    };
    thumb.onclick = () => withCurrentItem(item.id, openItemDialog);
    top.appendChild(thumb);
  }

  const main = document.createElement('div');
  main.className = 'card-main';
  main.onclick = () => withCurrentItem(item.id, openItemDialog);

  const name = document.createElement('div');
  name.className = 'card-name';
  name.textContent = item.name;
  main.appendChild(name);

  const sub = document.createElement('div');
  sub.className = 'card-sub';
  if (item.urgency === '不要') {
    sub.appendChild(tag(item.autoUnneeded ? '不要（自動）' : item.legacyUnneeded ? '不要（旧設定）' : '不要（手動）'));
  }
  (item.stores || []).forEach(s => sub.appendChild(tag(s)));

  if (item.targetStock != null) {
    const need = item.targetStock - item.stock;
    const label = need > 0
      ? `目標${fmtNum(item.targetStock)}${item.unit || ''}（あと${fmtNum(need)}補充）`
      : `目標${fmtNum(item.targetStock)}${item.unit || ''}`;
    sub.appendChild(tag(label, 'target'));
  }

  const due = dueLabel(item);
  if (due) sub.appendChild(tag(due, 'due'));

  const excluded = excludedLabel(item);
  if (excluded) sub.appendChild(tag(excluded, 'excluded'));

  const pace = paceLabel(item);
  if (pace) sub.appendChild(tag(pace, 'pace'));

  if (item.memo) sub.appendChild(tag(item.memo, 'pace'));

  main.appendChild(sub);
  top.appendChild(main);
  card.appendChild(top);

  const bottom = document.createElement('div');
  bottom.className = 'card-bottom';
  card.appendChild(bottom);

  return card;
}

function tag(text, cls = '') {
  const s = document.createElement('span');
  s.className = 'tag ' + cls;
  s.textContent = text;
  return s;
}

/** 買い物リストの「在庫 / 目標」のような、ラベル＋値の縦積み表示を作る */
function statBlock(label, value) {
  const box = document.createElement('div');
  box.className = 'stat';
  const l = document.createElement('span');
  l.className = 'stat-label';
  l.textContent = label;
  const v = document.createElement('span');
  v.className = 'stat-value';
  v.textContent = value;
  box.append(l, v);
  return box;
}

const quantityLabel = field => field === 'stock' ? '在庫数' : '購入予定数';

function showQuantity(button, item) {
  const field = button.dataset.quantity;
  button.textContent = fmtNum(quantityOf(item, field)) + (item.unit || '');
  button.setAttribute('aria-label', item.name + 'の' + quantityLabel(field) + ' ' + button.textContent + 'を直接入力');
}

function quantityStepper(item, field) {
  const stepper = document.createElement('div');
  stepper.className = field === 'stock' ? 'stepper' : 'stepper sm';
  const label = item.name + 'の' + quantityLabel(field);

  const stepButton = delta => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = delta < 0 ? '−' : '＋';
    button.setAttribute('aria-label', label + (delta < 0 ? 'を1減らす' : 'を1増やす'));
    button.onpointerdown = holdStepperLayout;
    button.onclick = () => {
      holdStepperLayout();
      return field === 'stock' ? changeStock(item, delta) : changePlanQty(item, delta);
    };
    return button;
  };

  const val = document.createElement('button');
  val.type = 'button';
  val.className = 'val';
  val.dataset.quantity = field;
  val.dataset.itemId = item.id;
  val.title = 'タップして直接入力';
  val.setAttribute('aria-haspopup', 'dialog');
  showQuantity(val, item);
  val.onclick = () => withCurrentItem(item.id, latest => openQuantityDialog(latest, field));

  stepper.append(stepButton(-1), val, stepButton(1));
  return stepper;
}

/** 在庫一覧のカード: ステッパー ＋ リスト追加ボタン（1タップ） */
function stockCard(item) {
  const card = cardShell(item);
  const bottom = card.querySelector('.card-bottom');
  bottom.appendChild(quantityStepper(item, 'stock'));

  const btn = document.createElement('button');
  btn.className = 'act add' + (item.onList ? ' on' : '');
  btn.textContent = item.onList ? '追加済' : 'リスト';
  btn.onclick = () => withCurrentItem(item.id, toggleList);
  bottom.appendChild(btn);

  return card;
}

/** 買い物リストのカード: 購入済みボタン */
function shoppingCard(item) {
  const card = cardShell(item);
  const bottom = card.querySelector('.card-bottom');

  const stats = document.createElement('div');
  stats.className = 'shop-stats';
  stats.appendChild(statBlock('在庫', fmtNum(item.stock) + (item.unit || '')));
  if (item.targetStock != null) {
    stats.appendChild(statBlock('目標', fmtNum(item.targetStock) + (item.unit || '')));
    const need = item.targetStock - item.stock;
    stats.appendChild(statBlock('不足', fmtNum(need > 0 ? need : 0) + (item.unit || '')));
  }

  const planStat = document.createElement('div');
  planStat.className = 'stat';
  const planLabel = document.createElement('span');
  planLabel.className = 'stat-label';
  planLabel.textContent = '予定';
  planStat.append(planLabel, quantityStepper(item, 'planQty'));
  stats.appendChild(planStat);

  bottom.appendChild(stats);

  const actions = document.createElement('div');
  actions.className = 'act-group';

  const excludeBtn = document.createElement('button');
  excludeBtn.className = 'act exclude';
  excludeBtn.textContent = 'リストから除外';
  excludeBtn.title = `${EXCLUDE_DAYS}日間、自動でリストに追加しないようにする`;
  excludeBtn.onclick = () => withCurrentItem(item.id, excludeFromList);
  actions.appendChild(excludeBtn);

  const btn = document.createElement('button');
  btn.className = 'act buy';
  btn.textContent = '購入済み';
  btn.onclick = () => withCurrentItem(item.id, openBuyDialog);
  actions.appendChild(btn);

  bottom.appendChild(actions);

  return card;
}

function setStatus(text, isError = false) {
  const el = $('#statusLine');
  el.textContent = text;
  el.classList.toggle('err', isError);
}

/**
 * 起動直後の同期が終わる前に編集操作をさせない。
 * ここでブロックしないと、他の端末での最新の変更をまだ取得していない
 * 古いキャッシュを元に保存してしまい、その変更を巻き戻してしまうことがある。
 */
function requireReady() {
  if (state.ready) return true;
  setStatus('起動直後の同期が完了するまでお待ちください…', true);
  return false;
}

// ---------------------------------------------------------------- ダイアログ

let quantityEdit = null;

function openQuantityDialog(item, field) {
  quantityEdit = { item, field };
  $('#quantityTitle').textContent = item.name + 'の' + quantityLabel(field);
  $('#quantityLabel').textContent = quantityLabel(field) + (item.unit ? '（' + item.unit + '）' : '');
  $('#quantityError').textContent = '';
  const input = $('#quantityForm').elements.qty;
  input.value = quantityOf(item, field);
  $('#quantityDialog').showModal();
  input.select();
}

let editingItem = null;
// 写真は選択直後にすぐ確定させず、保存ボタンを押したタイミングでアップロードする。
// pendingPhotoBlob: 新しく選んだ（まだアップロードしていない）縮小済み画像
// removePhotoRequested: 「×」で既存の写真を消すことを選んだか
let pendingPhotoBlob = null;
let removePhotoRequested = false;

function urgencyChoice(item) {
  if (item?.urgency !== '不要') return item?.urgency || '通常';
  return item.autoUnneeded ? AUTO_UNNEEDED_CHOICE : item.legacyUnneeded ? '不要' : MANUAL_UNNEEDED_CHOICE;
}

function openItemDialog(item) {
  if (!requireReady()) return;
  editingItem = item || null;
  pendingPhotoBlob = null;
  removePhotoRequested = false;
  const dlg = $('#itemDialog');
  // form.name はフォーム自身のname属性を指すため、必ず elements 経由で取る
  const f = $('#itemForm').elements;

  $('#itemDialogTitle').textContent = item ? '品目を編集' : '品目を追加';
  $('#btnDeleteItem').hidden = !item;
  showPhotoPreview(item ? imgSrcFor(item) : null);

  f.name.value = item?.name || '';
  f.category.value = item?.category || '';
  f.stock.value = item ? item.stock : 0;
  f.unit.value = item?.unit || '';
  f.targetStock.value = item?.targetStock ?? '';
  f.defaultQty.value = item?.defaultQty ?? '';
  f.urgency.value = urgencyChoice(item);
  f.dueDate.value = item?.dueDate || '';
  f.memo.value = item?.memo || '';
  f.storeExtra.value = '';

  // カテゴリ候補
  const dl = $('#categoryList');
  dl.innerHTML = '';
  [...new Set(state.items.map(i => i.category).filter(Boolean))].forEach(c => {
    const o = document.createElement('option');
    o.value = c;
    dl.appendChild(o);
  });

  // 購入先チェックボックス
  const box = $('#storeChecks');
  box.innerHTML = '';
  const known = state.stores.length ? state.stores : collectStores();
  known.forEach(s => {
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = s;
    cb.checked = !!item && (item.stores || []).includes(s);
    label.append(cb, document.createTextNode(s));
    box.appendChild(label);
  });

  dlg.showModal();
}

function readItemForm() {
  const f = $('#itemForm').elements;
  const checked = [...$('#storeChecks').querySelectorAll('input:checked')].map(c => c.value);
  const extra = f.storeExtra.value.split(/[,、]/).map(s => s.trim()).filter(Boolean);

  const autoUnneeded = f.urgency.value === AUTO_UNNEEDED_CHOICE;
  return {
    ...editingItem, // メモ等の編集でも除外期限・購入予定数を引き継いでから再判定する
    id: editingItem?.id || newId(),
    name: f.name.value.trim(),
    category: f.category.value.trim(),
    stores: [...new Set([...checked, ...extra])],
    stock: Number(f.stock.value) || 0,
    unit: f.unit.value.trim(),
    targetStock: f.targetStock.value === '' ? null : Number(f.targetStock.value),
    defaultQty: f.defaultQty.value === '' ? null : Number(f.defaultQty.value),
    urgency: autoUnneeded || f.urgency.value === MANUAL_UNNEEDED_CHOICE ? '不要' : f.urgency.value,
    autoUnneeded,
    legacyUnneeded: f.urgency.value === '不要',
    onList: editingItem?.onList || false,
    dueDate: f.dueDate.value || '',
    memo: f.memo.value.trim(),
    deleted: false,
    imageId: editingItem?.imageId ?? null // 写真自体の変更は保存ボタンのハンドラで別途反映する
  };
}

let buyingItem = null;

function openBuyDialog(item) {
  if (!requireReady()) return;
  buyingItem = item;
  const f = $('#buyForm').elements;
  $('#buyTitle').textContent = item.name + ' を購入済みにする';
  // 買い物リストで設定した「購入予定数」があればそれを優先し、無ければ defaultPlanQty() を使う
  f.qty.value = item.planQty ?? defaultPlanQty(item);

  const sel = f.store;
  sel.innerHTML = '';
  const opts = (item.stores && item.stores.length) ? item.stores : (state.stores.length ? state.stores : ['']);
  opts.forEach(s => {
    const o = document.createElement('option');
    o.value = s;
    o.textContent = s || '(未指定)';
    sel.appendChild(o);
  });
  if (state.storeFilter && opts.includes(state.storeFilter)) sel.value = state.storeFilter;

  // 前回単価があれば入力の手間を減らすため初期値に入れておく（金額が変わっていれば上書きしてもらう）
  const price = lastUnitPrice(item.id);
  f.unitPrice.value = price != null ? price : '';

  const pace = estimatePace(item.id);
  const hints = [];
  hints.push(pace
    ? `推定消費ペース: 1日あたり約${fmtNum(pace)}${item.unit || ''}`
    : '購入履歴が2回以上たまると消費ペースを表示します。');
  if (price != null) hints.push(`前回の単価: ¥${fmtNum(price)}`);
  $('#buyHint').textContent = hints.join(' / ');

  $('#buyDialog').showModal();
}

/** 品目編集ダイアログの写真プレビュー表示を切り替える。url が null なら未設定表示に戻す。 */
function showPhotoPreview(url) {
  const img = $('#itemPhotoPreview');
  const placeholder = $('#itemPhotoPlaceholder');
  const removeBtn = $('#btnRemovePhoto');
  if (url) {
    img.src = url;
    img.hidden = false;
    placeholder.hidden = true;
    removeBtn.hidden = false;
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    placeholder.hidden = false;
    removeBtn.hidden = true;
  }
}

function openSettings() {
  const f = $('#settingsForm').elements;
  f.apiUrl.value = state.apiUrl;
  f.apiKey.value = state.apiKey;
  $('#settingsHint').textContent = 'GASで「デプロイ → ウェブアプリ」を作成し、末尾が /exec のURLを貼り付けてください。';
  $('#settingsDialog').showModal();
}

// ---------------------------------------------------------------- イベント配線

function bindUI() {
  $('#tabs').addEventListener('click', ev => {
    const btn = ev.target.closest('.tab');
    if (!btn) return;
    state.view = btn.dataset.view;
    [...$('#tabs').children].forEach(b => b.classList.toggle('is-active', b === btn));
    render();
  });

  // 検索ボックスは再描画の対象外（入力中の文字やIME変換を壊さないため）。
  // 入力のたびに一覧だけを描き直す。
  $('#searchBox').addEventListener('input', ev => {
    state.searchText = ev.target.value;
    renderList();
  });

  $('#btnSync').onclick = () => sync();
  $('#btnAutoCheck').onclick = () => runAutoListCheck();
  $('#btnSettings').onclick = () => openSettings();
  $('#btnAdd').onclick = () => openItemDialog(null);
  $('#btnReceipt').onclick = async () => {
    if (!requireReady()) return;
    const { openReceipt } = await import('./receipt-dialog.js?v=receipt-1');
    openReceipt({
      items: state.items.filter(item => !item.deleted),
      stores: [...new Set([...state.stores, ...collectStores()])].filter(Boolean),
      hasReceipt: prefix => state.logs.some(log => log.purchaseId?.startsWith(prefix)),
      prepareImage: file => resizeImageFile(file, 3200, 0.94),
      save: saveReceiptPurchases
    });
  };

  $('#photoBox').onclick = () => $('#itemPhotoInput').click();
  $('#photoBox').onkeydown = ev => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); $('#itemPhotoInput').click(); }
  };

  $('#itemPhotoInput').addEventListener('change', async ev => {
    const file = ev.target.files[0];
    ev.target.value = ''; // 同じファイルを選び直せるようにする
    if (!file) return;
    try {
      setStatus('写真を処理中…');
      const blob = await resizeImageFile(file);
      pendingPhotoBlob = blob;
      removePhotoRequested = false;
      showPhotoPreview(URL.createObjectURL(blob));
      setStatus('');
    } catch (e) {
      setStatus('写真の処理に失敗しました: ' + e.message, true);
    }
  });

  $('#btnRemovePhoto').onclick = ev => {
    ev.stopPropagation();
    pendingPhotoBlob = null;
    removePhotoRequested = true;
    showPhotoPreview(null);
  };

  // ダイアログのボタンは type="button" ＋ 明示的なハンドラで処理する。
  // close イベントは非同期に発火するため、そこでフォームを読むと
  // 連続操作時に直前の入力を取りこぼす。
  document.querySelectorAll('[data-close]').forEach(btn => {
    btn.onclick = () => $('#' + btn.dataset.close).close();
  });

  // Enterキーでの暗黙送信を主ボタンの動作に寄せる
  const onEnter = (formSel, btnSel) => {
    $(formSel).addEventListener('submit', ev => { ev.preventDefault(); $(btnSel).click(); });
  };
  onEnter('#itemForm', '#btnSaveItem');
  onEnter('#buyForm', '#btnConfirmBuy');
  onEnter('#settingsForm', '#btnSaveSettings');

  $('#quantityForm').onsubmit = async ev => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const save = $('#btnSaveQuantity');
    if (save.disabled || !form.reportValidity()) return;
    save.disabled = true;
    try {
      await setQuantity(quantityEdit.item, quantityEdit.field, form.elements.qty.valueAsNumber);
      $('#quantityDialog').close();
    } catch (e) {
      $('#quantityError').textContent = e.message || '数量を保存できませんでした';
    } finally {
      save.disabled = false;
    }
  };

  // スマホのタップは稀に同じボタンで複数のクリックイベントを起こすことがある（連打・タップの誤検知）。
  // 保存系のボタンが多重に発火すると、2回目以降が閉じかけのダイアログや空のフォームを読んでしまい、
  // 正しく入力した値を直後に空で上書きしてしまう恐れがあるため、処理中は無視するようにする。
  const guardClick = (btnSel, fn) => {
    const btn = $(btnSel);
    let busy = false;
    btn.onclick = async () => {
      if (busy) return;
      busy = true;
      try { await fn(); } finally { busy = false; }
    };
  };

  guardClick('#btnSaveItem', async () => {
    const form = $('#itemForm');
    if (!form.reportValidity()) return;
    const original = editingItem;
    // 明示的に変更した緊急度だけを送る。もう一方の端末で設定した手動「不要」を
    // 古い編集画面のメモ保存や在庫変更で解除しない。
    const choice = form.elements.urgency.value;
    const listRule = choice === urgencyChoice(original) ? {} : { urgency: choice };
    const item = applyAutoListRules(readItemForm(), choice === urgencyChoice(original) ? original?.stock : undefined);
    if (!item.name) return;

    if (removePhotoRequested) {
      item.imageId = null;
    } else if (pendingPhotoBlob) {
      // 写真のアップロードはネットワーク通信を伴うため、ここで待つ。
      // 失敗した場合は品目自体の保存も中断し、「保存はされたが写真だけ消えた」状態を避ける。
      if (!navigator.onLine) {
        setStatus('オフライン中は写真を追加できません。オンライン復帰後にもう一度お試しください。', true);
        return;
      }
      try {
        setStatus('写真をアップロード中…');
        const dataUrl = await blobToDataUrl(pendingPhotoBlob);
        const res = await post('uploadImage', { itemId: item.id, dataUrl });
        item.imageId = res.fileId;
        state.imageUrls.set(res.fileId, URL.createObjectURL(pendingPhotoBlob));
        await DB.put('images', { id: res.fileId, blob: pendingPhotoBlob });
      } catch (e) {
        setStatus('写真のアップロードに失敗しました: ' + e.message, true);
        return;
      }
    }

    $('#itemDialog').close();
    await saveItem(item, { original, listRule });
    pendingPhotoBlob = null;
    removePhotoRequested = false;
  });

  guardClick('#btnDeleteItem', async () => {
    if (!editingItem) return;
    if (!confirm(`「${editingItem.name}」を削除しますか？`)) return;
    const target = editingItem;
    $('#itemDialog').close();
    await saveItem({ ...target, deleted: true, onList: false }, { original: target });
  });

  guardClick('#btnConfirmBuy', async () => {
    if (!buyingItem) return;
    const form = $('#buyForm');
    if (!form.reportValidity()) return;
    const f = form.elements;
    const item = buyingItem;
    const qty = Number(f.qty.value) || 0;
    const store = f.store.value;
    const unitPrice = f.unitPrice.value === '' ? null : Number(f.unitPrice.value);
    await markPurchased(item, qty, store, unitPrice);
    buyingItem = null;
    $('#buyDialog').close();
  });

  guardClick('#btnSaveSettings', async () => {
    const f = $('#settingsForm').elements;
    state.apiUrl = f.apiUrl.value.trim();
    state.apiKey = f.apiKey.value.trim();
    $('#settingsDialog').close();
    await DB.setMeta('apiUrl', state.apiUrl);
    await DB.setMeta('apiKey', state.apiKey);
    sync();
  });
}

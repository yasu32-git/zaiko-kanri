const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const gasSource = source('gas/main.gs');
const appSource = source('docs/app.js').replace(/^import .*$/m, '').replace(/^init\(\);$/m, '');
const dbHelpers = vm.runInNewContext(source('docs/db.js').replace(/^export /gm, '') +
  '\n;({ itemPatch, logKey, migrateQueuedPurchases })', { crypto: { randomUUID } });
const at = '2026-11-01T00:00:00.000Z';

class Sheet {
  constructor(id, header) { this.id = id; this.rows = [[...header]]; }
  getSheetId() { return this.id; }
  getLastRow() { return this.rows.length; }
  getLastColumn() { return this.rows[0].length; }
  getDataRange() { return { getValues: () => structuredClone(this.rows) }; }
  appendRow(row) { this.rows.push([...row]); }
  getRange(r, c, h, w) {
    return {
      getValues: () => this.rows.slice(r - 1, r - 1 + h).map(row => row.slice(c - 1, c - 1 + w)),
      setValue: value => { this.rows[r - 1][c - 1] = value; },
      setValues: values => {
        values.forEach((row, i) => {
          this.rows[r - 1 + i] ??= [];
          row.forEach((v, j) => { this.rows[r - 1 + i][c - 1 + j] = v; });
        });
        return { setFontWeight() {} };
      }
    };
  }
}

function server() {
  const gas = vm.createContext({});
  vm.runInContext(gasSource, gas);
  // 履歴の列を並べ替えた既存DB。「購入ID」列もまだない。
  const items = new Sheet(7, gas.ITEM_HEADERS);
  const logs = new Sheet(9, ['購入数', '日時', '品名', '単価', '購入後在庫', '品目ID', '購入先']);
  const sheets = { '品目マスタ': items, '購入履歴': logs, '購入先マスタ': new Sheet(10, gas.STORE_HEADERS) };
  const book = { getSheetByName: n => sheets[n], getId: () => 'test-book' };
  const milk = { id: 'milk', name: '牛乳', stock: 0, targetStock: 4, onList: true, urgency: '必須', memo: 'keep',
    imageId: 'photo', planQty: 2, dueDate: '2026-11-05', updatedAt: at };
  items.appendRow(gas.itemToRow(milk, items.rows[0], null));
  let locked = false;
  const api = { batchCalls: 0, failBatch: false };
  gas.LockService = { getScriptLock: () => ({
    waitLock() { assert.equal(locked, false); locked = true; },
    releaseLock() { locked = false; }
  }) };
  gas.SpreadsheetApp = { getActiveSpreadsheet: () => book, flush() {} };
  gas.Sheets = { Spreadsheets: { batchUpdate({ requests }, bookId) {
    assert.ok(locked);
    assert.equal(bookId, book.getId());
    assert.ok(requests.some(r => r.updateCells?.start.sheetId === items.id));
    assert.ok(requests.some(r => r.appendCells?.sheetId === logs.id));
    api.batchCalls++;
    if (api.failBatch) throw new Error('batch rejected');
    const value = cell => Object.values(cell.userEnteredValue || {})[0] ?? '';
    for (const r of requests) {
      if (r.updateCells) {
        const { start, rows } = r.updateCells;
        items.rows[start.rowIndex][start.columnIndex] = value(rows[0].values[0]);
      } else {
        logs.appendRow(r.appendCells.rows[0].values.map(value));
      }
    }
  } } };
  gas.json = data => JSON.parse(JSON.stringify(data));
  return Object.assign(api, { gas, items, logs,
    call(action, payload) { return gas.doPost({ postData: { contents: JSON.stringify({ action, payload }) } }); },
    snapshot() { return gas.json(gas.readAll()); }
  });
}

// 別々の端末キャッシュと通信を使い、実際の markPurchased → sync → doPost を通す。
function phone(api) {
  const queue = [];
  let seq = 0;
  const db = {
    async saveChange(item, change) { queue.push({ ...structuredClone(change), seq: ++seq }); },
    async saveReceipt(prefix, purchases) {
      if (state.logs.some(log => log.purchaseId?.startsWith(prefix))) return false;
      for (const { log } of purchases) queue.push({kind: 'log', payload: structuredClone(log), seq: ++seq});
      return true;
    },
    async queueForSync() {
      dbHelpers.migrateQueuedPurchases(structuredClone(queue), {
        put(row) { queue[queue.findIndex(q => q.seq === row.seq)] = row; },
        delete(key) { queue.splice(queue.findIndex(q => q.seq === key), 1); }
      });
      return structuredClone(queue);
    },
    async removeQueue(keys) { for (const k of keys) queue.splice(queue.findIndex(q => q.seq === k), 1); },
    async cacheIfQueueEmpty() { return queue.length === 0; }
  };
  const ui = { textContent: '', classList: { add() {}, remove() {}, toggle() {} } };
  const device = { queue, transport: (action, p) => api.call(action, p) };
  const ctx = vm.createContext({
    ...dbHelpers, DB: db, crypto: { randomUUID }, navigator: { onLine: false },
    document: { querySelector: () => ui },
    fetch: async (_, opt) => {
      const req = JSON.parse(opt.body);
      const reply = await device.transport(req.action, req.payload);
      return { json: async () => reply };
    }
  });
  vm.runInContext(appSource, ctx);
  ctx.render = () => {};
  ctx.updateBadge = async () => {};
  const state = vm.runInContext('state', ctx);
  Object.assign(state, { ready: true, apiUrl: 'mock', items: api.snapshot().items });
  return Object.assign(device, {
    ctx, state, ui,
    buy(qty, store, price, item = state.items[0]) { return ctx.markPurchased(item, qty, store, price); },
    async flush() {
      ctx.navigator.onLine = true;
      await ctx.sync();
      ctx.navigator.onLine = false;
    }
  });
}

test('2台で同じレシートをオフライン確定しても1件に収束し、続く普通の購入も同期する', async () => {
  const api = server(), first = phone(api), second = phone(api);
  const prefix = 'rcpt_' + 'a'.repeat(64) + '_';
  const entry = { itemId: 'milk', qty: 2, purchaseId: prefix + 'b'.repeat(32) };
  await first.ctx.saveReceiptPurchases(prefix, [entry], 'A');
  await assert.rejects(first.ctx.saveReceiptPurchases(prefix, [entry], 'A'), /すでに登録/);
  await second.ctx.saveReceiptPurchases(prefix, [{...entry, qty: 9}], 'B');
  await second.buy(3, 'C', 100);
  await first.flush(); await second.flush(); await first.flush();
  for (const d of [first, second]) {
    assert.equal(d.queue.length, 0);
    assert.equal(d.state.items[0].stock, 5);
    assert.equal(d.state.logs.length, 2);
  }
  assert.deepEqual(api.snapshot().logs.map(l => [l.qty,l.store]), [[2,'A'],[3,'C']]);
});

test('撮影後に対象品目が削除されていたらレシート全体を未確定にする', async () => {
  const api = server(), d = phone(api);
  const prefix = 'rcpt_' + 'c'.repeat(64) + '_';
  await assert.rejects(d.ctx.saveReceiptPurchases(prefix, [
    {itemId: 'milk', qty: 2, purchaseId: prefix + 'a'.repeat(32)},
    {itemId: 'missing', qty: 3, purchaseId: prefix + 'b'.repeat(32)}
  ], ''), /品目が見つかりません/);
  assert.equal(d.queue.length, 0);
  assert.equal(d.state.logs.length, 0);
  assert.equal(d.state.items[0].stock, 0);
});

test('オフライン中に1品目がシートで削除されても、ほかの明細は補充し履歴と一致する', async () => {
  const api = server();
  api.items.appendRow(api.gas.itemToRow({ id: 'rice', name: '米', stock: 2 }, api.items.rows[0], null));
  const d = phone(api);
  const prefix = 'rcpt_' + 'd'.repeat(64) + '_';
  await d.ctx.saveReceiptPurchases(prefix, [
    { itemId: 'milk', qty: 2, purchaseId: prefix + 'a'.repeat(32) },
    { itemId: 'rice', qty: 3, purchaseId: prefix + 'b'.repeat(32) }
  ], '');
  api.items.rows[1][api.items.rows[0].indexOf('削除')] = true;
  await d.flush();
  assert.equal(d.queue.length, 0);
  assert.match(d.ui.textContent, /補充を見送り.*牛乳/);
  assert.deepEqual(api.snapshot().logs.map(log => [log.itemId, log.qty, log.stockAfter]), [['rice', 3, 5]]);
  assert.equal(d.state.items.find(i => i.id === 'rice').stock, 5);
});

for (const reverse of [false, true]) {
  test('同じ在庫を見て2台で購入、到着順 ' + (reverse ? '妻→夫' : '夫→妻'), async () => {
    const api = server(), husband = phone(api), wife = phone(api);
    await Promise.all([husband.buy(2, 'A', 198), wife.buy(3, 'B', 0)]);
    const order = reverse ? [wife, husband] : [husband, wife];
    await order[0].flush(); await order[1].flush(); await order[0].flush();
    for (const device of [husband, wife]) {
      const item = device.state.items[0];
      assert.equal(item.stock, 5);
      assert.equal(item.urgency, '不要');
      assert.equal(item.onList, false);
      assert.equal(item.planQty, null);
      assert.equal(item.dueDate, '');
      assert.equal(item.imageId, 'photo');
      assert.deepEqual(Array.from(device.state.logs, l => l.stockAfter), [reverse ? 3 : 2, 5]);
      assert.equal(device.state.logs.reduce((n, l) => n + l.qty, 0), item.stock);
      assert.equal(device.state.logs.find(l => l.store === 'B').unitPrice, 0);
      assert.equal(new Set(device.state.logs.map(l => l.key)).size, 2);
      assert.equal(device.queue.length, 0);
    }
    assert.equal(api.batchCalls, 2);
  });
}

test('同じ品目・同一ミリ秒でも別IDは別の購入。同一ID再送は一度だけ', () => {
  const api = server();
  const p = { itemId: 'milk', purchaseId: 'one', at, qty: 2, stockAfter: 999 };
  assert.equal(api.call('purchase', p).data.stockAfter, 2);
  assert.equal(api.call('purchase', { ...p, purchaseId: 'two' }).data.stockAfter, 4);
  assert.equal(api.call('purchase', p).data.stockAfter, 2);
  assert.equal(api.snapshot().items[0].stock, 4);
  assert.equal(api.snapshot().logs.length, 2);
  assert.equal(api.call('purchase', { ...p, qty: 9 }).ok, false);
  assert.equal(api.batchCalls, 2);
});

test('確定後に応答が消失→他端末が購入→再送しても履歴2件と合計5個', async () => {
  const api = server(), first = phone(api), second = phone(api);
  await first.buy(2, 'A', null);
  const event = first.queue[0].payload;
  first.transport = (action, payload) => {
    api.call(action, payload);
    throw new Error('通信切断');
  };
  await first.flush();
  assert.equal(first.queue[0].payload.purchaseId, event.purchaseId);
  await second.buy(3, 'B', 123); await second.flush();
  first.transport = api.call;
  await first.flush();
  assert.equal(first.state.items[0].stock, 5);
  assert.equal(first.state.logs.length, 2);
  assert.equal(first.queue.length, 0);
  assert.equal(api.batchCalls, 2);
});

test('バッチ失敗なら在庫・履歴とも未反映、復帰後に同じ操作を送信', async () => {
  const api = server(), d = phone(api);
  await d.buy(0.5, 'A', null);
  api.failBatch = true;
  await d.flush();
  assert.equal(api.snapshot().items[0].stock, 0);
  assert.equal(api.snapshot().logs.length, 0);
  assert.equal(d.queue.length, 1);
  api.failBatch = false;
  await d.flush();
  assert.equal(api.snapshot().items[0].onList, true);
  assert.equal(api.snapshot().logs[0].stockAfter, 0.5);
  assert.equal(api.snapshot().logs[0].unitPrice, null);
  assert.equal(d.queue.length, 0);
});

test('オフラインで新規品目→購入→メモ編集。未送信を順に処理し、メモは在庫を上書きしない', async () => {
  const api = server(), d = phone(api);
  const rice = { id: 'rice', name: '米', stock: 1, targetStock: 10, onList: true };
  await d.ctx.saveItem(rice); await d.buy(2, 'A', null, rice);
  await d.ctx.saveItem({ ...d.state.items.find(i => i.id === 'rice'), memo: '米のメモ' });
  assert.equal(d.queue[2].payload.stock, undefined);
  const actions = [];
  d.transport = (action, payload) => {
    actions.push(action);
    const res = api.call(action, payload);
    if (action === 'purchase') api.call('purchase', { itemId: 'rice', purchaseId: 'other', at, qty: 4 });
    return res;
  };
  await d.flush();
  assert.deepEqual(actions, ['syncV2', 'purchase', 'syncV2']);
  const item = api.snapshot().items.find(i => i.id === 'rice');
  assert.equal(item.stock, 7);
  assert.equal(item.memo, '米のメモ');
  assert.equal(item.onList, true);
});

test('読取同期中に確定した購入を同じ同期で送り切る', async () => {
  const api = server(), d = phone(api);
  let release, started;
  const hold = new Promise(r => { release = r; });
  const reading = new Promise(r => { started = r; });
  let calls = 0;
  d.transport = async (action, payload) => {
    const reply = api.call(action, payload);
    if (++calls === 1) { started(); await hold; }
    return reply;
  };
  const pulling = d.flush();
  await reading; await d.buy(2, 'A', 100); release(); await pulling;
  assert.equal(calls, 3);
  assert.equal(d.queue.length, 0);
  assert.equal(d.state.items[0].stock, 2);
  assert.equal(d.state.logs.length, 1);
});

test('旧版の未送信購入と直後の在庫行を移行。後から編集したメモも保持', async () => {
  const api = server(), d = phone(api);
  const oldLog = { itemId: 'milk', name: '牛乳', at, qty: 2, stockAfter: 2, store: 'A', unitPrice: null };
  const oldItem = { ...d.state.items[0], stock: 2, planQty: null, dueDate: '', updatedAt: at };
  assert.equal(api.call('sync', { items: [oldItem], logs: [oldLog] }).ok, false);
  assert.equal(api.snapshot().items[0].stock, 0);
  d.queue.push({ seq: 5, kind: 'log', payload: oldLog }, { seq: 6, kind: 'item', payload: oldItem },
    { seq: 7, kind: 'item', payload: { ...oldItem, memo: '残すメモ' } });
  api.call('purchase', { purchaseId: 'other', itemId: 'milk', at, qty: 3 });
  await d.flush();
  assert.equal(api.snapshot().items[0].stock, 5);
  assert.equal(api.snapshot().items[0].memo, '残すメモ');
  assert.equal(api.snapshot().logs.length, 2);
});

test('旧版ですでに記録済みの購入は再加算しない。数量0・不正値は確定しない', () => {
  const api = server();
  api.logs.appendRow([2, at, '牛乳', '', 2, 'milk', 'A']);
  api.items.rows[1][api.items.rows[0].indexOf('在庫数')] = 2;
  const p = { itemId: 'milk', at, qty: 2, store: 'A', purchaseId: 'migrated-id', fromLegacyQueue: true };
  assert.equal(api.call('purchase', p).data.stockAfter, 2);
  for (const qty of [0, -1, null, '2']) {
    assert.equal(api.call('purchase', { ...p, qty, purchaseId: 'invalid' }).ok, false);
  }
  assert.equal(api.snapshot().items[0].stock, 2);
  assert.equal(api.snapshot().logs.length, 1);
  assert.equal(api.snapshot().logs[0].purchaseId, p.purchaseId);
  assert.equal(api.batchCalls, 0);
});

test('両端末の旧キューに同時刻・同数の別の購入が残っていても2件とも移行する', async () => {
  const api = server();
  const pair = [phone(api), phone(api)];
  for (const d of pair) {
    d.queue.push({ seq: 1, kind: 'log', payload: { itemId: 'milk', at, qty: 2, stockAfter: 2 } },
      { seq: 2, kind: 'item', payload: { ...d.state.items[0], stock: 2, dueDate: '', planQty: null } });
    await d.flush();
  }
  assert.equal(api.snapshot().items[0].stock, 4);
  assert.equal(new Set(api.snapshot().logs.map(l => l.purchaseId)).size, 2);
});

test('他端末の購入後に、古い画面のメモや棚卸しを送っても購入在庫を巻き戻さない', async () => {
  const api = server(), d = phone(api);
  const original = d.state.items[0];
  api.call('purchase', { itemId: original.id, purchaseId: 'elsewhere', at, qty: 3 });
  await d.flush();
  await d.ctx.saveItem({ ...original, memo: '追記' }, { original });
  await d.flush();
  assert.equal(api.snapshot().items[0].stock, 3);
  assert.equal(api.snapshot().items[0].memo, '追記');
  await d.ctx.saveItem({ ...original, stock: 1 }, { original });
  await d.flush();
  assert.equal(api.snapshot().items[0].stock, 3);
  assert.match(d.ui.textContent, /反映されなかった/);
});

test('古いGASに接続しても購入を破棄せず、更新後に同じIDで送れる', async () => {
  const api = server(), d = phone(api);
  await d.buy(2, 'A', null);
  const id = d.queue[0].payload.purchaseId;
  d.transport = () => ({ ok: false, error: 'unknown action: purchase' });
  await d.flush();
  assert.match(d.ui.textContent, /GASを最新版/);
  assert.equal(d.queue[0].payload.purchaseId, id);
  d.transport = api.call;
  await d.flush();
  assert.equal(d.queue.length, 0);
  assert.equal(api.snapshot().logs[0].purchaseId, id);
});

test('自動不要の由来を別端末へ同期し、1.2倍未満で通常、目標未満でリスト復帰、0で必須', async () => {
  const api = server(), buyer = phone(api), partner = phone(api);
  await buyer.buy(5, 'A', null); // 目標4。5は1.2倍以上。
  await buyer.flush(); await partner.flush();
  const item = () => partner.state.items[0];
  assert.equal(api.items.rows[1][api.items.rows[0].indexOf('緊急度')], '不要（自動）');
  for (const [delta, urgency, auto, onList] of [
    [-1, '通常', false, false], [-1, '通常', false, true], [-3, '必須', false, true]
  ]) {
    await partner.ctx.changeStock(item(), delta);
    await partner.flush();
    assert.deepEqual([item().urgency, item().autoUnneeded, item().onList], [urgency, auto, onList]);
  }
  await buyer.flush();
  assert.equal(buyer.state.items[0].urgency, '必須');
});

test('自動不要を手動の不要に変更すると、在庫0・再判定・購入後も保護される', async () => {
  const api = server(), d = phone(api);
  await d.buy(5, 'A', null); await d.flush();
  const item = () => d.state.items[0];
  const original = item();
  await d.ctx.saveItem(d.ctx.applyAutoListRules({ ...original, autoUnneeded: false }), { original });
  assert.equal(d.queue[0].payload.urgency, '不要');
  await d.flush();
  assert.equal(api.items.rows[1][api.items.rows[0].indexOf('緊急度')], '不要（手動）');
  await d.ctx.changeStock(item(), -5); await d.ctx.runAutoListCheck(); await d.flush();
  assert.deepEqual([item().urgency, item().autoUnneeded, item().onList], ['不要', false, false]);
  await d.ctx.toggleList(item()); // 明示的にリストへ戻して購入した場合
  await d.buy(1, 'A', null); await d.flush();
  assert.deepEqual([item().stock, item().urgency, item().onList], [1, '不要', false]);
});

test('🎯判定：除外中は不足による追加を抑制し、在庫0は必須。旧データの不要は維持', async () => {
  for (const [stored, stock, until, expectedUrgency, onList] of [
    ['不要（自動）', 2, '2099-12-31', '通常', false],
    ['不要（自動）', 0, '2099-12-31', '必須', true],
    ['不要（自動）', 2, '2000-01-01', '通常', true],
    ['不要', 2, '', '不要', false], ['不要', 0, '2099-12-31', '不要', false]
  ]) {
    const api = server();
    const h = api.items.rows[0], row = api.items.rows[1];
    for (const [key, value] of Object.entries({ 緊急度: stored, 在庫数: stock, 除外期限: until, 買い物リスト: false })) {
      row[h.indexOf(key)] = value;
    }
    const d = phone(api);
    await d.ctx.runAutoListCheck(); await d.flush();
    const item = d.state.items[0];
    assert.deepEqual([item.urgency, item.onList, item.excludedUntil], [expectedUrgency, onList, until || null]);
  }
});

test('店舗マスタにない購入先も編集・絞り込みの候補に残し、削除済みだけの店舗は除く', () => {
  const d = phone(server());
  d.state.stores = ['店舗B', '店舗A'];
  d.state.items[0].stores = ['店舗A', '手入力の店舗'];
  d.state.items.push({ id: 'deleted', deleted: true, stores: ['旧店舗'] });
  assert.deepEqual([...d.ctx.collectStores()], ['店舗B', '店舗A', '手入力の店舗']);
  d.state.storeFilter = '手入力の店舗';
  assert.deepEqual([...d.ctx.visibleItems()].map(item => item.id), ['milk']);
});

test('当日が期日の品目は「期日は今日」と表示する', () => {
  const d = phone(server());
  const today = new Date();
  const dueDate = [today.getFullYear(), today.getMonth() + 1, today.getDate()]
    .map(number => String(number).padStart(2, '0')).join('-');
  assert.equal(d.ctx.dueLabel({ dueDate }), '期日は今日');
});

test('品目編集で自動判定・手動指定・除外期限を読み分ける', async () => {
  const d = phone(server());
  const original = { ...d.state.items[0], stock: 5, urgency: '不要', autoUnneeded: true,
    onList: false, excludedUntil: '2099-12-31', planQty: 3 };
  d.state.items = [original];
  const fields = Object.fromEntries(['name', 'category', 'stock', 'unit', 'targetStock', 'defaultQty',
    'urgency', 'dueDate', 'memo', 'storeExtra'].map(name => [name, { value: '' }]));
  const el = { elements: fields, removeAttribute() {}, querySelectorAll: () => [], showModal() {} };
  d.ctx.document.querySelector = () => el;
  d.ctx.openItemDialog(original);
  assert.equal(fields.urgency.value, '不要（自動）');
  fields.stock.value = '2';
  const edited = d.ctx.applyAutoListRules(d.ctx.readItemForm());
  assert.deepEqual([edited.urgency, edited.autoUnneeded, edited.onList, edited.excludedUntil, edited.planQty],
    ['通常', false, false, '2099-12-31', 3]);
  fields.urgency.value = '不要（手動）';
  fields.stock.value = '0';
  const manual = d.ctx.applyAutoListRules(d.ctx.readItemForm());
  assert.deepEqual([manual.urgency, manual.autoUnneeded, manual.onList], ['不要', false, false]);
  fields.urgency.value = '通常';
  const released = d.ctx.applyAutoListRules(d.ctx.readItemForm());
  assert.deepEqual([released.urgency, released.onList], ['必須', true]);
});

test('同期前の端末が在庫を減らしても、もう一方の端末が設定した手動不要・除外を尊重する', async () => {
  for (const manual of [true, false]) {
    const api = server(), a = phone(api);
    await a.buy(5, 'A', null); await a.flush();
    const b = phone(api), snapshot = a.state.items[0];
    if (manual) {
      const original = b.state.items[0];
      await b.ctx.saveItem({ ...original, autoUnneeded: false }, { original, listRule: { urgency: '不要' } });
    } else {
      await b.ctx.toggleList(b.state.items[0]);
      await b.ctx.excludeFromList(b.state.items[0]);
    }
    await b.flush();
    a.state.clockOffsetMs = 1000; // 在庫の編集は後。手動設定を取得する前の表示から操作する。
    await a.ctx.changeStock(snapshot, manual ? -5 : -2); await a.flush();
    const item = a.state.items[0];
    assert.deepEqual([item.stock, item.urgency, item.onList], [manual ? 0 : 3, manual ? '不要' : '通常', false]);
    if (!manual) assert.ok(item.excludedUntil);
  }
});

test('緊急度の入力候補更新は並べ替え済みの実見出しを使い、既存の値を保持する', () => {
  const api = server(), sheet = api.items;
  sheet.rows = [['購入期日', '在庫数', '緊急度'], ['2026-11-09', 5, '不要']];
  const before = structuredClone(sheet.rows);
  const original = sheet.getRange.bind(sheet);
  let changedRange, choices;
  sheet.getMaxRows = () => 100;
  sheet.getRange = (...args) => ({
    ...original(...args), setDataValidation(rule) { changedRange = args; choices = rule; }
  });
  api.gas.SpreadsheetApp.newDataValidation = () => ({
    requireValueInList(values) { return { build: () => Array.from(values) }; }
  });
  api.gas.setupUrgencyChoices();
  assert.deepEqual(changedRange, [2, 3, 99, 1]);
  assert.ok(choices.includes('不要') && choices.includes('不要（自動）'));
  assert.deepEqual(sheet.rows, before);
});

test('同じカードを保存完了前に連打：在庫と予定を押した順に増減し、オフライン復帰後も一致する', async () => {
  const api = server(), d = phone(api), card = d.state.items[0];
  await Promise.all([
    d.ctx.changeStock(card, -1), d.ctx.changeStock(card, 1), d.ctx.changePlanQty(card, -1),
    d.ctx.changeStock(card, 1), d.ctx.changePlanQty(card, -1), d.ctx.changePlanQty(card, -1),
    d.ctx.changeStock(card, 1), d.ctx.changePlanQty(card, 1), d.ctx.changeStock(card, -1)
  ]);
  const quantities = () => [d.state.items[0].stock, d.state.items[0].planQty];
  assert.deepEqual(quantities(), [2, 1]);
  await d.flush();
  assert.deepEqual(quantities(), [2, 1]);
  assert.deepEqual([api.snapshot().items[0].stock, api.snapshot().items[0].planQty], [2, 1]);
  assert.equal(api.snapshot().logs.length, 0);
  assert.equal(d.queue.length, 0);
});

test('棚卸しの直接入力と直後の連打は順番どおり。予定だけの変更は在庫・履歴を変えない', async () => {
  const api = server(), d = phone(api), card = d.state.items[0];
  await Promise.all([
    d.ctx.setQuantity(card, 'stock', 6.5), d.ctx.changeStock(card, -1), d.ctx.changeStock(card, -1),
    d.ctx.setQuantity(card, 'planQty', 2.5), d.ctx.changePlanQty(card, 1)
  ]);
  await d.flush();
  const item = api.snapshot().items[0];
  assert.deepEqual([item.stock, item.planQty, item.autoUnneeded, item.onList], [4.5, 3.5, false, false]);
  assert.equal(api.snapshot().logs.length, 0);
  await d.ctx.setQuantity(d.state.items[0], 'stock', 0);
  await d.flush();
  assert.deepEqual([d.state.items[0].stock, d.state.items[0].urgency, d.state.items[0].onList], [0, '必須', true]);
  await d.ctx.setQuantity(d.state.items[0], 'planQty', 0);
  await d.flush();
  assert.equal(api.snapshot().items[0].planQty, 0);
});

test('同期の応答待ちに連打してすぐ購入数を開いても、最新の予定を使う。時計補正後も巻き戻らない', async () => {
  const api = server(), header = api.items.rows[0], row = api.items.rows[1];
  row[header.indexOf('購入予定数')] = '';
  row[header.indexOf('購入単位数')] = 3;
  const d = phone(api), card = d.state.items[0];
  let release, started;
  const hold = new Promise(r => { release = r; }), reading = new Promise(r => { started = r; });
  d.transport = async (action, payload) => {
    const reply = api.call(action, payload);
    started(); await hold;
    return reply;
  };
  const pulling = d.flush();
  await reading;
  const changes = [d.ctx.changeStock(card, 1), d.ctx.changePlanQty(card, 1), d.ctx.changePlanQty(card, 1)];
  let planAtOpen;
  changes.push(d.ctx.withCurrentItem(card.id, item => { planAtOpen = d.ctx.quantityOf(item, 'planQty'); }));
  release();
  await Promise.all([...changes, pulling]);
  assert.equal(planAtOpen, 5);
  d.state.clockOffsetMs -= 60000;
  await Promise.all([d.ctx.changeStock(card, 1), d.ctx.changeStock(card, 1)]);
  await d.flush();
  assert.deepEqual([api.snapshot().items[0].stock, api.snapshot().items[0].planQty], [3, 5]);
  assert.doesNotMatch(d.ui.textContent, /反映されなかった/);
});

test('直接入力は不正値や編集中に変わった在庫を上書きせず、その後の有効な操作は保存できる', async () => {
  const api = server(), d = phone(api), original = d.state.items[0];
  for (const value of [NaN, '', null, -1, 0.25, Infinity]) {
    await assert.rejects(d.ctx.setQuantity(original, 'stock', value), /入力/);
  }
  assert.equal(d.queue.length, 0);
  api.call('purchase', { itemId: 'milk', purchaseId: 'partner', at, qty: 3 });
  await d.flush();
  await assert.rejects(d.ctx.setQuantity(original, 'stock', 6), /編集中に数量が 3/);
  assert.equal(d.queue.length, 0);
  await d.ctx.setQuantity(d.state.items[0], 'stock', 6);
  await d.flush();
  assert.equal(api.snapshot().items[0].stock, 6);
  assert.equal(api.snapshot().logs.length, 1);
});

test('1タップの端末保存に失敗しても後続のタップは止まらず、保存済みの値から続ける', async () => {
  const api = server(), d = phone(api), card = d.state.items[0], db = d.ctx.DB;
  const saveChange = db.saveChange;
  db.saveChange = () => { db.saveChange = saveChange; throw new Error('端末への保存に失敗'); };
  const failed = d.ctx.changeStock(card, 1);
  const following = [d.ctx.changeStock(card, 1), d.ctx.changeStock(card, 1)];
  await assert.rejects(failed, /端末への保存に失敗/);
  await Promise.all(following);
  await d.flush();
  assert.equal(api.snapshot().items[0].stock, 2);
  assert.equal(d.queue.length, 0);
});

test('日常の増減で不要→通常→不足→必須→通常を循環し、別端末・履歴も一致する', async () => {
  const api = server(), d = phone(api), item = () => d.state.items[0];
  await d.ctx.saveItem({ ...item(), targetStock: 10 }, { listRule: {} });
  await d.buy(12, 'A', null); await d.flush();
  assert.deepEqual([item().stock, item().urgency, item().autoUnneeded, item().onList], [12, '不要', true, false]);
  for (const [qty, urgency, auto, onList] of [
    [11, '通常', false, false], [10, '通常', false, false], [9, '通常', false, true],
    [0, '必須', false, true], [1, '通常', false, true],
    [12, '不要', true, false], [0, '必須', false, true]
  ]) {
    await d.ctx.setQuantity(item(), 'stock', qty);
    assert.deepEqual([item().urgency, item().autoUnneeded, item().onList], [urgency, auto, onList], '端末: '+qty);
    await d.flush();
    const other = phone(api).state.items[0];
    assert.deepEqual([other.urgency, other.autoUnneeded, other.onList], [urgency, auto, onList], '同期後: '+qty);
  }
  assert.equal(api.snapshot().logs.length, 1);
  assert.equal(api.snapshot().logs[0].qty, 12);
});

test('除外はリストだけを抑制。除外中も過剰→通常→必須の判定を続ける', async () => {
  const api = server(), d = phone(api), item = () => d.state.items[0];
  await d.ctx.saveItem({ ...item(), excludedUntil: '2099-12-31' });
  for (const [qty, urgency, auto, onList] of [
    [5, '不要', true, false], [4.5, '通常', false, false], [3, '通常', false, false],
    [0, '必須', false, true], [1, '通常', false, false]
  ]) {
    await d.ctx.setQuantity(item(), 'stock', qty); await d.flush();
    assert.deepEqual([item().urgency, item().autoUnneeded, item().onList, item().excludedUntil],
      [urgency, auto, onList, '2099-12-31']);
  }
});

test('目標変更・未設定と🎯でも同じ再判定。予定・除外期限・メモは保持する', async () => {
  const api = server(), d = phone(api), item = () => d.state.items[0];
  await d.ctx.setQuantity(item(), 'stock', 5); await d.flush();
  for (const target of [6, 4, null, 0]) {
    const original = item();
    await d.ctx.saveItem(d.ctx.applyAutoListRules({ ...original, targetStock: target }),
      { original, listRule: {} });
    await d.flush();
    assert.equal(item().urgency, target === 4 ? '不要' : '通常');
    if (target === 6) assert.equal(item().onList, true);
    assert.equal(item().planQty, 2);
    assert.equal(item().memo, 'keep');
  }
  api.items.rows[1][api.items.rows[0].indexOf('緊急度')] = '不要（自動）';
  await d.flush(); await d.ctx.runAutoListCheck(); await d.flush();
  assert.equal(item().urgency, '通常');
  assert.equal(item().autoUnneeded, false);
});

test('GASと端末の境界条件を照合：0・小数・目標未設定・除外・手動指定', () => {
  const api = server(), d = phone(api);
  for (const stored of ['不要（自動）', '不要（手動）', '不要', '通常', '急ぎ', '必須']) {
    for (const target of [null, 0, 4, 10]) for (const stock of [0, 0.5, 3.5, 4, 4.5, 4.8, 5, 10, 11, 12]) {
      for (const until of ['', '2000-01-01', '2099-12-31']) for (const onList of [false, true]) {
        const item = { urgency: stored.startsWith('不要') ? '不要' : stored, autoUnneeded: stored === '不要（自動）',
          legacyUnneeded: stored === '不要', stock, targetStock: target, excludedUntil: until, onList };
        const front = d.ctx.applyAutoListRules(item);
        const back = api.gas.stockListState(stored, onList, stock, target, until);
        const encoded = front.urgency === '不要' ? front.autoUnneeded ? '不要（自動）' : front.legacyUnneeded ? '不要' : '不要（手動）' : front.urgency;
        assert.deepEqual([encoded, front.onList], [back.urgency, back.onList], JSON.stringify(item));
      }
    }
  }
});

test('旧設定から通常を選び直すと自動判定へ戻り、明示した手動不要とは区別して同期する', async () => {
  const api = server(), h = api.items.rows[0];
  api.items.rows[1][h.indexOf('緊急度')] = '不要';
  const d = phone(api);
  const original = d.state.items[0];
  assert.equal(original.legacyUnneeded, true);
  assert.equal(d.ctx.urgencyChoice(original), '不要');
  await d.ctx.saveItem(d.ctx.applyAutoListRules({ ...original, urgency: '通常', autoUnneeded: false, legacyUnneeded: false }),
    { original, listRule: { urgency: '通常' } });
  await d.flush();
  assert.deepEqual([d.state.items[0].urgency, d.state.items[0].onList, d.state.items[0].legacyUnneeded], ['必須', true, false]);
  const latest = d.state.items[0];
  await d.ctx.saveItem({ ...latest, urgency: '不要', autoUnneeded: false },
    { original: latest, listRule: { urgency: '不要（手動）' } });
  await d.flush();
  assert.equal(api.items.rows[1][h.indexOf('緊急度')], '不要（手動）');
  const other = phone(api);
  assert.equal(other.ctx.urgencyChoice(other.state.items[0]), '不要（手動）');
  await other.ctx.changeStock(other.state.items[0], 1); await other.flush();
  assert.equal(other.state.items[0].onList, false);
});

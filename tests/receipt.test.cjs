const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webcrypto } = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../docs/receipt.js'), 'utf8');
const modulePromise = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
if (!globalThis.crypto) globalThis.crypto = webcrypto;
const master = [
  { id: 'milk', name: '牛乳', defaultQty: 1 },
  { id: 'roll', name: 'トイレットペーパー', defaultQty: 18 },
  { id: 'grain', name: 'もち麦', defaultQty: 3 },
  { id: 'apple', name: 'りんご', deleted: true }
];

test('全半角・OCRの文字間スペースと購入先を照合し、レジ点数を購入ロットへ換算', async () => {
  const { parseReceipt, stockQuantity } = await modulePromise;
  const result = parseReceipt('業務 スーパー\n牛 乳　２点　￥396\nﾄｲﾚｯﾄﾍﾟｰﾊﾟｰ18ロール　¥640\n2個 × @320\nもち麦 800g ¥350\nりんご　¥100\n小 計 ¥1486\n現金 ¥2000', master, ['業務スーパー', 'コストコ']);
  assert.equal(result.store, '業務スーパー');
  assert.deepEqual(result.rows.map(r => [r.itemId, r.count]), [['milk', 2], ['roll', 2], ['grain', 1], ['', 1]]);
  assert.deepEqual(result.rows.slice(0, 3).map((r, i) => stockQuantity(master[i], r.count)), [2, 36, 3]);
});

test('容量・バラ入り数・金額・値引・税・支払いを補充数として取り込まない', async () => {
  const { parseReceipt } = await modulePromise;
  const result = parseReceipt('牛乳 1000ml 198円\nもち麦 6個入 ¥980\n牛乳 値 引 -20\n消費税 84\n返品 牛乳 ¥198\n牛乳 -198\n合計 ¥1242\nもち麦 ¥500', master);
  assert.deepEqual(result.rows.map(r => [r.itemId, r.count]), [['milk', 1], ['grain', 1]]);
  assert.deepEqual(parseReceipt('返品レシート\n牛乳 198', master).rows, []);
});

test('数量行は直前の商品だけに適用し、曖昧・未登録の品名は対象外にする', async () => {
  const { parseReceipt } = await modulePromise;
  const result = parseReceipt('牛乳 @198×2\n低脂肪牛乳 ¥198\n北海道低脂肪牛乳 ¥220\nお菓子 ¥120\n数量 3\nポイント 2\n数量 20', [...master, { id: 'low', name: '低脂肪牛乳' }]);
  assert.deepEqual(result.rows.map(r => [r.itemId, r.count]), [['milk', 2], ['low', 1], ['', 1], ['', 3]]);
});

test('同じ画像・品目には同じ購入IDを発行。行の順序や他の品目の除外に依存しない', async () => {
  const { photoPurchasePrefix, receiptPurchases } = await modulePromise;
  const prefix = await photoPurchasePrefix(new Blob(['photo-a']));
  const other = await photoPurchasePrefix(new Blob(['photo-b']));
  assert.notEqual(prefix, other);
  assert.equal(prefix, await photoPurchasePrefix(new Blob(['photo-a'])));
  const result = await receiptPurchases(prefix, [{itemId:'milk', qty:2}, {itemId:'', qty:NaN}, {itemId:'roll',qty:18}, {itemId:'milk',qty:0.5}]);
  assert.deepEqual(result.map(r => r.qty), [2.5, 18]);
  assert.match(result[0].purchaseId, /^rcpt_[0-9a-f]{64}_[0-9a-f]{32}$/);
  assert.notEqual(result[0].purchaseId, result[1].purchaseId);
  assert.equal(result[0].purchaseId, (await receiptPurchases(prefix, [{itemId:'milk', qty:3}]))[0].purchaseId);
  for (const qty of [0, -1, 0.25, NaN, Infinity]) {
    await assert.rejects(receiptPurchases(prefix, [{itemId:'milk', qty}]), /補充数/);
  }
  await assert.rejects(receiptPurchases(prefix, [{itemId:'', qty:0}]), /品目/);
});

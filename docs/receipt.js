// レシートの数量はレジを通した点数。品目の購入単位を掛けて在庫の単位に換算する。
function normalizeName(value) {
  return value.normalize('NFKC').toLowerCase()
    .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 96))
    .replace(/[\s・･*※「」()\[\]]/g, '');
}

const priceAtEnd = /(?:[¥\\]\s*\d[\d,]*|\d[\d,]*\s*円|\s+\d[\d,]*)(?:\s*[*※軽外内税])?\s*$/;
const quantityPatterns = [
  /(?:数量\s*[:=]?\s*|[@¥]\s*[\d,]+\s*[×x*]\s*)(\d+)/i,
  /(?:^|[\s(])(\d+)\s*(?:点|個|コ|本|袋|パック)?\s*[×x*]\s*[@¥]\s*[\d,]+/i,
  /(?:^|[\s(])(\d+)\s*(?:点|個|コ)(?=\s|$|[)@×x*¥])/i,
  /(?:^|\s)[×x]\s*(\d+)(?=\s|$|[)点個])/i
];

function quantityIn(line) {
  for (const pattern of quantityPatterns) {
    const match = line.match(pattern);
    if (match) return { count: Number(match[1]), token: match[0] };
  }
  return null;
}

function matchItem(label, items) {
  const key = normalizeName(label);
  const exact = items.filter(i => i.key === key);
  const matches = exact.length ? exact : items.filter(i => i.key.length >= 2 && key.includes(i.key));
  return matches.length === 1 ? matches[0].id : '';
}

export function parseReceipt(text, master, stores = []) {
  const items = master.filter(i => !i.deleted && i.name.trim()).map(i => ({ id: i.id, key: normalizeName(i.name) }));
  const lines = text.normalize('NFKC').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const header = lines.slice(0, 10).map(normalizeName);
  const merchants = stores.filter(s => header.some(line => line.includes(normalizeName(s))));
  const rows = [];
  let previous = null;
  for (const line of lines) {
    const compact = line.replace(/\s/g, '');
    if (/^(?:小計|合計|商品合計|総合計|お買上(?:げ)?合計|お支払(?:い)?額|TOTAL\b)/i.test(compact)) break;
    if (/^(?:返品|返金|取消)(?:レシート|伝票|明細)/.test(compact)) return { rows: [], store: '' };
    if (/値引|割引|返品|返金|取消|クーポン|ポイント|会員|お預[かり]|お釣|釣銭|消費税|税率|対象額|電話|領収|クレジット|支払|カード番号|レシート番号|[▲△]/.test(compact) ||
        /(?:^|[\s¥])[-−]\s*[¥\d]/.test(line) ||
        /^(?:TEL|登録番号|レジ[番号\d]|取引No|\d{4}[年/.-]\d{1,2}[月/.-])/i.test(compact)) {
      previous = null;
      continue;
    }
    const quantity = quantityIn(line);
    // 「2個 × @198」のように、点数・単価が商品名の次の行に印字される店舗もある。
    if (quantity && /^[\s\d.,@¥\\×x*()点個コ本袋パック数量:=円]+$/i.test(line)) {
      if (previous) previous.count = quantity.count;
      previous = null;
      continue;
    }
    previous = null;
    const price = line.match(priceAtEnd);
    let label = line.replace(priceAtEnd, '').trim();
    const labelQuantity = quantityIn(label);
    if (labelQuantity) label = label.replace(labelQuantity.token, ' ').trim();
    label = label.replace(/^\d{4,}\s+/, '').replace(/^[*※]+|[*※]+$/g, '').trim();
    if (!/[\p{L}]/u.test(label) || /^[\d\s@¥\\.,×x点個]+$/i.test(label)) continue;
    const itemId = matchItem(label, items);
    if (!price && !itemId && !quantity) continue;
    previous = { label, itemId, count: quantity?.count ?? 1 };
    rows.push(previous);
  }
  return { rows, store: merchants.length === 1 ? merchants[0] : '' };
}

export function stockQuantity(item, count) {
  const lot = Number(item?.defaultQty) > 0 ? Number(item.defaultQty) : 1;
  return lot * count;
}

async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function photoPurchasePrefix(file) {
  return 'rcpt_' + await sha256(await file.arrayBuffer()) + '_';
}

// 同じ品目が数行に分かれていても、1画像・1品目につき1つの安定した購入IDを使う。
export async function receiptPurchases(prefix, selections) {
  const totals = new Map();
  for (const { itemId, qty } of selections) {
    if (!itemId) continue;
    if (!(qty > 0) || !Number.isSafeInteger(qty * 2)) throw new Error('補充数を0.5以上、0.5刻みで入力してください。');
    const total = (totals.get(itemId) || 0) + qty;
    if (!Number.isSafeInteger(total * 2)) throw new Error('補充数を確認してください。');
    totals.set(itemId, total);
  }
  if (!totals.size) throw new Error('補充する品目を1つ以上選んでください。');
  return Promise.all(Array.from(totals, async ([itemId, qty]) => ({
    itemId, qty, purchaseId: prefix + (await sha256(new TextEncoder().encode(itemId))).slice(0, 32)
  })));
}

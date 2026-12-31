import { parseReceipt, photoPurchasePrefix, receiptPurchases, stockQuantity } from './receipt.js?v=inventory-ui-1';

const $ = id => document.getElementById(id);

async function readPhoto(blob, signal, onProgress) {
  const { default: ocr } = await import('./vendor/receipt-ocr-6/tesseract.esm.min.js');
  const base = new URL('./vendor/receipt-ocr-6/', import.meta.url).href;
  let worker;
  let finished = false;
  let interrupt;
  const interrupted = new Promise((_, reject) => { interrupt = reject; });
  const cancel = () => interrupt(new DOMException('読み取りを中止しました', 'AbortError'));
  if (signal.aborted) throw new DOMException('読み取りを中止しました', 'AbortError');
  signal.addEventListener('abort', cancel, { once: true });
  const read = async () => {
    const created = await ocr.createWorker('jpn', ocr.OEM.LSTM_ONLY, {
      workerPath: base + 'worker.min.js', workerBlobURL: false,
      corePath: base, langPath: base.slice(0, -1), cacheMethod: 'none',
      logger: m => { if (!finished && !signal.aborted && m.status === 'recognizing text') onProgress(m.progress); },
      errorHandler: error => interrupt(new Error(String(error)))
    });
    if (finished) { await created.terminate(); return; }
    worker = created;
    await worker.setParameters({ tessedit_pageseg_mode: ocr.PSM.SINGLE_BLOCK, preserve_interword_spaces: '1' });
    const result = await worker.recognize(blob);
    return result.data.text;
  };
  try {
    return await Promise.race([read(), interrupted]);
  } finally {
    finished = true;
    signal.removeEventListener('abort', cancel);
    if (worker) await worker.terminate();
  }
}

function addRow(container, row, items, onChange) {
  const entry = document.createElement('div');
  entry.className = 'receipt-entry';
  const name = document.createElement('p');
  name.textContent = row.label;
  const controls = document.createElement('div');
  controls.className = 'row';
  const itemLabel = document.createElement('label');
  itemLabel.append('在庫の品目');
  const select = document.createElement('select');
  select.add(new Option('対象外（品目を選択）', ''));
  for (const item of items) select.add(new Option(item.name, item.id));
  select.value = row.itemId;
  itemLabel.append(select);
  const qtyLabel = document.createElement('label');
  const unit = document.createElement('span');
  const qty = document.createElement('input');
  qty.type = 'number';
  qty.inputMode = 'decimal';
  qty.min = '0.5';
  qty.step = '0.5';
  qty.required = true;
  qtyLabel.append(unit, qty);
  const packInfo = document.createElement('small');
  packInfo.className = 'hint';
  function chooseItem() {
    const item = items.find(i => i.id === select.value);
    unit.textContent = item?.unit ? '補充数（' + item.unit + '）' : '補充数';
    qty.disabled = !item;
    qty.value = item ? stockQuantity(item, row.count) : '';
    packInfo.hidden = !item || !(item.defaultQty > 0 && item.defaultQty !== 1);
    if (!packInfo.hidden) packInfo.textContent = 'レジ ' + row.count + '点 × 購入単位 ' + item.defaultQty + (item.unit || '');
    onChange();
  }
  controls.append(itemLabel, qtyLabel);
  entry.append(name, controls, packInfo);
  container.append(entry);
  select.onchange = chooseItem;
  qty.oninput = onChange;
  chooseItem();
}

export function openReceipt({ items, stores, hasReceipt, prepareImage, save }) {
  const dialog = $('receiptDialog');
  if (dialog.open) return;
  const rows = $('receiptRows');
  const review = $('receiptReview');
  const notice = $('receiptNotice');
  const submit = $('receiptSave');
  const store = $('receiptStore');
  let scan, prefix = '', saving = false;

  function updateButton() {
    const selected = [...rows.querySelectorAll('select')].filter(select => select.value);
    const count = new Set(selected.map(select => select.value)).size;
    submit.disabled = saving || !prefix || !count;
    submit.textContent = count ? count + '品目を在庫に反映' : '在庫に反映';
  }

  function showRows(parsed) {
    store.replaceChildren(new Option('指定なし', ''));
    for (const value of stores) store.add(new Option(value, value));
    store.value = parsed.store;
    review.hidden = false;
    for (const row of parsed.rows) addRow(rows, row, items, updateButton);
    updateButton();
  }

  async function scanFile(input) {
    const file = input.files[0];
    if (!file || saving) return;
    scan?.abort();
    scan = new AbortController();
    const { signal } = scan;
    prefix = '';
    rows.replaceChildren();
    review.hidden = true;
    updateButton();
    notice.textContent = '写真を確認しています…';
    try {
      const key = await photoPurchasePrefix(file);
      if (signal.aborted) return;
      if (hasReceipt(key)) { notice.textContent = 'この写真の購入はすでに登録されています。'; return; }
      prefix = key;
      notice.textContent = '日本語の読み取りを準備しています…';
      const blob = await prepareImage(file);
      if (signal.aborted) return;
      const text = await readPhoto(blob, signal, progress => {
        notice.textContent = '文字を読み取り中… ' + Math.round(progress * 100) + '%';
      });
      if (signal.aborted) return;
      const parsed = parseReceipt(text, items, stores);
      showRows(parsed);
      notice.textContent = parsed.rows.length ? '明細を確認してください。' : '商品行を読み取れませんでした。撮り直すか、明細を追加してください。';
    } catch (error) {
      if (signal.aborted) return;
      console.warn('レシートの読み取りに失敗しました', error);
      if (prefix) showRows({ rows: [], store: '' });
      notice.textContent = prefix ? '写真を読み取れませんでした。オンラインで撮り直すか、明細を追加できます。' : 'この写真を開けませんでした。写真を選び直してください。';
    } finally {
      if (input.files[0] === file) input.value = '';
    }
  }

  function reset() {
    scan?.abort();
    $('receiptCapture').value = $('receiptFile').value = '';
    rows.replaceChildren();
    review.hidden = true;
    prefix = '';
    updateButton();
  }
  reset();
  notice.textContent = items.length ? '' : '先に在庫一覧の「＋」から品目を登録してください。';
  $('receiptCamera').disabled = $('receiptPhotos').disabled = !items.length;
  $('receiptCamera').onclick = () => { if (!saving) $('receiptCapture').click(); };
  $('receiptPhotos').onclick = () => { if (!saving) $('receiptFile').click(); };
  for (const id of ['receiptCapture', 'receiptFile']) $(id).onchange = e => scanFile(e.target);
  $('receiptAddLine').onclick = () => {
    if (!saving) addRow(rows, { label: '追加した明細', itemId: '', count: 1 }, items, updateButton);
  };
  $('receiptClose').onclick = () => { if (!saving) { scan?.abort(); dialog.close(); } };
  dialog.oncancel = e => { if (saving) e.preventDefault(); else scan?.abort(); };
  dialog.onclose = () => { if (!dialog.open) reset(); };
  $('receiptForm').onsubmit = async e => {
    e.preventDefault();
    if (saving || submit.disabled) return;
    const selections = [...rows.children].map(row => ({
      itemId: row.querySelector('select').value, qty: row.querySelector('input').valueAsNumber
    }));
    const merchant = store.value;
    saving = true;
    updateButton();
    try {
      await save(prefix, await receiptPurchases(prefix, selections), merchant);
      dialog.close();
    } catch (error) {
      notice.textContent = error.message || '補充を保存できませんでした。';
    } finally {
      saving = false;
      updateButton();
    }
  };
  dialog.showModal();
  dialog.scrollTop = 0;
}

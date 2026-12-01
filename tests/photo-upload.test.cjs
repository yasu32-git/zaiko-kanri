const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../gas/main.gs'), 'utf8');

for (const [name, extra] of [
  ['新規の写真を保存できる', {}],
  ['旧版のアプリから差し替えても元の写真を保持する', { oldFileId: 'previous-thumbnail' }],
  ['別のDriveファイルのIDを指定されてもそのファイルに触れない', { oldFileId: 'unrelated-document' }]
]) {
  test(name, () => {
    const lookedUp = [];
    const trashed = [];
    const uploads = [];
    const gas = vm.createContext({
      LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
      Utilities: {
        base64Decode: value => Buffer.from(value, 'base64'),
        newBlob: (bytes, mimeType, name) => ({ bytes, mimeType, name })
      },
      DriveApp: {
        Access: { ANYONE_WITH_LINK: 'link' }, Permission: { VIEW: 'view' },
        getFileById(id) {
          lookedUp.push(id);
          return { setTrashed: () => trashed.push(id) };
        }
      }
    });
    vm.runInContext(source, gas);
    gas.json = value => value;
    gas.getOrCreateImageFolder = () => ({
      createFile(blob) {
        uploads.push(blob);
        return { setSharing() {}, getId: () => 'new-thumbnail' };
      }
    });

    const payload = { itemId: 'test-item', dataUrl: 'data:image/jpeg;base64,/9j/2Q==', ...extra };
    const result = gas.doPost({ postData: { contents: JSON.stringify({ action: 'uploadImage', payload }) } });
    assert.equal(result.ok, true);
    assert.equal(result.data.fileId, 'new-thumbnail');
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].mimeType, 'image/jpeg');
    assert.deepEqual(trashed, []);
    assert.deepEqual(lookedUp, []);
  });
}

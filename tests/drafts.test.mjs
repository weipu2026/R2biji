/* ============================================================
 * 本地加密草稿:IndexedDB 里必须是密文、AAD 绑定分类名、错钥匙解不开
 *
 * Node 没有 IndexedDB,这里用一个最小内存替身驱动事务语义;
 * 加密/解密走真实 crypto.js,不 mock。
 * ============================================================ */
import test from 'node:test';
import assert from 'node:assert/strict';

import { deriveDraftKey } from '../public/js/crypto.js';
import { saveDraft, loadDraft, listDrafts, deleteDraft, clearDrafts } from '../public/js/drafts.js';

class FakeDB {
  constructor() {
    this.store = new Map();
    this.objectStoreNames = { contains: () => true };
  }

  transaction() {
    const tx = {};
    tx.objectStore = () => ({
      put: (rec) => this.req(() => { this.store.set(rec.cat, rec); return rec.cat; }, tx),
      get: (key) => this.req(() => this.store.get(key), tx),
      getAll: () => this.req(() => [...this.store.values()], tx),
      delete: (key) => this.req(() => { this.store.delete(key); return undefined; }, tx),
      clear: () => this.req(() => { this.store.clear(); return undefined; }, tx),
    });
    return tx;
  }

  req(fn, tx) {
    const r = {};
    queueMicrotask(() => {
      try {
        r.result = fn();
        r.onsuccess?.();
        tx.oncomplete?.();
      } catch {
        tx.onerror?.();
      }
    });
    return r;
  }

  close() {}
}

class FakeIndexedDB {
  constructor() { this.db = new FakeDB(); }
  open() {
    const r = {};
    queueMicrotask(() => {
      r.result = this.db;
      r.onupgradeneeded?.();
      r.onsuccess?.();
    });
    return r;
  }
}

globalThis.indexedDB = new FakeIndexedDB();

const data = (text) => ({
  notes: [{ id: 'n1', title: '机密标题', content: text, order: 1000, createdAt: 1, updatedAt: 1, attachments: [] }],
  trash: [],
});

test('草稿落盘是密文:IndexedDB 里看不到标题/正文', async () => {
  const key = await deriveDraftKey(new Uint8Array(32).fill(7));
  assert.equal(await saveDraft(key, '甲', data('这是一段不该出现在磁盘上的正文'), { etag: 'e1' }), true);

  const rec = globalThis.indexedDB.db.store.get('甲');
  assert.ok(rec, '必须有记录');
  assert.equal(rec.cat, '甲');
  assert.equal(rec.etag, 'e1');
  assert.ok(rec.iv instanceof Uint8Array);
  assert.ok(rec.ct instanceof Uint8Array);
  const raw = Buffer.from(rec.ct).toString('utf8');
  assert.equal(raw.includes('不该出现在磁盘上'), false, '密文里不得出现明文');
  assert.equal(JSON.stringify(rec).includes('机密标题'), false, '整条记录都不得带明文');
});

test('读回:同一把草稿钥匙能解密,字段完整', async () => {
  const key = await deriveDraftKey(new Uint8Array(32).fill(8));
  await saveDraft(key, '乙', data('正文'), { etag: 'e2', base: [['n1', { updatedAt: 1, hash: 'h' }]] });
  const got = await loadDraft(key, '乙');
  assert.ok(got);
  assert.equal(got.data.notes[0].content, '正文');
  assert.equal(got.etag, 'e2');
  assert.deepEqual(got.base, [['n1', { updatedAt: 1, hash: 'h' }]]);
});

test('AAD 绑定分类名:把记录挪到另一个分类名下解不开,且坏草稿会被清掉', async () => {
  const key = await deriveDraftKey(new Uint8Array(32).fill(9));
  await saveDraft(key, '原名', data('x'));
  const db = globalThis.indexedDB.db;
  const rec = db.store.get('原名');
  db.store.set('别名', { ...rec, cat: '别名' });
  assert.equal(await loadDraft(key, '别名'), null, '分类名参与 AAD,换名必须解不开');
  assert.equal(db.store.has('别名'), false, '解不开的草稿应被清除,避免每次解锁都弹失败');
});

test('错钥匙(换库/换 DEK)解不开,不返回脏数据', async () => {
  const k1 = await deriveDraftKey(new Uint8Array(32).fill(1));
  const k2 = await deriveDraftKey(new Uint8Array(32).fill(2));
  await saveDraft(k1, '丙', data('secret'));
  assert.equal(await loadDraft(k2, '丙'), null);
});

test('清单 / 删除 / 清空', async () => {
  await clearDrafts(); // 各用例共享同一个内存替身,先清掉前几条
  const key = await deriveDraftKey(new Uint8Array(32).fill(3));
  await saveDraft(key, 'a', data('a'));
  await saveDraft(key, 'b', data('b'));
  const list = await listDrafts();
  assert.deepEqual(list.map((d) => d.cat).sort(), ['a', 'b']);
  assert.ok(list.every((d) => d.notes === 1));

  await deleteDraft('a');
  assert.equal((await listDrafts()).some((d) => d.cat === 'a'), false);

  await clearDrafts();
  assert.deepEqual(await listDrafts(), []);
});

/* ============================================================
 * 本地加密草稿(IndexedDB)—— 保存失败 / 锁屏 / 杀进程时的最后一道保险
 *
 * 云端主数据仍是唯一权威:草稿只在「有未保存改动」时写,保存成功即删。
 * 草稿用 DEK 派生的**独立子密钥**(crypto.deriveDraftKey)加密,
 * AAD 绑定分类名 —— 同一份草稿搬到别的分类名下解不开。
 *
 * 不存明文、不存主密码、不存令牌:IndexedDB 里只有
 * {cat, iv, ct, savedAt, etag, notes}。锁屏后即使有人翻出这堆字节,
 * 没有主密码派生的 DEK 也解不开。
 * ============================================================ */

import { gcmEncrypt, gcmDecrypt } from './crypto.js';

const DB_NAME = 'jmbiji-drafts';
const DB_VERSION = 1;
const STORE = 'drafts';
const AAD_PREFIX = 'JMBIJI-draft-v1:';

const te = new TextEncoder();

/** 当前环境有没有 IndexedDB(隐私模式/老浏览器可能没有;没有就静默降级) */
export function draftsAvailable() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openDb() {
  return new Promise((resolve, reject) => {
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'cat' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
    req.onblocked = () => reject(new Error('IndexedDB 被其他标签页占用'));
  });
}

function run(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(STORE, mode); } catch (e) { db.close(); reject(e); return; }
    const store = tx.objectStore(STORE);
    let result;
    try { result = fn(store); } catch (e) { db.close(); reject(e); return; }
    tx.oncomplete = () => { db.close(); resolve(result && result.__req ? result.__req.result : result); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('IndexedDB 事务失败')); };
    tx.onabort = () => { db.close(); reject(tx.error || new Error('IndexedDB 事务中止')); };
  }));
}

const reqWrap = (req) => ({ __req: req });

/**
 * 写一份草稿(覆盖同分类的旧草稿)。
 * @param {CryptoKey} draftKey deriveDraftKey(dek)
 * @param {string} catName
 * @param {object} data 归一化后的 {notes, trash}
 * @param {{etag?:string|null, savedAt?:number}} [meta]
 * @returns {Promise<boolean>} 是否真的写入(false = 环境不支持 / 序列化失败)
 */
export async function saveDraft(draftKey, catName, data, meta = {}) {
  if (!draftsAvailable() || !draftKey) return false;
  try {
    const plain = te.encode(JSON.stringify(data));
    const aad = te.encode(AAD_PREFIX + catName);
    const { nonce, ct } = await gcmEncrypt(draftKey, plain, aad);
    await run('readwrite', (store) => reqWrap(store.put({
      cat: catName,
      iv: nonce,
      ct,
      savedAt: Number.isFinite(meta.savedAt) ? meta.savedAt : Date.now(),
      etag: meta.etag || null,
      notes: Array.isArray(data?.notes) ? data.notes.length : 0,
      // 逐篇三方合并的基线(只存 {id,updatedAt,hash},不存正文)
      base: Array.isArray(meta.base) ? meta.base : null,
    })));
    return true;
  } catch (e) {
    // 配额满 / 隐私模式:草稿是增强项,不能反过来打断编辑
    console.warn('本地草稿写入失败(不影响云端保存):', e);
    return false;
  }
}

/**
 * 读并解密一份草稿。
 * @returns {Promise<null | {data:object, savedAt:number, etag:string|null, notes:number}>}
 */
export async function loadDraft(draftKey, catName) {
  if (!draftsAvailable() || !draftKey) return null;
  let rec;
  try {
    rec = await run('readonly', (store) => reqWrap(store.get(catName)));
  } catch { return null; }
  if (!rec || !(rec.iv instanceof Uint8Array) || !(rec.ct instanceof Uint8Array)) return null;
  try {
    const aad = te.encode(AAD_PREFIX + catName);
    const plain = await gcmDecrypt(draftKey, rec.iv, rec.ct, aad);
    return {
      data: JSON.parse(new TextDecoder().decode(plain)),
      savedAt: rec.savedAt || 0,
      etag: rec.etag || null,
      notes: rec.notes || 0,
      base: Array.isArray(rec.base) ? rec.base : null,
    };
  } catch (e) {
    // 解不开 = 草稿属于另一个库(DEK 换了)或已损坏:删掉,别让它永远弹「恢复失败」
    console.warn('本地草稿无法解密,已丢弃:', e);
    await deleteDraft(catName);
    return null;
  }
}

/** 列出全部草稿的元信息(不解密,不返回正文) */
export async function listDrafts() {
  if (!draftsAvailable()) return [];
  try {
    const rows = await run('readonly', (store) => reqWrap(store.getAll()));
    return (rows || []).map((r) => ({
      cat: r.cat,
      savedAt: r.savedAt || 0,
      notes: r.notes || 0,
    })).sort((a, b) => b.savedAt - a.savedAt);
  } catch { return []; }
}

export async function deleteDraft(catName) {
  if (!draftsAvailable()) return;
  try { await run('readwrite', (store) => reqWrap(store.delete(catName))); } catch { /* 清不掉不影响主流程 */ }
}

/** 清空全部草稿(「清除本机凭据」/ 换库时用) */
export async function clearDrafts() {
  if (!draftsAvailable()) return;
  try { await run('readwrite', (store) => reqWrap(store.clear())); } catch { /* 同上 */ }
}

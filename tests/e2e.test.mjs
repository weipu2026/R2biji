/* ============================================================
 * 端到端集成测试:真 api.js 客户端 ↔ 真 worker.js(内存 R2)
 * 覆盖单测抓不住的「层间契约」:建库→解锁→增删改→多端冲突→改密码换令牌
 * (改密码后 Bearer 必须同步更换,否则后续请求 401 —— 曾在此抓出真 bug)
 * ============================================================ */
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleApi } from '../worker/worker.js';
import { MemoryR2 } from '../worker/memory-r2.mjs';
import * as API from '../public/js/api.js';
import { Library } from '../public/js/lib.js';
import * as V from '../public/js/vaultlib.js';
import * as F from '../public/js/format.js';
import { hexToBytes, sha256Hex } from '../public/js/crypto.js';
import { saveSession, loadSession } from '../public/js/session.js';

const ITER = 1000;

/* Node 没有 localStorage,给个 Map 版替身(session.js 与 api.js 都按「不可用就降级」写,
 * 这里提供可用版本,才能测到真实路径) */
globalThis.localStorage = (() => {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
})();

/* 把浏览器 fetch 桥接到纯函数核心 handleApi。
 * 刻意不构造 undici 的 Request/Response(受限沙箱里其内部惰性 WASM 必然
 * 实例化失败,产生 unhandledRejection 噪音),用纯对象模拟网络层:
 * - 头部键统一小写(真实 HTTP 传输语义);
 * - 字符串体编码为字节(handleApi 只收 Uint8Array/null);
 * - 响应提供 api.js 用到的最小面(ok/status/headers.get/json/arrayBuffer)。 */
let env = { VAULT: new MemoryR2(), ALLOW_NO_ACCESS_KEY: '1' };
const te = new TextEncoder();

/** 每个用例开头调用:换一个全新的内存桶。
 *  共用同一个桶会让用例之间互相污染(建库会 409),而这类污染恰好会掩盖真 bug。 */
function freshEnv() { env = { VAULT: new MemoryR2(), ALLOW_NO_ACCESS_KEY: '1' }; }

function fakeRes(out) {
  const raw = out.body;
  const headers = new Map(Object.entries(out.headers || {}));
  /* ★ 必须复刻真实 Response 的「响应体只能读一次」语义(2026-09-29):
   *   真实 fetch 的 Response 第二次 json()/arrayBuffer() 会抛
   *   `TypeError: Body is unusable`,而旧 mock 每次都能读 —— 于是
   *   「req() 读一次判 access-key、errFrom(res) 又读一次」这条真缺陷
   *   在离线测试里完全看不出来(2026-09-29 审计 P3 就是靠这条 mock 分叉漏掉的)。
   *   mock 与真实服务的语义分叉是最危险的一类假绿:被测代码错、断言照样绿。 */
  let used = false;
  const once = () => {
    if (used) throw new TypeError('Body is unusable: Body has already been read');
    used = true;
  };
  return {
    ok: out.status >= 200 && out.status < 300,
    status: out.status,
    get bodyUsed() { return used; },
    headers: { get: (k) => headers.get(String(k).toLowerCase()) ?? null },
    json: async () => { once(); return JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw ?? new Uint8Array())); },
    arrayBuffer: async () => { once(); return (raw instanceof Uint8Array ? raw.slice().buffer : te.encode(String(raw ?? '')).buffer); },
  };
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url, 'http://localhost');
  const headers = {};
  const h = init.headers || (typeof input !== 'string' ? Object.fromEntries(input.headers || []) : null) || {};
  for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v);
  let body = init.body ?? null;
  if (typeof body === 'string') body = te.encode(body);
  const out = await handleApi(init.method || 'GET', url.href, headers, body, env);
  return fakeRes(out);
};

/** 端上模拟「解锁」:拉 vault.json → 解锁 → setToken → 构建 Library */
async function unlockAs(password, prevEtag = null) {
  const { status, json, etag } = await API.fetchVault();
  assert.equal(status, 200, 'vault.json 应已存在');
  const res = await V.unlockVault(json, password);
  assert.ok(res.ok, `解锁失败:${res?.reason}`);
  API.setToken(res.authKeyHex);
  const keys = await V.deriveAllKeys(res.dek);
  return new Library(keys, json, res.dek, etag ?? prevEtag);
}

test('全生命周期:建库 → 写读 → 多端 CAS 冲突 → 改密码换令牌 → 旧令牌失效', async () => {
  freshEnv();
  API.clearToken();

  /* ---- 建库(设备 A) ---- */
  const { json, dek, authKeyHex } = await V.createVault('旧密码abc', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  assert.equal(created.status, 201);
  assert.ok(created.etag, '建库响应必须带回 etag(改密码 CAS 的基线)');
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 409, '重复建库必须被拒');
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await a.rescan();

  /* ---- A 建分类 + 附件并保存 ---- */
  await a.createCategory('秘钥');
  const cat = a.categoryInfo('秘钥');
  cat.data.notes.push({
    id: 'n1', title: 'CF 中转', content: '**base_url**: https://x',
    order: 1000, createdAt: 1, updatedAt: 1, attachments: [],
  });
  const img = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const att = await a.addAttachment(img, '截图.png');
  cat.data.notes[0].attachments.push({ file: att.file, name: '截图.png' });
  assert.deepEqual(await a.saveCategory('秘钥'), { ok: true });

  /* ---- 附件内容寻址去重 + 读回一致 ---- */
  const att2 = await a.addAttachment(img, '换名.png');
  assert.equal(att2.existed, true, '同图重复入库应去重');
  assert.deepEqual(await a.readAttachment(att.file), img);

  /* ---- 设备 B 解锁同一库,读到的内容一致 ---- */
  const b = await unlockAs('旧密码abc');
  await b.rescan();
  const bCat = await b.loadCategory('秘钥');
  assert.equal(bCat.notes[0].title, 'CF 中转');
  assert.deepEqual(await b.readAttachment(att.file), img);

  /* ---- 多端 CAS:A、B 同时持有同一版本,B 覆盖后 A 再存 → 冲突;force 可覆盖 ---- */
  bCat.notes[0].content = 'B 改的';
  assert.deepEqual(await b.saveCategory('秘钥'), { ok: true });
  cat.data.notes[0].content = 'A 改的(基于旧版本)';
  assert.deepEqual(await a.saveCategory('秘钥'), { conflict: true }, '旧 etag 写入必须被拒(412)');
  assert.deepEqual(await a.saveCategory('秘钥', { force: true }), { ok: true }, 'force 以服务器当前版本为基线覆盖');

  /* ---- 改主密码:令牌必须同步更换,旧令牌立即失效 ---- */
  const oldToken = (await V.unlockVault((await API.fetchVault()).json, '旧密码abc')).authKeyHex;
  assert.equal(await sha256Hex(hexToBytes(oldToken)), (await API.fetchVault()).json.auth.hash);
  await a.changeMasterPassword('新密码xyz');
  // 旧令牌打服务端 → 401
  const oldRes = await fetch('/api/cats', { headers: { authorization: `Bearer ${oldToken}` } });
  assert.equal(oldRes.status, 401, '旧令牌必须立即失效');
  // a 实例(库内已换新令牌)继续可用
  await a.rescan();
  const aCat = await a.loadCategory('秘钥');
  assert.equal(aCat.notes[0].content, 'A 改的(基于旧版本)');
  aCat.notes[0].content = '改密码后仍能正常保存';
  assert.deepEqual(await a.saveCategory('秘钥'), { ok: true }, '改密码后不刷新页面就能继续保存');

  /* ---- 用新密码在"另一台设备"解锁,验证数据完好 ---- */
  const c = await unlockAs('新密码xyz');
  await c.rescan();
  const cCat = await c.loadCategory('秘钥');
  assert.equal(cCat.notes[0].content, '改密码后仍能正常保存');
  assert.equal(cCat.notes[0].attachments[0].file, att.file, '附件引用跨改密码不变');
  assert.deepEqual(await c.readAttachment(att.file), img);

  /* ---- 版本历史:保存自动留档,快照引用必须护住 blob 不被误清 ---- */
  const liveBlobs = await API.listBlobs();
  assert.ok(liveBlobs.some((f) => f.endsWith('.md')), '保存应已自动产生版本快照 blob(内容寻址 .md)');
  const liveRefs = new Set([att.file]);
  for (const n of cCat.notes) for (const s of (n.snaps || [])) liveRefs.add(s.file);
  const removedLive = await c.cleanupOrphanBlobs();
  assert.ok(removedLive.every((f) => !liveRefs.has(f)),
    '清理不许碰任何仍被引用的 blob(图片与快照);可清的只应是合并槽滚动后遗弃的孤儿');

  /* ---- 孤儿清理:删笔记引用后回收(快照随引用消失,一并回收) ---- */
  /* ⚠️ 上一轮 cleanup 走的是 force 重拉,cat.data 已被**换成新对象** ——
   *   手里这份旧引用再改就改到不相干的对象上了(2026-10-06 审计 P0-2 修复时踩到)。
   *   取数据一律重新 loadCategory,不要跨 force 复用旧引用。 */
  const cCat2 = await c.loadCategory('秘钥');
  cCat2.notes = [];
  await c.saveCategory('秘钥');
  const removed = await c.cleanupOrphanBlobs();
  assert.ok(removed.includes(att.file), '被删笔记的图片必须被回收');
  assert.ok(removed.every((f) => f !== '' && f.endsWith('.md') || f === att.file), '回收清单只应含孤儿 blob');
  assert.equal((await API.listBlobs()).length, 0, 'notes 已清空:图片与版本快照全部失去引用,桶应被清空');
});

test('★ 备份中心:分类删除后仍能从 backup/ 找回并恢复为新分类', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('备份恢复密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();

  await a.createCategory('旧分类');
  a.categoryInfo('旧分类').data.notes.push({
    id: 'n1', title: '删库前的笔记', content: '还在吗', order: 1000,
    createdAt: 1, updatedAt: 1, attachments: [], tags: ['测试', '备份'], fav: true,
  });
  await a.saveCategory('旧分类');
  await a.deleteCategory('旧分类');
  assert.equal(a.categoryInfo('旧分类'), null, '前提:分类已从当前清单消失');

  const groups = await a.listBackupGroups();
  const group = groups.find((g) => g.name === '旧分类');
  assert.ok(group, '备份中心必须还能看见已删除分类的备份目录');
  const list = await a.listBackups('旧分类');
  assert.ok(list.length >= 2, '保存与删除应各留下一份备份');

  /* ★ 不能假设 list[0] 一定是「有笔记那版」:两次备份可能落在同一毫秒,
   *   服务端只能按上传时间排序,同毫秒时先后不确定(2026-12-05 CI 因此红过一次)。
   *   按内容找到目标备份,才是在验「能恢复删除前的数据」这件事本身。 */
  let target = null;
  for (const b of list) {
    const bytes = await API.getBackup('旧分类', b.file);
    const data = await V.decryptCategory(a.keys.contentKey, bytes);
    if (data.notes?.[0]?.title === '删库前的笔记') { target = b; break; }
  }
  assert.ok(target, '备份里必须能找回删除前那版');

  const name = await a.restoreCategoryFromBackup('旧分类', target.file, '恢复分类');
  assert.equal(name, '恢复分类');
  assert.equal(a.categoryInfo('恢复分类').data.notes[0].title, '删库前的笔记');

  // 服务端也真的有了这个分类;重新扫描后仍能解开
  await a.rescan();
  const cat = await a.loadCategory('恢复分类');
  assert.equal(cat.notes[0].content, '还在吗');
  assert.deepEqual(cat.notes[0].tags, ['测试', '备份'], '标签必须随分类密文一起恢复');
  assert.equal(cat.notes[0].fav, true, '收藏状态必须随分类密文一起恢复');
});

/* ★ 2026-10-06 审计 P0:「已解密的分类」在 rescan 后仍是**旧明文**
 * (rescan 有意保留 data,只锁屏才整体丢弃)。清理若直接拿旧明文清点引用,
 * 清点面就是「本机上次打开该分类时」的库 —— 此后别的设备传上来的图不在引用里,
 * 会被当孤儿删掉,而 blobs 没有备份层 = 永久丢失。
 * 反向验证:去掉 loadAllCategories 的 force,本用例的 removedB 必须含 attB.file(失败)。 */
test('孤儿清理:必须用当下明文清点(已解密分类也要强制重拉,否则删掉别端刚传的图)', async () => {
  freshEnv();
  API.clearToken();

  const { json, dek, authKeyHex } = await V.createVault('陈旧清点密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);

  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();
  await a.createCategory('资料');

  /* 设备 A:打开并保存过一次 → cat.data 已解密并缓存在内存(此后不再碰它) */
  a.categoryInfo('资料').data.notes.push({
    id: 'n1', title: '本机笔记', content: 'A 写的', order: 1000, createdAt: 1, updatedAt: 1, attachments: [],
  });
  assert.deepEqual(await a.saveCategory('资料'), { ok: true });
  await a.loadCategory('资料');
  assert.ok(a.categoryInfo('资料').data, '前提:A 内存里已有该分类的解密明文');

  /* 设备 B:同一库,给这篇笔记补一张图并保存(A 完全不知情) */
  const b = await unlockAs('陈旧清点密码abc');
  await b.rescan();
  const bCat = await b.loadCategory('资料');
  const imgB = new Uint8Array([137, 80, 78, 71, 9, 9, 9]);
  const attB = await b.addAttachment(imgB, '别端截图.png');
  bCat.notes[0].attachments = [{ file: attB.file, name: '别端截图.png' }];
  assert.deepEqual(await b.saveCategory('资料'), { ok: true });

  /* 设备 A:点「清理未引用图片」——绝不能把 B 的图当孤儿删掉 */
  const stale = a.categoryInfo('资料').data.notes[0].attachments.length; // 0 = A 的缓存确实是旧的
  assert.equal(stale, 0, '前提:A 的缓存里没有 B 后加的那张图');
  const removed = await a.cleanupOrphanBlobs();
  assert.ok(!removed.includes(attB.file), '别端刚上传的图片被当成孤儿删掉了(不可恢复)');
  assert.ok(await env.VAULT.head(`blobs/${attB.file}`), 'B 的图片必须原样留在 R2');
  assert.deepEqual(await a.readAttachment(attB.file), imgB, '图片必须仍能读回原始字节');
});

/* ★ 2026-10-12 全站审计 P1:清点的判据必须是「**这一轮**重拉成了没有」,
 * 而不是「内存里有没有明文」。
 *   rescan() 有意保留已解密明文,而 loadCategory(force) 失败时**不会**清掉那份旧明文
 *   ⇒ `!cat.data` 对「重拉失败、但有几小时前旧明文」的分类不成立:它会带着**过时的
 *   引用面**进入清点,此后别的设备上传、当前确实被引用的图片会被判成孤儿删掉。
 *   而 blobs 是全应用唯一**没有备份层**的东西 —— 删了不可恢复。
 *   反向验证:把 cleanupOrphanBlobs 的判据改回 `!cat.data`,本用例必须变红(不再抛错)。 */
test('孤儿清理:本轮重拉失败的分类必须记名并整次中止(有旧明文也不能照清)', async () => {
  freshEnv();
  API.clearToken();

  const { json, dek, authKeyHex } = await V.createVault('清点判据密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);

  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();
  await a.createCategory('资料');
  await a.createCategory('工作');

  const imgA = new Uint8Array([137, 80, 78, 71, 1, 1, 1]);
  const imgB = new Uint8Array([137, 80, 78, 71, 2, 2, 2]);
  const attA = await a.addAttachment(imgA, 'a.png');
  const attB = await a.addAttachment(imgB, 'b.png');
  const catA = await a.loadCategory('资料');
  catA.notes.push({ id: 'n1', title: 'A', content: 'x', order: 1000, createdAt: 1, updatedAt: 1, attachments: [{ file: attA.file, name: 'a.png' }] });
  assert.deepEqual(await a.saveCategory('资料'), { ok: true });
  const catB = await a.loadCategory('工作');
  catB.notes.push({ id: 'n2', title: 'B', content: 'y', order: 1000, createdAt: 1, updatedAt: 1, attachments: [{ file: attB.file, name: 'b.png' }] });
  assert.deepEqual(await a.saveCategory('工作'), { ok: true });

  const before = (await API.listBlobs()).slice().sort();
  assert.ok(before.length >= 2, '前提:桶里确实有 blob —— 有被误删的可能');
  assert.ok(a.categoryInfo('资料').data, '前提:「资料」内存里有解密明文(旧判据正是被它骗过的)');

  /* 只让「资料」的重拉失败(一次网络抖动),其余分类照常 */
  const realFetch = globalThis.fetch;
  const target = '/api/cat?key=' + encodeURIComponent('资料');
  globalThis.fetch = (input, init) => {
    const u = String(typeof input === 'string' ? input : input.url);
    if (u.includes(target)) return Promise.reject(new TypeError('Failed to fetch'));
    return realFetch(input, init);
  };
  let thrown = null;
  try {
    await a.cleanupOrphanBlobs();
  } catch (e) {
    thrown = e;
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.ok(thrown, '有分类重拉失败就必须中止清理 —— 静默继续等于拿旧引用面去删图片');
  assert.equal(thrown.code, 'unreadable', `错误码应为 unreadable,实际:${thrown && thrown.code}`);
  assert.match(thrown.message, /资料/, '错误信息必须点名是哪个分类读不到(否则用户无从下手)');
  assert.deepEqual((await API.listBlobs()).slice().sort(), before, '中止时一张都不许删');
});

/* ============================================================
 * 版本历史的**成本契约**(2026-10-06 审计 P1/P2 重构)
 *
 * 快照存的是「上一版」正文,且只在**内容真的变了**时才留档:
 *   首存 0 次上传(此前老库首次保存是每篇笔记一次串行 blob 上传)
 *   改 1 篇 = 1 次上传;无改动保存 = 0 次
 * 这条一旦退化成「每次保存给当前正文拍档」,就会回到 N 次串行上传 +
 * 每次保存对全部分类做一遍 SHA-256+HMAC(实测占本地加密开销 40~60%)。
 * ============================================================ */

test('快照成本:首存 0 次上传 / 改 1 篇 1 次 / 无改动 0 次', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('快照成本密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);

  // 数 blob 上传次数(包一层 R2.put,不动产品代码)
  const origPut = env.VAULT.put.bind(env.VAULT);
  let puts = 0;
  env.VAULT.put = async (key, ...rest) => {
    if (String(key).startsWith('blobs/')) puts += 1;
    return origPut(key, ...rest);
  };
  try {
    const lib = new Library(await V.deriveAllKeys(dek), json, dek, null);
    await lib.rescan();
    await lib.createCategory('大库');
    const cat = lib.categoryInfo('大库').data;
    const body = 'x'.repeat(8 * 1024);
    for (let i = 0; i < 20; i++) {
      cat.notes.push({
        id: `n${i}`, title: `笔记${i}`, content: `${body}\n第${i}篇`,
        order: (i + 1) * 1000, createdAt: 1, updatedAt: 1, attachments: [],
      });
    }
    await lib.loadCategory('大库'); // 解密 → 预置「上一版」记忆位

    puts = 0;
    assert.deepEqual(await lib.saveCategory('大库'), { ok: true });
    assert.equal(puts, 0, '★ 首存不得产生任何快照上传(20 篇不该是 20 次)');

    cat.notes[7].content = `${body}\n第7篇(改过了)`;
    puts = 0;
    assert.deepEqual(await lib.saveCategory('大库'), { ok: true });
    assert.equal(puts, 1, '★ 改 1 篇 = 恰好 1 次快照上传');

    puts = 0;
    assert.deepEqual(await lib.saveCategory('大库'), { ok: true });
    assert.equal(puts, 0, '★ 无改动的保存不得产生快照上传');

    const n = (await lib.loadCategory('大库')).notes[7];
    assert.equal(n.snaps.length, 1, '改过的那篇应留下一份「上一版」');
    assert.equal(await lib.readSnapshot(n.snaps[0].file), `${body}\n第7篇`, '快照内容 = 改之前那一版');
    // 注:直接塞进 cat.data.notes 的裸对象没经过 normalizeNoteData,snaps 可能不存在
    assert.equal(((await lib.loadCategory('大库')).notes[5].snaps || []).length, 0, '没改过的篇目不留档');
  } finally {
    env.VAULT.put = origPut;
  }
});

test('快照:这一轮上传失败,下一轮必须补档上一版(不能把失败当已归档)', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('快照补档密码abc', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  assert.equal(created.status, 201);
  API.setToken(authKeyHex);
  const lib = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await lib.rescan();
  await lib.createCategory('补档');
  const cat = await lib.loadCategory('补档');
  cat.notes.push({
    id: 'n1', title: '一篇', content: '第一版', order: 1000,
    createdAt: 1, updatedAt: 1, attachments: [],
  });
  assert.deepEqual(await lib.saveCategory('补档'), { ok: true }); // 首存只记基线,不传快照

  const origPut = env.VAULT.put.bind(env.VAULT);
  let failedOnce = false;
  env.VAULT.put = async (key, ...rest) => {
    if (!failedOnce && String(key).startsWith('blobs/')) {
      failedOnce = true;
      throw new Error('模拟快照上传失败');
    }
    return origPut(key, ...rest);
  };
  try {
    cat.notes[0].content = '第二版';
    // 快照失败是「增强项」,不会阻断正文保存;这里要证明的是它没有被记成已归档
    assert.deepEqual(await lib.saveCategory('补档'), { ok: true });
    assert.equal(failedOnce, true, '前提:第一次改版保存确实卡在快照上传');
    assert.equal((cat.notes[0].snaps || []).length, 0,
      '前提:这一轮的上一版快照没有传上去');
  } finally {
    env.VAULT.put = origPut;
  }

  // 不能在这里 force 重拉:那会把「上次保存的正文」基线重置成第二版,
  // 掩盖的正是本用例要验证的补档路径。
  assert.deepEqual(await lib.saveCategory('补档'), { ok: true });
  const loaded = await lib.loadCategory('补档', { force: true });
  assert.equal(loaded.notes[0].content, '第二版');
  assert.equal(loaded.notes[0].snaps.length, 1, '★ 失败的那一轮不能把记忆位推进到第二版');
  assert.equal(await lib.readSnapshot(loaded.notes[0].snaps[0].file), '第一版',
    '★ 上一版必须补档成功,否则用户永远回不到第一次改动前的正文');
});

/* ★ 恢复历史时的故障注入:把「恢复前的正文」存档失败必须**中止恢复**
 * (2026-10-06 审计 P1:此前 anchor 存档失败被 snapshotContent 吞掉,恢复照做 ——
 *  「恢复前的正文」既没进历史也没上传,而 content 已被覆盖,那一版永久丢失,
 *  而 UI 文案承诺的是「随时可反悔」。strict:true 就是这条保证的开关。 */
test('恢复历史:存档失败必须中止恢复(否则恢复前的正文永久丢失)', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('恢复守卫密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);
  const lib = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await lib.rescan();
  await lib.createCategory('秘钥');
  lib.categoryInfo('秘钥').data.notes.push({
    id: 'n1', title: 'T', content: '第一版正文', order: 1000, createdAt: 1, updatedAt: 1, attachments: [],
  });
  await lib.saveCategory('秘钥');
  lib.categoryInfo('秘钥').data.notes[0].content = '第二版正文';
  assert.deepEqual(await lib.saveCategory('秘钥'), { ok: true });
  const note = (await lib.loadCategory('秘钥')).notes[0];
  const v1file = note.snaps[0].file;

  // 故障注入:blob 上传一律失败(模拟断网)
  const origPut = env.VAULT.put.bind(env.VAULT);
  env.VAULT.put = async (key, ...rest) => {
    if (String(key).startsWith('blobs/')) throw new Error('模拟断网');
    return origPut(key, ...rest);
  };
  try {
    const r = await lib.restoreSnapshot('秘钥', 'n1', v1file);
    assert.equal(r.ok, false, '★ 存档失败时必须中止恢复');
    assert.match(r.reason || '', /存档失败|中止/, '必须说明为什么中止');
    assert.equal((await lib.loadCategory('秘钥')).notes[0].content, '第二版正文',
      '★ 正文必须原封不动(否则「恢复前的正文」既没存档又被覆盖 = 永久丢失)');
  } finally {
    env.VAULT.put = origPut;
  }
});
/* ============================================================
 * 孤儿清理的 fail-closed 守卫(两条都是真实数据丢失路径的回归)
 *
 * blobs 是全应用唯一没有备份层的东西:DELETE /api/blob 直接删对象,
 * 不像分类那样先写 backup/ —— 误删一张图就是永久丢失。
 * 因此「清点不全」的每种情况都必须整次中止,而不是照着删。
 * ============================================================ */

test('孤儿清理:分类读不出来时必须整次中止,一张图片都不许删', async () => {
  freshEnv();
  API.clearToken();

  const { json, dek, authKeyHex } = await V.createVault('清理守卫密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);

  /* 设备 A:建分类 + 放一张图 + 保存 */
  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();
  await a.createCategory('攻略');
  const img = new Uint8Array([137, 80, 78, 71, 7, 7, 7]);
  const att = await a.addAttachment(img, '重要截图.png');
  a.categoryInfo('攻略').data.notes.push({
    id: 'n1', title: '攻略', content: '看图', order: 1000,
    createdAt: 1, updatedAt: 1, attachments: [{ file: att.file, name: '重要截图.png' }],
  });
  assert.deepEqual(await a.saveCategory('攻略'), { ok: true });

  /* 设备 B:全新解锁(内存里没有明文),随后该分类密文损坏 */
  const b = await unlockAs('清理守卫密码abc');
  await b.rescan();
  await env.VAULT.put('cats/攻略.enc', new Uint8Array([1, 2, 3])); // 截断

  const readable = await b.loadCategory('攻略').then(() => true, () => false);
  assert.equal(readable, false, '前提:损坏的分类应当读不出来');
  assert.ok(b.categoryInfo('攻略').error, '前提:读取失败必须被记进 error(而不是静默当成空分类)');

  await assert.rejects(() => b.cleanupOrphanBlobs(), /无法清点/, '读不出来就必须中止,不能照删');
  assert.ok(await env.VAULT.head(`blobs/${att.file}`), '图片必须原样留在 R2(blob 没有备份层)');
});

test('孤儿清理:必须先刷新分类清单,否则别的设备新建的图片会被误删', async () => {
  freshEnv();
  API.clearToken();

  const { json, dek, authKeyHex } = await V.createVault('多端清理密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);

  /* 设备 A 解锁并建一个空分类 —— 它的分类清单就停在这一刻 */
  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();
  await a.createCategory('A的分类');

  /* 设备 B 随后新建另一个分类,并放一张图 */
  const b = await unlockAs('多端清理密码abc');
  await b.rescan();
  await b.createCategory('B的分类');
  const img = new Uint8Array([137, 80, 78, 71, 5, 5, 5]);
  const att = await b.addAttachment(img, 'B的图.png');
  b.categoryInfo('B的分类').data.notes.push({
    id: 'n1', title: 'B 的笔记', content: '看图', order: 1000,
    createdAt: 1, updatedAt: 1, attachments: [{ file: att.file, name: 'B的图.png' }],
  });
  assert.deepEqual(await b.saveCategory('B的分类'), { ok: true });

  /* 回到设备 A:A 的清单里根本没有「B的分类」,若不清点就直接删,这张图就没了 */
  const removed = await a.cleanupOrphanBlobs();
  assert.deepEqual(removed, [], '本机清单之外的分类,其图片一张都不该被删');
  assert.ok(await env.VAULT.head(`blobs/${att.file}`), 'B 的图片必须还在');
});

/* ============================================================
 * 「记住本设备」:落盘的会话必须**真的能解开笔记**
 *
 * 这条是「打开即用」的实质判据 —— 光验证「存了几个字节、读得回来」不够,
 * 要证明**不碰主密码**也能读到明文。所以这里刻意不调用 unlockVault。
 * ============================================================ */
test('记住本设备:落盘的会话足以解开笔记,全程不用主密码', async () => {
  freshEnv();
  API.clearToken();

  /* ---- 设备 A:建库、建分类、写一条笔记 ---- */
  const PW = '记住本设备密码abc';
  const { json, dek, authKeyHex } = await V.createVault(PW, ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();
  await a.createCategory('秘钥');
  a.categoryInfo('秘钥').data.notes.push({
    id: 'n1', title: '中转站令牌', content: '**base_url**: https://x',
    order: 1000, createdAt: 1, updatedAt: 1, attachments: [],
  });
  assert.deepEqual(await a.saveCategory('秘钥'), { ok: true });

  /* ---- 勾选「记住本设备」:只落盘 DEK + 令牌 ---- */
  assert.equal(saveSession({ dek, authKeyHex }), true, '应当存得下');

  /* ---- 模拟「下次打开」:清掉内存态,只用落盘的会话 ---- */
  API.clearToken();
  if (a) a.destroy();
  const sess = loadSession();
  assert.ok(sess, '应当读得回本机会话');

  const vaultNow = (await API.fetchVault()).json;
  assert.equal(await V.dekMatchesVault(vaultNow, sess.dek), true, '会话里的 DEK 必须与当前库配对');

  API.setToken(sess.authKeyHex);
  const b = new Library(await V.deriveAllKeys(sess.dek), vaultNow, sess.dek, null);
  await b.rescan();
  const notes = await b.loadCategory('秘钥'); // 这一步会真的解密
  assert.equal(notes.notes[0].title, '中转站令牌', '用落盘的会话必须能读到明文');
  assert.equal(notes.notes[0].content, '**base_url**: https://x');

  /* ---- 主密码仍然有效(会话是「额外的便捷」,不是「替代品」) ---- */
  assert.equal((await V.unlockVault(vaultNow, PW)).ok, true, '主密码不该因为记住会话而失效');
});

/* ============================================================
 * 全库密文备份:导出 → 桶没了 → 恢复 → 数据完好
 *
 * 这是 ③ 的核心判据。它补的是「vault.json 单独一份副本只有钥匙、没有箱子」
 * 那个真空 —— 桶一旦丢失或账号出问题,手上那把钥匙打不开任何东西。
 * ============================================================ */
test('全库备份:导出 → 桶清空 → 恢复,笔记与图片必须完好', async () => {
  freshEnv();
  API.clearToken();

  const PW = '全库备份测试密码';
  const { json, dek, authKeyHex } = await V.createVault(PW, ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);

  /* ---- 造点内容:两个分类、一条笔记、两张图 ---- */
  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();
  await a.createCategory('秘钥');
  await a.createCategory('攻略');
  const img1 = new Uint8Array([137, 80, 78, 71, 1, 1, 1]);
  const img2 = new Uint8Array([137, 80, 78, 71, 2, 2, 2]);
  const att1 = await a.addAttachment(img1, '截图.png');
  const att2 = await a.addAttachment(img2, '另一张.png');
  a.categoryInfo('秘钥').data.notes.push({
    id: 'n1', title: 'CF 中转', content: '**base_url**: https://x',
    order: 1000, createdAt: 1, updatedAt: 1,
    attachments: [{ file: att1.file, name: '截图.png' }],
  });
  assert.deepEqual(await a.saveCategory('秘钥'), { ok: true });

  /* ---- 导出:先给计划(总量),再打包 ---- */
  let plan = null;
  const exported = await a.exportBackup({
    onPlan: (p) => { plan = p; return true; },
  });
  assert.ok(plan, 'exportBackup 必须先报总量');
  assert.equal(plan.cats, 2, '两个分类');
  // 首存不产生快照:快照存的是「上一版」,而这篇笔记自建库起没被改过(2026-10-06 审计重构)
  assert.equal(plan.blobs, 2, '两张图片(没改过的笔记没有「上一版」可存)');
  assert.ok(plan.bytes > 0, '总量应当大于 0');
  assert.ok(exported.bytes.length > 0);
  assert.ok(exported.bytes[0] === 0x50 && exported.bytes[1] === 0x4b, '应当是 zip(PK 开头)');

  /* ---- 灾难:整个桶没了 ---- */
  freshEnv();
  API.setToken(authKeyHex); // 令牌还在内存里,桶本身换成了空的
  assert.equal((await API.fetchVault()).status, 404, '前提:新桶里没有库');

  /* ---- 恢复 ---- */
  const r = await a.importBackup(exported.bytes);
  assert.equal(r.vaultCreated, true, '空桶 → 应当把 vault.json 建出来');
  assert.deepEqual(r.catsAdded.sort(), ['攻略', '秘钥'], '两个分类都该恢复');
  assert.deepEqual(r.catsSkipped, []);
  assert.equal(r.blobsAdded, 2, '两张图片都该恢复');
  assert.deepEqual(r.failed, [], '不该有失败项');

  /* ---- 关键:用**原主密码**解锁恢复出来的库,内容必须一模一样 ---- */
  const vaultAfter = await API.fetchVault();
  assert.equal(vaultAfter.status, 200);
  const unlocked = await V.unlockVault(vaultAfter.json, PW);
  assert.ok(unlocked.ok, '原主密码必须能解锁恢复出来的库');
  assert.deepEqual(unlocked.dek, dek, 'DEK 必须与备份前一致(否则密文全废)');

  API.setToken(unlocked.authKeyHex);
  const b = new Library(await V.deriveAllKeys(unlocked.dek), vaultAfter.json, unlocked.dek, null);
  await b.rescan();
  assert.deepEqual(b.listCategories().sort(), ['攻略', '秘钥']);
  const notes = await b.loadCategory('秘钥');
  assert.equal(notes.notes[0].title, 'CF 中转', '笔记内容必须完好');
  assert.equal(notes.notes[0].attachments[0].file, att1.file);
  assert.deepEqual(await b.readAttachment(att1.file), img1, '附件必须能解密回原始字节');
  assert.deepEqual(await b.readAttachment(att2.file), img2);
  /* ---- 版本历史:改一次正文 → 自动给「上一版」留档(2026-10-06 审计重构后的语义:
   *   快照存的是**改之前**那一版,不是当前版 —— 首存不产生快照,没改过就没有可回退的) ---- */
  const n0 = (await b.loadCategory('秘钥')).notes[0];
  assert.deepEqual(n0.snaps || [], [], '没改过的笔记不该有历史(首存零上传)');
  n0.content = '第二版:换了 base_url';
  assert.deepEqual(await b.saveCategory('秘钥'), { ok: true });
  const n1 = (await b.loadCategory('秘钥')).notes[0];
  assert.equal(n1.snaps.length, 1, '改动保存后必须留下一份「上一版」快照');
  const v1file = n1.snaps[0].file;
  assert.equal(await b.readSnapshot(v1file), '**base_url**: https://x', '快照正文 = 改之前那一版');

  /* 快照也要活过「导出 → 桶清空 → 恢复」:引用在分类密文里、正文在 blob 里,两头都在才行 */
  const exported2 = await b.exportBackup({});
  freshEnv();
  API.setToken(authKeyHex);
  const r2 = await b.importBackup(exported2.bytes);
  assert.equal(r2.vaultCreated, true);
  const b2 = new Library(await V.deriveAllKeys(dek), JSON.parse(JSON.stringify(r2.vaultJson || vaultAfter.json)), dek, null);
  await b2.rescan();
  const n2 = (await b2.loadCategory('秘钥')).notes[0];
  assert.equal(n2.content, '第二版:换了 base_url', '恢复出的正文必须是最新那一版');
  assert.equal(n2.snaps.length, 1, '版本快照引用必须随备份活下来');
  assert.equal(await b2.readSnapshot(n2.snaps[0].file), '**base_url**: https://x', '快照正文必须能解密回原文');

  /* ---- 恢复必须可逆:恢复前的正文永远能取回 ---- */
  const rr = await b2.restoreSnapshot('秘钥', 'n1', n2.snaps[0].file);
  assert.ok(rr.ok, '恢复必须成功');
  assert.equal((await b2.loadCategory('秘钥')).notes[0].content, '**base_url**: https://x',
    '恢复后正文必须回到所选版本');
  /* ★ 恢复的那一刻,恢复前的正文就已经进历史 —— 不必等下一次保存成功:
   *   若这步失败(断网/关页面),没有它的话用户点完恢复就再也回不去了 */
  const afterRestore = (await b2.loadCategory('秘钥')).notes[0];
  assert.equal(await b2.readSnapshot(afterRestore.snaps[0].file), '第二版:换了 base_url',
    '★ 恢复后立刻能取回恢复前的正文(不等下一次保存)');
  await b2.saveCategory('秘钥'); // 恢复后再存一次:不许把「恢复前的正文」挤掉
  const afterTexts = [];
  for (const s of (await b2.loadCategory('秘钥')).notes[0].snaps) {
    afterTexts.push(await b2.readSnapshot(s.file));
  }
  assert.ok(afterTexts.includes('第二版:换了 base_url'), '恢复前的正文必须仍在历史里(恢复可逆)');
});

test('全库备份:目标是另一个库时必须拒绝(否则得到一堆解不开的文件)', async () => {
  freshEnv();
  API.clearToken();

  const A = await V.createVault('备份来源库密码', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(A.json))).status, 201);
  API.setToken(A.authKeyHex);
  const libA = new Library(await V.deriveAllKeys(A.dek), A.json, A.dek, null);
  await libA.rescan();
  await libA.createCategory('甲的机密');
  const zipOfA = (await libA.exportBackup()).bytes;

  // 换一个桶,建一个**不同的库**(另一把 DEK)
  freshEnv();
  const B = await V.createVault('另一个库的密码', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(B.json))).status, 201);
  API.setToken(B.authKeyHex);
  const libB = new Library(await V.deriveAllKeys(B.dek), B.json, B.dek, null);
  await libB.rescan();

  await assert.rejects(
    () => libB.importBackup(zipOfA),
    (e) => e.code === 'foreign-vault',
    '往别的库里导必须被拒 —— 钥匙对不上,导进去只会得到解不开的密文',
  );

  // 拒绝之后,原来的库必须毫发无伤
  await libB.rescan();
  assert.deepEqual(libB.listCategories(), [], '拒绝导入不该在目标库里留下东西');
  assert.equal((await API.fetchVault()).json.wrap.wrappedDek, B.json.wrap.wrappedDek, '目标库的钥匙不该被换掉');
});

test('全库备份:改过主密码(DEK 不变)后仍能导入,不能被误判成异库', async () => {
  freshEnv();
  API.clearToken();

  const PW = '改密前的密码abc';
  const NEW_PW = '改密后的密码abc';
  const A = await V.createVault(PW, ITER);
  const created = await API.createVaultJson(JSON.stringify(A.json));
  assert.equal(created.status, 201);
  API.setToken(A.authKeyHex);
  const libA = new Library(await V.deriveAllKeys(A.dek), A.json, A.dek, created.etag);
  await libA.rescan();
  await libA.createCategory('已有分类');
  const zipOfA = (await libA.exportBackup()).bytes;

  // 改主密码:盐 / wrappedDek / verifier / auth.hash 全变,但 DEK 不变
  const before = await API.fetchVault();
  const rewrapped = await V.rewrapVault(before.json, A.dek, NEW_PW);
  const newEtag = await API.putVaultJson(JSON.stringify(rewrapped.json), before.etag);
  API.setToken(rewrapped.authKeyHex);

  const sameLib = new Library(await V.deriveAllKeys(A.dek), rewrapped.json, A.dek, newEtag);
  await sameLib.rescan();
  const out = await sameLib.importBackup(zipOfA);
  assert.deepEqual(out.catsSkipped, ['已有分类'],
    '同库导入应当只跳过已存在分类;若误判成异库会直接抛 foreign-vault');
  assert.equal(out.failed.length, 0);
});

test('孤儿清理:服务器备份里的历史分类仍引用图片时,不得把图片删掉', async () => {
  freshEnv();
  API.clearToken();

  const { json, dek, authKeyHex } = await V.createVault('备份引用清理密码abc', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  assert.equal(created.status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await a.rescan();
  await a.createCategory('备份保护');

  const img = new Uint8Array([137, 80, 78, 71, 9, 9, 9]);
  const att = await a.addAttachment(img, '旧备份里的图.png');
  const cat = await a.loadCategory('备份保护');
  cat.notes.push({
    id: 'n1', title: '带图旧版', content: '旧内容', order: 1000,
    createdAt: 1, updatedAt: 1, attachments: [{ file: att.file, name: '旧备份里的图.png' }],
  });
  assert.deepEqual(await a.saveCategory('备份保护'), { ok: true });

  // 强制把「带图旧版」写进 backup/,再覆盖成一篇没有图的新版
  cat.notes[0].content = '新内容';
  assert.deepEqual(await a.saveCategory('备份保护', { backupRequired: true }), { ok: true });
  cat.notes = [];
  assert.deepEqual(await a.saveCategory('备份保护'), { ok: true });

  const backups = await API.listBackups('备份保护');
  assert.ok(backups.length > 0, '前提:必须真的存在历史备份');

  const removed = await a.cleanupOrphanBlobs();
  assert.ok(!removed.includes(att.file),
    '★ 旧备份恢复回来还要用这张图;只看当前分类会把它当孤儿删掉(blob 无备份层)');
  assert.ok(await env.VAULT.head(`blobs/${att.file}`), '图片必须原样留在 R2');
  assert.deepEqual(await a.readAttachment(att.file), img, '图片必须仍可读回原始字节');
});

test('全库备份:恢复时已存在的分类一律跳过,绝不覆盖', async () => {
  freshEnv();
  API.clearToken();

  const PW = '不覆盖测试密码ab';
  const { json, dek, authKeyHex } = await V.createVault(PW, ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();
  await a.createCategory('秘钥');
  const zipBytes = (await a.exportBackup()).bytes;

  // 服务器上的这个分类随后被改成了「新版本」
  a.categoryInfo('秘钥').data.notes.push({
    id: 'n9', title: '服务器上的新版本', content: '新', order: 1,
    createdAt: 9, updatedAt: 9, attachments: [],
  });
  assert.deepEqual(await a.saveCategory('秘钥'), { ok: true });

  // 恢复旧备份 → 该分类必须被跳过,不能把新版本盖回旧的
  const r = await a.importBackup(zipBytes);
  assert.equal(r.catsAdded.length, 0);
  assert.deepEqual(r.catsSkipped, ['秘钥']);

  const still = await a.loadCategory('秘钥');
  assert.equal(still.notes[0].title, '服务器上的新版本', '服务器上的较新版本绝不能被旧备份覆盖');
});

/* ---------- 本轮审计修复的回归:条件删除 ---------- */

test('条件删除:A 打开后 B 保存,A 再删 → 必须 412,不能静默删掉 B 的新版', async () => {
  freshEnv();
  API.clearToken();
  const PW = '条件删除测试密码a';
  const { json, dek, authKeyHex } = await V.createVault(PW, ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();
  await a.createCategory('秘钥');
  await a.loadCategory('秘钥'); // 拿到 etag

  const b = await unlockAs(PW);
  await b.rescan();
  const bCat = await b.loadCategory('秘钥');
  bCat.notes.push({
    id: 'nB', title: 'B 的新笔记', content: 'b',
    order: 2000, createdAt: 2, updatedAt: 2, attachments: [],
  });
  assert.deepEqual(await b.saveCategory('秘钥'), { ok: true });

  await assert.rejects(
    () => a.deleteCategory('秘钥'),
    (e) => e.status === 412,
    'A 手里是旧 etag,删除必须被拒 —— 以前无条件删,会把 B 刚存的新版一并删掉',
  );

  // B 的版本必须毫发无伤
  const after = await unlockAs(PW);
  await after.rescan();
  const notes = await after.loadCategory('秘钥');
  assert.ok(notes.notes.some((n) => n.id === 'nB'), 'B 刚保存的新笔记必须还在');
});

test('分类置顶:元信息存 vault.json 跨设备可见;vault 被他人改过时 CAS 冲突自动重放', async () => {
  freshEnv();
  API.clearToken();

  const { json, dek, authKeyHex } = await V.createVault('pw123456', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  assert.equal(created.status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await a.rescan();
  await a.createCategory('工作');
  await a.createCategory('生活');

  assert.equal(a.catPin('工作'), false, '未置顶过 → false');
  await a.setCatPin('工作', true);
  assert.equal(a.catPin('工作'), true);

  /* 另一台设备解锁:置顶跨设备可见 */
  const b = await unlockAs('pw123456');
  await b.rescan();
  assert.equal(b.catPin('工作'), true, '置顶对其他设备可见');
  assert.equal(b.catPin('生活'), false);

  /* 取消置顶后 catMeta 整体摘掉,vault.json 不留空壳 */
  await a.setCatPin('工作', false);
  assert.equal((await API.fetchVault()).json.catMeta, undefined);

  /* 冲突重放:B 在 A 之后动过 vault.json(A 手里的 etag 已过期)…… */
  await b.setCatPin('生活', true);
  /* ……A 再置顶 → 412 → 重拉最新 vault 并按名字重放,两次置顶都不丢 */
  await a.setCatPin('工作', true);
  const final = (await API.fetchVault()).json;
  assert.equal(final.catMeta['工作']?.pin, true, 'A 的置顶在重放后生效');
  assert.equal(final.catMeta['生活']?.pin, true, 'B 先前的置顶不被覆盖');

  /* 改主密码(spread 重建 json)后 catMeta 必须保留 */
  await a.changeMasterPassword('pw654321');
  assert.equal((await API.fetchVault()).json.catMeta['工作']?.pin, true, '改密码不丢置顶元信息');
});

test('分类篇数:存 catMeta.count 跨设备可见;没变化时不写云端;删分类不留残影', async () => {
  freshEnv();
  API.clearToken();

  const { json, dek, authKeyHex } = await V.createVault('pw123456', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  assert.equal(created.status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await a.rescan();
  await a.createCategory('工作');

  /* 冷启动不知道篇数 → null(UI 据此决定「不显示」而不是画个 0) */
  assert.equal(a.catCount('工作'), null, '未知时返回 null 而非 0');
  assert.deepEqual(a.catMetaOf('工作'), {}, '不存在的元信息给空对象');

  /* 写入真实篇数 */
  assert.equal(await a.setCatCount('工作', 3), true, '首次写入应真的写云端');
  assert.equal(a.catCount('工作'), 3);

  /* 篇数没变 → 不写云端(否则每次渲染都发一次 CAS,浪费往返) */
  const etagBefore = a.vaultEtag;
  assert.equal(await a.setCatCount('工作', 3), false, '篇数未变不应写');
  assert.equal(a.vaultEtag, etagBefore, '未变时不产生新的 etag');

  /* 篇数变了 → 写,且与置顶共存于同一条 catMeta */
  await a.setCatPin('工作', true);
  assert.equal(await a.setCatCount('工作', 5), true);
  const meta = (await API.fetchVault()).json.catMeta['工作'];
  assert.equal(meta.count, 5, '篇数落盘');
  assert.equal(meta.pin, true, '置顶与篇数共存,互不覆盖');

  /* 跨设备可见 */
  const b = await unlockAs('pw123456');
  await b.rescan();
  assert.equal(b.catCount('工作'), 5, '篇数对其他设备可见');

  /* 只清 count 不影响 pin */
  await a.setCatCount('工作', null);
  assert.equal(a.catCount('工作'), null, 'count 已清');
  assert.equal(a.catPin('工作'), true, 'pin 不受影响');

  /* 删分类:整条 catMeta 清掉,别留残影让同名分类「复活」旧篇数 */
  await a.deleteCategory('工作');
  assert.equal((await API.fetchVault()).json.catMeta, undefined, '删分类后 catMeta 不留空壳');

  await a.createCategory('工作');
  assert.equal(a.catCount('工作'), null, '同名新分类不应继承旧篇数');
});

test('vault CAS 对弱验证器形态的 etag 免疫(CF 边缘把压缩 JSON 的 etag 改写成 W/"...")', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('pw123456', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  assert.equal(created.status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await a.rescan();

  /* 模拟边缘改写后客户端可能持有的形态:W/"hex" —— 修复前恒 412,修复后应成功 */
  const weak = `W/"${created.etag}"`;
  const mutated = JSON.parse(JSON.stringify(json));
  mutated.catMeta = { '测试': { pin: true } };
  const etag = await API.putVaultJson(JSON.stringify(mutated), weak);
  assert.ok(etag, '弱形态 etag 也应写入成功');

  /* 写入成功后内容与 etag 链一致 */
  const fresh = await API.fetchVault();
  assert.equal(fresh.json.catMeta['测试']?.pin, true);
  /* 新 etag 再走一次 CAS 也应成功(链路持续可用) */
  const again = JSON.parse(JSON.stringify(fresh.json));
  again.catMeta['测试二'] = { pin: true };
  await API.putVaultJson(JSON.stringify(again), fresh.etag);
  const final = await API.fetchVault();
  assert.equal(final.json.catMeta['测试二']?.pin, true);
});

/* ★ 2026-10-12 全站审计 P1:上面那条只覆盖了 vault —— **分类**那条读的是二进制
 * 响应,同样会被 CF 边缘改写成弱验证器 W/"…",而它当时只剥了引号、没剥 `W/`。
 * 后果一模一样:裸值里多一个 `W/`,拼进 If-Match 服务端归一对不上 →
 * 该分类「恒 412」,用户看到的是「保存按钮点了没反应」,重新打开、重新解锁都不管用。
 * (此前这条知识只写在 fetchVault 那一处注释里、也只有那一处剥过。) */
test('P1:分类读取也必须剥掉弱验证器前缀(W/),否则该分类的条件保存恒 412', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('弱etag分类密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, null);
  await a.rescan();
  await a.createCategory('资料');

  /* 复刻 CF 边缘:把分类响应的 etag 改写成弱验证器 W/"…" */
  const realFetch = globalThis.fetch;
  const weaken = (res) => {
    const raw = res.headers.get('etag');
    return {
      ok: res.ok,
      status: res.status,
      headers: { get: (k) => (String(k).toLowerCase() === 'etag' ? (raw ? `W/${raw}` : null) : res.headers.get(k)) },
      arrayBuffer: () => res.arrayBuffer(),
      json: () => res.json(),
    };
  };
  globalThis.fetch = async (input, init) => {
    const res = await realFetch(input, init);
    const u = String(typeof input === 'string' ? input : input.url);
    return u.includes('/api/cat?key=') ? weaken(res) : res;
  };
  try {
    await a.loadCategory('资料', { force: true });
  } finally {
    globalThis.fetch = realFetch;
  }

  const cat = a.categoryInfo('资料');
  assert.ok(cat.lastSeenEtag, '前提:加载时记下了云端 etag');
  assert.doesNotMatch(cat.lastSeenEtag, /^W\//, 'W/ 前缀必须剥掉 —— 带着它做 If-Match 会恒 412');
  assert.doesNotMatch(cat.lastSeenEtag, /"/, '引号必须剥掉(条件写只认裸 etag)');

  /* 用这份 etag 走一次真实的分类条件保存:必须成功,不能 412 */
  const data = await a.loadCategory('资料');
  data.notes.push({ id: 'n1', title: 'A', content: 'x', order: 1000, createdAt: 1, updatedAt: 1, attachments: [] });
  assert.deepEqual(await a.saveCategory('资料'), { ok: true },
    '用剥净的 etag 做条件写必须成功 —— 返回 conflict 说明 etag 里还残留 W/');
});

/* ============================================================
 * 2026-09-28 审计修复的三条数据层回归(分类调序那一批)
 * ============================================================ */

test('★ 分类调序冲突:412 时不得重放相对位移(否则一次点击变成移两格)', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('调序冲突密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, (await API.fetchVault()).etag);
  await a.rescan();
  for (const n of ['a', 'b', 'c', 'd']) await a.createCategory(n);
  await a.rescan();
  // 同一时刻的另一台设备(B 与 A 持有同一个 vault 版本)
  const b = await unlockAs('调序冲突密码abc');
  await b.rescan();

  assert.equal(await b.moveCat('c', -1), true, 'B 先移动成功');
  // A 手里的 etag 已旧 → 412。旧实现会「在新基线上再移一格」,本用例必须翻红。
  assert.equal(await a.moveCat('c', -1), false, '★ 冲突时必须如实返回 false,不得重放');
  const fresh = await API.fetchVault();
  const order = F.sortCats([...a.categories.keys()], (n) => (fresh.json.catMeta || {})[n] || {}).join(',');
  assert.equal(order, 'a,c,b,d', '★ 服务端只能「移了一格」(旧实现会得到 c,a,b,d)');
  assert.equal(a.catMetaOf('c').order, fresh.json.catMeta.c.order, 'A 的本地视图已刷新成最新');
});

test('★ 删分类必须连 order 一起清(否则同名重建会继承旧位置)', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('删分类密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, (await API.fetchVault()).etag);
  await a.rescan();
  for (const n of ['a', 'b', 'c']) await a.createCategory(n);
  await a.rescan();
  await a.moveCat('b', -1);   // 顺序一旦动过,所有分类都会被写进 catMeta.order
  await a.deleteCategory('b');
  assert.equal(a.catMetaOf('b').order, undefined, '★ 本地 catMeta 不得留 order 残渣');
  const fresh = await API.fetchVault();
  assert.equal(fresh.json.catMeta?.['b'], undefined, '★ 服务端也不得留');
  await a.createCategory('b');
  await a.rescan();
  const order = F.sortCats([...a.categories.keys()], (n) => a.catMetaOf(n)).join(',');
  assert.equal(order, 'a,c,b', '★ 同名重建按名称兜底落末尾(旧实现会继承旧 order 插回原位)');
});

test('★ refreshVaultMeta:跨标签页必须看到别处的置顶与顺序', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('跨标签页密码abc', ITER);
  assert.equal((await API.createVaultJson(JSON.stringify(json))).status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, (await API.fetchVault()).etag);
  await a.rescan();
  for (const n of ['a', 'b', 'c']) await a.createCategory(n);
  await a.rescan();
  const b = await unlockAs('跨标签页密码abc');
  await b.rescan();

  await a.setCatPin('c', true);
  assert.equal(b.catPin('c'), false, '刷新前必然陈旧(证明这条断言有判别力)');
  assert.equal(await b.refreshVaultMeta(), true, 'refreshVaultMeta 成功');
  assert.equal(b.catPin('c'), true, '★ 刷新后必须看到 A 的置顶');
  assert.equal(b.sortedCategories()[0], 'c', '★ 视觉顺序也跟着变(置顶优先)');
});
/* ---------- 2026-09-29 审计 P2-7:错误要分「瞬时」与「永久」 ----------
 * 旧实现把网络错误也写进 cat.error,而 loadAllCategories 只在 !cat.error 时重试 ⇒
 * 一次网络抖动就把分类**永久**标成「无法解密」,网络恢复后永不重试,
 * 孤儿图片清理也被长期锁死(那是全应用唯一不可恢复的删除,锁死 = 永远清不了)。
 * 用「另一台设备上从未解密过的分类」制造 data=null 的冷启动态(第一版探针用本机
 * 已解密的分类,loadCategory 命中缓存压根不发请求 → 假红)。 */
test('P2-7:一次网络抖动不得把分类永久标成「无法解密」,恢复后必须能重试', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('测试密码abc', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  assert.equal(created.status, 201);
  API.setToken(authKeyHex);
  const a = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await a.rescan();
  await a.createCategory('甲');

  // 设备 B:清单里有「甲」但从未解密过(data=null)—— 冷启动看到的样子
  const b = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await b.rescan();
  assert.equal(b.categoryInfo('甲').data, null, '前置:B 手上没有明文');

  // ---- 断网:只让读分类的请求炸,其余照旧 ----
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = String(typeof input === 'string' ? input : input.url);
    if (u.includes('/api/cat?')) throw new TypeError('Failed to fetch');
    return realFetch(input, init);
  };
  await assert.rejects(() => b.loadCategory('甲'), '断网时必须如实抛错,不能假装成功');
  let info = b.categoryInfo('甲');
  assert.equal(info.data, null);
  assert.equal(info.error, null, '瞬时网络错误绝不能写成永久的「无法解密」(旧实现会,并因此永不重试)');
  assert.ok(info.transient, '瞬时错误要记在 transient 上,供 UI 提示「上次读取失败」');

  // ---- 网络恢复:loadAllCategories 必须真的重试 ----
  globalThis.fetch = realFetch;
  await b.loadAllCategories();
  info = b.categoryInfo('甲');
  assert.ok(info.data, '网络恢复后必须重新拉到数据(旧实现被 cat.error 永久挡住)');
  assert.equal(info.transient, null, '成功后 transient 必须清掉');

  // ---- 反面:真损坏(解不开)仍必须标永久错误 ----
  // 否则「一律不写 error」也能让上面每条通过 —— 那是把功能整个关掉。
  await env.VAULT.put('cats/坏.enc', new Uint8Array([1, 2, 3, 4, 5]));
  await b.rescan();
  await assert.rejects(() => b.loadCategory('坏'));
  assert.ok(b.categoryInfo('坏').error, '密文损坏必须仍是永久错误 —— 侧栏要显示「无法解密」');
  assert.equal(b.categoryInfo('坏').transient ?? null, null, '永久错误不该同时记 transient');
});

/* ---------- 2026-09-29 审计 P3:401 必须带上服务端给的可读消息 ----------
 * 旧实现在 req() 里读了一次响应体来判 access-key,却不抛错 —— 调用方随后走
 * errFrom(res) 再读一次,Response 只能读一次 ⇒ 抛「Body is unusable」被吞掉,
 * 用户只看到千篇一律的「服务器错误(401)」。 */
test('P3:401 必须带上服务端消息与 bad-token 码(响应体只读一次)', async () => {
  freshEnv();
  API.clearToken();
  const { json } = await V.createVault('测试密码abc', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  assert.equal(created.status, 201);
  API.setToken('0'.repeat(64));   // 结构合法但不匹配的令牌
  let err = null;
  try { await API.listCats(); } catch (e) { err = e; }
  assert.ok(err, '错误令牌必须抛错');
  assert.equal(err.status, 401);
  assert.equal(err.code, 'bad-token', '码必须保留(调用方靠 status=401 判「令牌失效 → 回锁屏」)');
  // ★ 必须校验服务端**原文**里的特征片段,不能只 match /鉴权失败/ ——
  //   api.js 的兜底文案恰好也是「鉴权失败(…)」,于是把服务端消息整段丢掉也照样绿
  //   (2026-09-29 反向探针实测:变异成 throw new ApiError('鉴权失败', …) 时该断言不红)。
  assert.match(err.message, /鉴权失败/, '消息要可读');
  assert.match(err.message, /令牌缺失或不正确/,
    '必须原样带出服务端的可读消息:旧实现二次读体会让它退化成通用文案(「服务器错误(401)」)');
});

/* ============================================================
 * 跨分类移动(2026-09-29 新增)
 * ------------------------------------------------------------
 * 这是全应用唯一会**同时写两个分类文件**的操作,而两次写之间没有事务:
 * 顺序反了(先删源、再写目标)遇上中断就是**笔记丢失**。所以钉三件事:
 *   ① 正常路径 —— 目标多一篇、源少一篇,而且**另一台设备读到的也一致**;
 *   ② 目标写失败(412 冲突)—— 源一动不动,目标的内存也要回滚(不留半成品);
 *   ③ 两处篇数用**一次** vault 条件写 —— 请求数是免费版 Workers 的硬预算。
 * ============================================================ */
test('★ 跨分类移动:目标先写、源后删;目标冲突时源一动不动且内存回滚', async () => {
  freshEnv();
  API.clearToken();
  const PW = '移动测试密码abc';
  const { json, dek, authKeyHex } = await V.createVault(PW, ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  API.setToken(authKeyHex);
  const lib = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await lib.rescan();
  await lib.createCategory('甲');
  await lib.createCategory('乙');

  /* 甲放两篇;乙要先真正落盘,后面才拿得到「已被别端改过」的 etag 基线 */
  const jia = lib.categoryInfo('甲');
  jia.data.notes.push(
    { id: 'k1', title: '留下的', content: 'A', order: 1000, createdAt: 1, updatedAt: 1, attachments: [] },
    { id: 'k2', title: '要搬走的', content: 'B', order: 2000, createdAt: 1, updatedAt: 1, attachments: [] },
  );
  assert.deepEqual(await lib.saveCategory('甲'), { ok: true });
  const yi = lib.categoryInfo('乙');
  yi.data.notes.push({ id: 'y1', title: '乙原有', content: 'C', order: 1000, createdAt: 1, updatedAt: 1, attachments: [] });
  assert.deepEqual(await lib.saveCategory('乙'), { ok: true });
  await lib.loadCategory('乙');   // 建立 lastSeenEtag —— 冲突路径要靠它

  const moved = JSON.parse(JSON.stringify(jia.data.notes.find((n) => n.id === 'k2')));

  /* ---- ① 目标先写 ---- */
  await assert.rejects(() => lib.appendNoteToCategory('不存在的分类', moved), /分类不存在/);
  moved.order = F.orderBetween(1000, null);          // 排到目标分类末尾
  assert.deepEqual(await lib.appendNoteToCategory('乙', moved), { ok: true });
  assert.equal(yi.data.notes.length, 2, '目标分类多了一篇');
  assert.equal(jia.data.notes.length, 2, '★ append 只碰目标,绝不动源 —— 这正是「源不会先丢」的前提');
  await assert.rejects(() => lib.appendNoteToCategory('乙', moved), /同一篇/);   // 同 id 去重

  /* ---- 源后删 ---- */
  jia.data.notes.splice(jia.data.notes.findIndex((n) => n.id === 'k2'), 1);
  assert.deepEqual(await lib.saveCategory('甲'), { ok: true });

  /* ---- ③ 两处篇数合并成一次条件写 ---- */
  assert.equal(await lib.setCatCounts({ 甲: 1, 乙: 2 }), true, '两处篇数应当一次写完');
  assert.equal(await lib.setCatCounts({ 甲: 1, 乙: 2 }), false,
    '两处篇数没变化就不该再发一次云端条件写(免费版请求数预算,由内容比对把关)');
  assert.equal((await API.fetchVault()).json.catMeta['乙'].count, 2, '篇数要真的落到 vault.json');

  /* ---- 另一台设备读到的结果一致(证明两边云端都变了) ---- */
  const b = await unlockAs(PW);
  await b.rescan();
  await b.loadCategory('甲');
  await b.loadCategory('乙');
  assert.deepEqual(b.categoryInfo('甲').data.notes.map((n) => n.id), ['k1'], '源分类里已无那篇');
  assert.deepEqual(b.categoryInfo('乙').data.notes.map((n) => n.id).sort(), ['k2', 'y1'], '目标分类里有它');

  /* ---- ② 目标被别的设备改过:必须报冲突,且两边内存都不留半成品 ---- */
  b.categoryInfo('乙').data.notes.push(
    { id: 'y2', title: '别端加的', content: 'D', order: 3000, createdAt: 1, updatedAt: 1, attachments: [] },
  );
  assert.deepEqual(await b.saveCategory('乙'), { ok: true });

  const beforeYi = yi.data.notes.length;
  const beforeJia = jia.data.notes.length;
  const stale = { id: 'k1', title: '搬这篇', content: '', order: 5000, createdAt: 1, updatedAt: 1, attachments: [] };
  assert.deepEqual(await lib.appendNoteToCategory('乙', stale), { conflict: true },
    '★ 目标版本已变 → 必须如实报冲突,绝不静默覆盖');
  assert.equal(yi.data.notes.length, beforeYi,
    '★ 冲突后目标分类的内存必须回滚 —— 否则界面会多出一篇云端并不存在的笔记');
  assert.equal(jia.data.notes.length, beforeJia,
    '★ 冲突时源分类一动不动:笔记一篇都不能少(这是「先写目标」换来的安全性)');
});

/* ---------- 2026-10-18 批量导入 .md ----------
 * 从 Obsidian / Notion / Typora 迁入是「导入」最自然的用法,而此前只支持 .zip 备份包。
 * 钉四件事:一次条件写落盘、标题口径、重复 id 跳过、冲突回滚。 */
test('★ 批量导入 .md:一次条件写追加多篇;重复 id 跳过;冲突时内存回滚', async () => {
  freshEnv();
  API.clearToken();
  const PW = '批量导入密码abc';
  const { json, dek, authKeyHex } = await V.createVault(PW, ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  API.setToken(authKeyHex);
  const lib = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await lib.rescan();
  await lib.createCategory('导入箱');
  const cat = lib.categoryInfo('导入箱');
  cat.data.notes.push({ id: 'old', title: '原有', content: 'x', order: 1000, createdAt: 1, updatedAt: 1, attachments: [] });
  assert.deepEqual(await lib.saveCategory('导入箱'), { ok: true });
  await lib.loadCategory('导入箱');   // 建立 lastSeenEtag(冲突路径要靠它)

  /* 三份「文件」→ 三篇笔记(与 UI 侧 importMdFiles 同一套路:先建对象,再按目标
   * 分类自己的号段把 order 依次排到末尾) */
  const files = [
    ['a.md', '# 服务器 A\n\n地址:https://a.example\n密码: p1'],
    ['b.md', '没有标题行,标题应该取自文件名'],
    ['c.md', '# 重复'],
  ];
  const notes = files.map(([name, text], i) => ({
    ...F.mdFileToNote(text, name),
    id: `imp${i}`, order: 0, createdAt: 1, updatedAt: 1, attachments: [],
  }));
  let last = 1000;
  for (const n of notes) { last = F.orderBetween(last, null); n.order = last; }

  const r = await lib.appendNotesToCategory('导入箱', notes);
  assert.equal(r.ok, true, '批量导入必须一次落盘(不是每篇一次网络往返)');
  assert.equal(r.added, 3);
  assert.equal(cat.data.notes.length, 4, '原有一篇 + 新三篇');
  /* ★ 按 id 取,不按数组下标:loadCategory/normalizeNoteData 会按 order 重排,
   *   写下标等于把「排序规则」偷偷纳入断言(2026-10-18 实测踩到)。 */
  const byId = (id) => cat.data.notes.find((n) => n.id === id);
  assert.equal(byId('imp0').title, '服务器 A', '标题取首行 #');
  assert.equal(byId('imp0').content, '地址:https://a.example\n密码: p1', '正文去掉标题行与空行');
  assert.equal(byId('imp1').title, 'b', '没有 # 标题时取文件名去扩展名');
  assert.equal(byId('imp1').content, '没有标题行,标题应该取自文件名');
  assert.ok(byId('imp2').order > byId('imp1').order, 'order 依次递增,不撞号');

  // 重复 id:静默跳过并按 dup 报数 —— 批量场景要能部分成功,不该抛错
  const r2 = await lib.appendNotesToCategory('导入箱', [notes[0]]);
  assert.equal(r2.added, 0);
  assert.equal(r2.dup, 1);
  assert.equal(cat.data.notes.length, 4, '重复 id 不能多出一篇');

  // 另一台设备读到的结果一致(证明真的落了盘,而不是只改了内存)
  const b = await unlockAs(PW);
  await b.rescan();
  await b.loadCategory('导入箱');
  assert.deepEqual(b.categoryInfo('导入箱').data.notes.map((n) => n.title),
    ['原有', '服务器 A', 'b', '重复']);

  // 目标被别端改过 → 报冲突且内存回滚(不留「界面多一篇、云端没有」的假象)
  b.categoryInfo('导入箱').data.notes.push(
    { id: 'other', title: '别端加的', content: 'D', order: 9000, createdAt: 1, updatedAt: 1, attachments: [] },
  );
  assert.deepEqual(await b.saveCategory('导入箱'), { ok: true });
  const before = cat.data.notes.length;
  const r3 = await lib.appendNotesToCategory('导入箱',
    [{ id: 'impX', title: '迟到的', content: '', order: 0, createdAt: 1, updatedAt: 1, attachments: [] }]);
  assert.equal(r3.conflict, true, '★ 目标版本已变必须如实报冲突,绝不静默覆盖');
  assert.equal(cat.data.notes.length, before, '★ 冲突后内存必须回滚');
});

test('★ __proto__ 作分类名:置顶/篇数/顺序/改名都不丢(P2-6 全链路)', async () => {
  /* 分类本体在 Map 里,正文读写完全正常 —— 丢的只有 vault.json 的 catMeta。
   * 最隐蔽的是「首次写入」:对象上还没有自有 __proto__ 键,meta[name] = entry
   * 走原型 setter,连 updateVaultMeta 的「内容没变」短路都当成没改动(返回 false)。 */
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('proto密码abc', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  assert.equal(created.status, 201);
  API.setToken(authKeyHex);
  const lib = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await lib.rescan();
  await lib.createCategory('__proto__');
  await lib.createCategory('普通');

  const readVault = () => JSON.parse(new TextDecoder().decode(env.VAULT.map.get('vault.json').bytes));

  // ① 首次置顶
  assert.equal(await lib.setCatMeta('__proto__', { pin: true }), true,
    '★ 首次置顶必须真的写进 vault.json(旧写法静默返回 false)');
  assert.equal(lib.catPin('__proto__'), true);
  assert.ok(Object.prototype.hasOwnProperty.call(readVault().catMeta, '__proto__'),
    '落盘后必须是自有键,JSON.stringify 才不会丢');

  // ② 篇数:先清掉元信息,制造「setCatCounts 首次写入 __proto__」的场景
  //    (若 catMeta 里已有该键,旧写法会命中自有属性而不丢 —— 那样这条就测不到东西)
  await lib.setCatMeta('__proto__', { pin: null });
  assert.equal(lib.catPin('__proto__'), false);
  assert.equal(await lib.setCatCounts(Object.fromEntries([['__proto__', 7]])), true);
  assert.equal(lib.catCount('__proto__'), 7);
  assert.equal(readVault().catMeta['__proto__'].count, 7, '篇数必须真的落盘');

  // ③ 排序:只给「普通」铺 order;__proto__ 没有 order → catMovePatch 走「全量铺开」,
  //    于是这一步是 moveCat 首次写 __proto__ 的元信息
  await lib.setCatMeta('__proto__', { pin: null, count: null, order: null });
  await lib.setCatMeta('普通', { order: 1000 });
  assert.ok(!Object.prototype.hasOwnProperty.call(readVault().catMeta, '__proto__'),
    '前置:catMeta 里此刻不应有 __proto__ 键');
  assert.equal(await lib.moveCat('__proto__', -1), true);
  assert.equal(lib.catMetaOf('__proto__').order, 1000, '交换后的 order 必须落到 __proto__ 上');
  assert.equal(lib.catMetaOf('普通').order, 2000);
  assert.equal(readVault().catMeta['__proto__'].order, 1000, 'order 必须真的落盘');

  // ④ 改名到 __proto__(元信息必须跟着搬家)
  await lib.deleteCategory('__proto__');
  await lib.setCatMeta('普通', { pin: true });
  assert.equal(await lib.renameCategory('普通', '__proto__'), '__proto__');
  /* ★ 必须查**落盘的自有键**:原型被污染时 catPin('__proto__') 会从 [[Prototype]]
   *   读到 pin=true,看着像成功,换一台设备重新加载就没了。 */
  const after = readVault();
  assert.ok(Object.prototype.hasOwnProperty.call(after.catMeta, '__proto__'),
    '改名后的元信息必须落成自有键(原型污染在读取时看起来有值,换设备就丢)');
  assert.equal(after.catMeta['__proto__'].pin, true);
});

/* ---------- 2026-12-05 审计 P0-2 / P1-1:备份恢复 + v2 压缩 ---------- */

test('★ 服务器备份恢复:能拿回旧版;恢复前会把当前版本再备份;etag 同步', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('备份密码abc', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  API.setToken(authKeyHex);
  const lib = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await lib.rescan();
  await lib.createCategory('可恢复');
  const cat = lib.categoryInfo('可恢复');
  cat.data.notes.push({
    id: 'n1', title: '第一版', content: 'v1', order: 1000, createdAt: 1, updatedAt: 1, attachments: [],
  });
  assert.equal((await lib.saveCategory('可恢复')).ok, true);

  cat.data.notes[0].content = 'v2';
  cat.data.notes[0].title = '第二版';
  assert.equal((await lib.saveCategory('可恢复', { backupRequired: true })).ok, true);

  const backups = await lib.listBackups('可恢复');
  assert.ok(backups.length >= 1, '连续两次覆盖应至少留下第一版的备份');
  // 找到内容为 v1 的那份(服务端只回密文,客户端逐份解密)
  let target = null;
  for (const b of backups) {
    const bytes = await API.getBackup('可恢复', b.file);
    const data = await V.decryptCategory(lib.keys.contentKey, bytes);
    if (data.notes[0]?.content === 'v1') { target = b; break; }
  }
  assert.ok(target, '必须能在服务器备份里找到 v1');

  const r = await lib.restoreBackup('可恢复', target.file);
  assert.equal(r.ok, true);
  assert.equal(lib.categoryInfo('可恢复').data.notes[0].content, 'v1', '内存里必须已是旧版');
  const reread = await lib.loadCategory('可恢复', { force: true });
  assert.equal(reread.notes[0].content, 'v1', '云端必须真的写成旧版');
  assert.equal(reread.notes[0].title, '第一版');

  // 恢复本身也是覆盖:当前版本(v2)应被再备份一份
  const after = await lib.listBackups('可恢复');
  assert.ok(after.length > backups.length, '恢复前的当前版本也必须进备份');
  const contents = [];
  for (const b of after) {
    const data = await V.decryptCategory(lib.keys.contentKey, await API.getBackup('可恢复', b.file));
    contents.push(data.notes[0]?.content);
  }
  assert.ok(contents.includes('v2'), '恢复前的 v2 必须能从备份里找回');
});

test('★ v2 压缩落盘:大分类字节以版本 2 写入,读回一致', async () => {
  freshEnv();
  API.clearToken();
  const { json, dek, authKeyHex } = await V.createVault('压缩密码abc', ITER);
  const created = await API.createVaultJson(JSON.stringify(json));
  API.setToken(authKeyHex);
  const lib = new Library(await V.deriveAllKeys(dek), json, dek, created.etag);
  await lib.rescan();
  await lib.createCategory('大文本');
  const cat = lib.categoryInfo('大文本');
  const body = '这是一段会被重复很多次的正文。'.repeat(2000);
  cat.data.notes.push({
    id: 'n1', title: '长文', content: body, order: 1000, createdAt: 1, updatedAt: 1, attachments: [],
  });
  assert.equal((await lib.saveCategory('大文本')).ok, true);

  const enc = env.VAULT.map.get('cats/大文本.enc').bytes;
  assert.equal(enc[4], 2, '有压缩收益时必须写 v2(文件头版本=2)');
  assert.ok(enc.length < new TextEncoder().encode(body).length / 3, '高重复正文应显著压缩');

  const other = await unlockAs('压缩密码abc');
  await other.rescan();
  const got = await other.loadCategory('大文本');
  assert.equal(got.notes[0].content, body, 'v2 必须能被正常读回');
});

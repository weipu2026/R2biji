/* ============================================================
 * recover.html 交叉验证 —— 应急解密页必须能打开自家导出的备份包
 *
 * 为什么单独测:recover.html 是**单文件**(内联脚本,双击即用,不允许拆模块),
 * 它的解密逻辑与 public/js/crypto.js / vaultlib.js 是两份实现。
 * 两份实现各自演进而不对账,哪天格式变了、解密页悄悄废了,等 CF 出事那天
 * 用户才发现打不开 —— 这是绝对不能发生的静默失效。
 *
 * 做法:从 recover.html 抠出内联脚本(纯逻辑段,不碰 DOM),以 data: 模块
 * 在 Node 里加载;fixture 用**项目自身的** crypto/vaultlib/zip 真实生成,
 * 两边互为对照。任何一边改了格式而另一边没跟上,这里立刻翻红。
 * ============================================================ */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { createVault, deriveAllKeys, encryptCategory, encryptBlob, blobFileNameFor } from '../public/js/vaultlib.js';
import { zipStore, readZipStore } from '../public/js/zip.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PUBLIC = join(ROOT, 'public');

/* ---------- 从 recover.html 抠出内联脚本并加载为模块 ---------- */

/* ★ 先替换 globalThis.Response,再加载内联脚本(与 e2e.test.mjs 伪造 Response 同款纪律):
 * recover.html 的 inflateRaw 用浏览器惯用的 `new Response(stream).arrayBuffer()` 消费流,
 * 在浏览器里这是兼容性最广的正确写法,**不改**;但在受限环境(沙箱 RLIMIT_AS / 小内存 CI)
 * 的 Node 里,构造 undici 的 Response 会懒加载 llhttp WASM,必然
 * `WebAssembly.instantiate(): Out of memory` —— 且以 unhandledRejection 逃出 try/catch
 * 直接打死进程。下面的替身用 Web 流异步迭代逐块收集,忠实等价,让本套件在任何环境确定性地绿。
 * (recover.html 是应急兜底页,测试必须永远可信,不能容忍环境性假红。) */
class StreamResponseStub {
  constructor(stream) { this._stream = stream; }
  async arrayBuffer() {
    const chunks = [];
    for await (const chunk of this._stream) chunks.push(chunk); // Web 流在 Node ≥16.5 可异步迭代
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), off); off += c.byteLength; }
    return out.buffer;
  }
}
globalThis.Response = StreamResponseStub;

const html = readFileSync(join(PUBLIC, 'recover.html'), 'utf8');
const scriptMatch = /\/\*RECOVER-SCRIPT-START\*\/([\s\S]*?)\/\*RECOVER-SCRIPT-END\*\//.exec(html);
assert.ok(scriptMatch, 'recover.html 里必须有 RECOVER-SCRIPT-START/END 标记(测试靠它抽脚本)');
const recover = await import(
  'data:text/javascript;charset=utf-8,'
  + encodeURIComponent(
    scriptMatch[1]
    + '\nexport { readZipEntries, decryptBackupPackage, categoryToMd, buildExportEntries, sanitizeEntryName, zipWriteEntries, escHtml };',
  )
);

/* ---------- fixture:用项目自身代码造一份真实备份 ---------- */

const PASSWORD = 'test-pass-12345678';
const ATTACH_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const ATTACH2_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 42, 42, 42]);

const fixture = await (async () => {
  const { json, dek } = await createVault(PASSWORD);
  const keys = await deriveAllKeys(dek);
  const now = Date.now();

  const blob1 = await blobFileNameFor(keys.filenameKey, ATTACH_BYTES, '截图 说明.png');
  const blob2 = await blobFileNameFor(keys.filenameKey, ATTACH2_BYTES, '未引用.dat');
  const encBlob1 = await encryptBlob(keys.attachKey, ATTACH_BYTES);
  const encBlob2 = await encryptBlob(keys.attachKey, ATTACH2_BYTES);

  const catWork = {
    notes: [
      {
        id: 'n1', title: '会议纪要', order: 1000, createdAt: now, updatedAt: now,
        content: '# 标题\n\n- 行 A\n- 行 B',
        attachments: [{ file: blob1, name: '截图 说明.png' }],
      },
      {
        id: 'n2', title: '密码学：<敏感>', order: 2000, createdAt: now, updatedAt: now,
        content: 'api_key=abc123', attachments: [],
      },
    ],
    trash: [
      { id: 't1', title: '已删的草稿', content: '废稿内容', createdAt: now, updatedAt: now, deletedAt: now, attachments: [] },
    ],
  };
  const catSecret = {
    notes: [{ id: 'n3', title: '服务器', order: 1000, createdAt: now, updatedAt: now, content: 'ssh root@1.2.3.4', attachments: [] }],
    trash: [],
  };

  const entries = [
    { name: 'vault.json', bytes: new TextEncoder().encode(JSON.stringify(json, null, 2)) },
    { name: 'cats/工作.enc', bytes: await encryptCategory(keys.contentKey, catWork) },
    { name: 'cats/密码本.enc', bytes: await encryptCategory(keys.contentKey, catSecret) },
    { name: `blobs/${blob1}`, bytes: encBlob1 },
    { name: `blobs/${blob2}`, bytes: encBlob2 },
  ];
  return { zipBytes: zipStore(entries), blob1, blob2, catWork, catSecret, keys, json, dek };
})();

/* ---------- 用例 ---------- */

test('主流程:备份包 + 正确密码 → 分类/笔记/附件全部解出', async () => {
  const r = await recover.decryptBackupPackage(fixture.zipBytes, PASSWORD);
  assert.equal(r.failures.length, 0, `不应有失败项:${r.failures.join(';')}`);
  assert.deepEqual(r.categories.map((c) => c.name), ['工作', '密码本']);

  const work = r.categories[0].data;
  assert.equal(work.notes.length, 2);
  assert.equal(work.notes[0].title, '会议纪要');
  assert.equal(work.notes[0].content, fixture.catWork.notes[0].content);
  assert.equal(work.trash.length, 1);
  assert.equal(work.trash[0].title, '已删的草稿');

  // 附件按笔记里的原名导出
  assert.equal(r.attachments.length, 2);
  assert.equal(r.attachments[0].name, '截图 说明.png');
  assert.deepEqual([...r.attachments[0].bytes], [...ATTACH_BYTES]);
  // 未被任何笔记引用的附件回落到内容寻址名
  assert.equal(r.attachments[1].name, fixture.blob2);
});

test('v2 压缩分类:应急恢复页必须能解(格式升级不能把救灾页废掉)', async () => {
  const text = '应急恢复页也要能读的重复正文。'.repeat(800);
  const data = {
    notes: [{ id: 'v2', title: 'v2 分类', order: 1000, createdAt: 1, updatedAt: 1, content: text, attachments: [] }],
    trash: [],
  };
  const enc = await encryptCategory(fixture.keys.contentKey, data);
  assert.equal(enc[4], 2, '前置:大文本必须写成 v2');
  const zip = zipStore([
    { name: 'vault.json', bytes: new TextEncoder().encode(JSON.stringify(fixture.json, null, 2)) },
    { name: 'cats/v2.enc', bytes: enc },
  ]);
  const r = await recover.decryptBackupPackage(zip, PASSWORD);
  assert.equal(r.failures.length, 0, `v2 不应解失败:${r.failures.join(';')}`);
  assert.equal(r.categories[0].data.notes[0].content, text);
});

test('错误密码:明确报「主密码不对」,不得有半点含糊', async () => {
  await assert.rejects(
    () => recover.decryptBackupPackage(fixture.zipBytes, 'wrong-password-xyz'),
    /主密码不对/,
  );
});

test('不是本应用的包:缺 vault.json 直接拒绝', async () => {
  const fake = zipStore([{ name: 'readme.txt', bytes: new TextEncoder().encode('hello') }]);
  await assert.rejects(() => recover.decryptBackupPackage(fake, PASSWORD), /vault\.json/);
});

test('不是 zip:结构级报错', async () => {
  await assert.rejects(
    () => recover.decryptBackupPackage(new TextEncoder().encode('this is not a zip at all........'), PASSWORD),
    /zip/,
  );
});

test('别的工具重新压缩过(deflate)的包:照样能解', async () => {
  // 用 zlib 把 vault.json 以 deflate 塞进一个标准 zip,覆盖 DecompressionStream 路径
  const raw = new TextEncoder().encode(JSON.stringify({ magic: 'JMBIJI', version: 1 }));
  const zip = zipDeflate([{ name: 'vault.json', bytes: raw }]);
  const { entries } = await recover.readZipEntries(zip);
  assert.equal(entries.length, 1);
  assert.deepEqual([...entries[0].bytes], [...raw]);
});

test('categoryToMd:标题/正文/回收站段齐全', async () => {
  const md = recover.categoryToMd('工作', fixture.catWork);
  assert.match(md, /^# 工作/);
  assert.match(md, /## 会议纪要/);
  assert.match(md, /- 行 A/);
  assert.match(md, /回收站（1 篇）/);
  assert.match(md, /## 已删的草稿/);
  assert.match(md, /废稿内容/);
});

test('buildExportEntries:产出的 zip 用项目 readZipStore 能读回且内容正确', async () => {
  const r = await recover.decryptBackupPackage(fixture.zipBytes, PASSWORD);
  const exportEntries = recover.buildExportEntries(r);
  const names = exportEntries.map((e) => e.name);
  assert.ok(names.includes('README.txt'));
  assert.ok(names.includes('notes/工作.md'));
  assert.ok(names.includes('notes/密码本.md'));
  assert.ok(names.includes('notes/all-notes.json'));
  assert.ok(names.includes('attachments/截图 说明.png'));

  // 项目自身的读实现必须能读回(两套 zip 实现互证)
  const readBack = readZipStore(recover.zipWriteEntries(exportEntries));
  const byName = new Map(readBack.map((e) => [e.name, e.bytes]));
  const workMd = new TextDecoder().decode(byName.get('notes/工作.md'));
  assert.match(workMd, /## 会议纪要/);
  const dump = JSON.parse(new TextDecoder().decode(byName.get('notes/all-notes.json')));
  assert.equal(dump.categories['工作'].notes[0].title, '会议纪要');
  assert.equal(dump.categories['工作'].trash.length, 1);
  assert.deepEqual([...byName.get('attachments/截图 说明.png')], [...ATTACH_BYTES]);
});

test('zipWriteEntries:超过 64KB 的包必须能读回(本地头偏移是 4 字节字段)', () => {
  // 曾经把 4 字节字段写成 setUint16:条目偏移超过 65535 就被截断,
  // 整包损坏 —— 而真实库必然超 64KB,应急页兜底出口在真正需要时必然失败。
  // fixture 里塞一个大条目,让第二个条目的偏移落在 64KB 之外
  const big = new TextEncoder().encode('x'.repeat(70 * 1024));
  const zip = recover.zipWriteEntries([
    { name: 'big.bin', bytes: big },
    { name: 'small.txt', bytes: new TextEncoder().encode('hi') },
  ]);
  const entries = readZipStore(zip);
  assert.deepEqual(entries.map((e) => e.name), ['big.bin', 'small.txt']);
  assert.equal(entries[0].bytes.length, 70 * 1024);
  assert.deepEqual([...entries[1].bytes], [...new TextEncoder().encode('hi')]);
});

test('sanitizeEntryName:路径/控制字符/空名全部挡住', () => {
  assert.equal(recover.sanitizeEntryName('a/b\\c.txt'), 'c.txt');
  assert.equal(recover.sanitizeEntryName('bad\x00name\x1f.md'), 'badname.md');
  assert.equal(recover.sanitizeEntryName(''), '未命名');
  assert.equal(recover.sanitizeEntryName('..'), '未命名');
  assert.equal(recover.sanitizeEntryName('正常名字-123.png'), '正常名字-123.png');
});

test('zipWriteEntries:中文名/多条目与项目 zipStore 产出等价可读', () => {
  const entries = [
    { name: 'notes/分类甲.md', bytes: new TextEncoder().encode('# 甲') },
    { name: 'notes/分类乙.md', bytes: new TextEncoder().encode('# 乙') },
  ];
  const readBack = readZipStore(recover.zipWriteEntries(entries));
  assert.deepEqual(readBack.map((e) => e.name), ['notes/分类甲.md', 'notes/分类乙.md']);
  assert.equal(new TextDecoder().decode(readBack[0].bytes), '# 甲');
});

/* ---------- innerHTML 插值转义纪律(2026-09-27 审计 P2) ----------
 * recover.html 是单文件应急页,靠字符串拼 innerHTML 渲染。**每一个**插值都必须
 * 过 rdrEsc(或本身是受控数字),否则备份包内的字段就能直接注入 HTML。
 * 历史缺陷:vault.json 的 kdf.iterations 若不是数字,会被原样拼进去。
 * 这条守卫静态扫描渲染块里的每个 `${...}`,插值里出现裸标识符就报红 ——
 * 新增字段时的默认要求是「过 rdrEsc」。 */
test('★ recover.html:innerHTML 里的每个插值都必须转义(防包内字段注入)', () => {
  // 只看真正拼 innerHTML 的模板(≠ 纯变量赋值),抽取其中全部 ${...}
  const blocks = [...html.matchAll(/innerHTML\s*=\s*`([\s\S]*?)`;/g)].map((m) => m[1]);
  assert.ok(blocks.length > 0, '应至少找到一处 innerHTML 模板');

  const offenders = [];
  // 受信辅助函数:纯数值运算,不可能产出标签。加入前必须逐个人工核过实现。
  const TRUSTED = /^(fmtBytes|Number)\s*\(/;
  /* 受信转义器:两个作用域各一份(阅读站模板内 rdrEsc / 本页 DOM 用 escHtml),
   * 两份实现都由下面的「转义器实现必须真的转义」用例逐字符核过,不是凭名字放行。
   * 与旧写法同样是**非锚定**匹配:三元表达式里只要有分支过了转义器即算安全
   * (如 `typeof x === 'number' ? x.toLocaleString() : escHtml(String(x))`)。 */
  const ESCAPERS = /(rdrEsc|escHtml)\s*\(/;
  for (const block of blocks) {
    for (const { 1: expr } of block.matchAll(/\$\{([^}]*)\}/g)) {
      const e = expr.trim();
      // 允许:① 调用了转义器 ② 纯数字字面量 ③ 受信格式化函数 ④ 数组长度
      const safe = ESCAPERS.test(e)                // 转义过
        || /^\d+$/.test(e)                        // 纯数字字面量
        || /\.length$/.test(e)                    // 数组长度,必为数字
        || TRUSTED.test(e);                       // 受信数值格式化
      if (!safe) offenders.push(`${e}  ← 在模板: ${block.slice(0, 40).replace(/\s+/g, ' ')}…`);
    }
  }
  assert.deepEqual(offenders, [],
    `以下插值未过转义器,存在 HTML 注入风险:\n${offenders.join('\n')}`);
});

test('转义器实现必须真的转义(recover.html 外层 DOM 用的 escHtml)', () => {
  // 白名单不能只凭函数名放行:实现错了,上面那条「都转义过了」就是假绿。
  // escHtml 位于 RECOVER-SCRIPT 纯逻辑段(可被测试直接加载),因此这里逐字符核。
  assert.equal(recover.escHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(recover.escHtml('a"b\'c&d'), 'a&quot;b&#39;c&amp;d');
  assert.equal(recover.escHtml('正常文本 · 无特殊字符'), '正常文本 · 无特殊字符');
  assert.equal(recover.escHtml(undefined), 'undefined', '非字符串输入也要能安全转义(不得抛)');
});

test('★ recover.html:READER_TEMPLATE 里的函数不得在模板外被调用(作用域自检)', () => {
  /* 2026-10-12 全站审计 P0:外层 DOM 代码调用了 READER_TEMPLATE 模板字面量**内部**
   *   定义的 rdrEsc —— 那个函数只存在于「生成出来的离线阅读站」自己的作用域里,
   *   外层调用必然 ReferenceError:摘要表整块渲染不出来,含告警的包连结果面板一起消失
   *   (而解密其实已经成功),用户只看到一句「rdrEsc is not defined」。
   *   触发条件极隐蔽:纯逻辑测试只加载 RECOVER-SCRIPT 段、不跑 DOM 段,所以一路全绿。
   *   这里做一次静态作用域自检:模板内定义、外层没定义、却在外层被调用的名字必须为空。 */
  const at = html.indexOf('const READER_TEMPLATE = `');
  assert.ok(at > 0, '必须能定位 READER_TEMPLATE 定义');
  const open = html.indexOf('`', at);
  const close = html.indexOf('`;', open + 1);
  assert.ok(close > open, '必须能定位 READER_TEMPLATE 的结束反引号');

  const tplBody = html.slice(open + 1, close);
  const outerRegion = html.slice(close + 2);                       // 模板之后的 DOM 段
  const noTpl = html.slice(0, open + 1) + html.slice(close + 2);   // 去掉模板的一切外层代码

  const namesOf = (src) => new Set([...src.matchAll(/function\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  const tplDefs = namesOf(tplBody);
  const outerDefs = namesOf(noTpl);

  const offenders = [...tplDefs].filter((n) => !outerDefs.has(n)
    && new RegExp(`\\b${n}\\s*\\(`).test(outerRegion));

  assert.deepEqual(offenders, [],
    `以下函数定义在 READER_TEMPLATE 内部(只属于生成的阅读站),却被外层脚本调用 —— 运行时必然 ReferenceError:\n${offenders.join('\n')}`);
});

/* ---------- 辅助:标准 deflate zip 打包(测试专用) ---------- */

function zipDeflate(entries) {
  const te2 = new TextEncoder();
  const parts = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = te2.encode(e.name);
    const cdata = deflateRawSync(e.bytes);
    const crc = recoverZipCrc(e.bytes);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 8, true); // deflate
    lv.setUint32(14, crc, true);
    lv.setUint32(18, cdata.length, true);
    lv.setUint32(22, e.bytes.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    parts.push(local, cdata);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, cdata.length, true);
    cv.setUint32(24, e.bytes.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);
    offset += local.length + cdata.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...centrals, eocd];
  const total = all.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of all) { out.set(a, off); off += a.length; }
  return out;
}

/* ---------- 2026-10-17 审计:zip 三条严格判据 + __proto__ 导出 ---------- */

test('★ EOCD 必须按「22 + 注释长度 == 文件尾」定位:注释里的 PK\\x05\\x06 不得冒充结尾记录', async () => {
  /* 从后往前扫到的第一个签名不一定是 EOCD —— 注释里撞上这 4 个字节完全可能。
   * 旧实现只认签名,会把这个伪记录当 EOCD:count/cdSize/cdOffset 全 0 →
   * 静默返回 0 个条目,用户以为备份里什么都没有。 */
  const base = recover.zipWriteEntries([
    { name: 'vault.json', bytes: new TextEncoder().encode('{"magic":"JMBIJI"}') },
    { name: 'a.txt', bytes: new TextEncoder().encode('hi') },
  ]);
  const comment = new Uint8Array(40);
  comment.set([0x50, 0x4b, 0x05, 0x06], 0); // 伪 EOCD 签名(其余字节全 0)
  const out = new Uint8Array(base.length + comment.length);
  out.set(base, 0);
  out.set(comment, base.length);
  // 真 EOCD 的 commentLen 字段改成 40
  new DataView(out.buffer).setUint16(base.length - 22 + 20, comment.length, true);

  const { entries } = await recover.readZipEntries(out);
  assert.deepEqual(entries.map((e) => e.name), ['vault.json', 'a.txt'],
    '必须跳过注释里的伪签名,按真 EOCD 读出全部条目');
});

test('★ EOCD 的条目数被改小:必须报错,不能静默少恢复文件(P1-2)', async () => {
  const mk = () => recover.zipWriteEntries([
    { name: 'a.txt', bytes: new TextEncoder().encode('A') },
    { name: 'b.txt', bytes: new TextEncoder().encode('B') },
  ]);
  const zip = mk();
  new DataView(zip.buffer, zip.byteOffset, zip.byteLength).setUint16(zip.length - 22 + 10, 1, true);
  await assert.rejects(() => recover.readZipEntries(zip), /中央目录与条目数不符/,
    '★ count 改小后循环会提前收工 —— 少读的条目必须报错,不能当作不存在');

  // 正对照:未改动能读回两条
  assert.deepEqual((await recover.readZipEntries(mk())).entries.map((e) => e.name), ['a.txt', 'b.txt']);
});

test('★ 同名条目:必须报错,不能替用户猜哪份是真的(P1-2)', async () => {
  const zip = recover.zipWriteEntries([
    { name: 'dup.txt', bytes: new TextEncoder().encode('first') },
    { name: 'dup.txt', bytes: new TextEncoder().encode('second') },
  ]);
  await assert.rejects(() => recover.readZipEntries(zip), /zip 条目重复/,
    '解密用 Map(后者覆盖)、摘要表用 find(取第一条)→ 两者会指向不同文件');

  const ok = recover.zipWriteEntries([
    { name: 'a.txt', bytes: new TextEncoder().encode('first') },
    { name: 'b.txt', bytes: new TextEncoder().encode('second') },
  ]);
  assert.deepEqual((await recover.readZipEntries(ok)).entries.map((e) => e.name), ['a.txt', 'b.txt']);
});

test('★ buildExportEntries:__proto__ 分类必须完整写进 all-notes.json(P2-6)', () => {
  /* 普通对象上 dump.categories["__proto__"] = {...} 改的是**原型**,
   * JSON.stringify 直接丢掉 —— 而 README 明写这份 JSON 是「完整明文备底」。 */
  const result = {
    vaultInfo: { magic: 'JMBIJI' },
    categories: [{
      name: '__proto__',
      data: {
        notes: [{ id: 'p1', title: '原型笔记', content: '内容', createdAt: 1, updatedAt: 1, attachments: [] }],
        trash: [],
      },
    }],
    attachments: [], blobs: new Map(), failures: [], warnings: [],
  };
  const entries = recover.buildExportEntries(result);
  assert.ok(entries.some((e) => e.name === 'notes/__proto__.md'), '每个分类都要有 .md');
  const dumpEntry = entries.find((e) => e.name === 'notes/all-notes.json');
  assert.ok(dumpEntry, '必须产出 all-notes.json');
  const dump = JSON.parse(new TextDecoder().decode(dumpEntry.bytes));
  assert.ok(Object.prototype.hasOwnProperty.call(dump.categories, '__proto__'),
    '__proto__ 必须是**自有键**(普通对象赋值会改成原型,JSON.stringify 直接丢掉)');
  assert.equal(dump.categories['__proto__'].notes[0].title, '原型笔记');
});

test('★ 阅读站敏感块:可聚焦 + role + aria-expanded + 中性 aria-label(P2-7)', () => {
  const at = html.indexOf('function rdrSecretSpan');
  assert.ok(at > 0, '必须能定位敏感块渲染函数');
  const end = html.indexOf('/* ★ 必须**按行**判定', at);
  assert.ok(end > at, '必须能定位函数体边界');
  const fn = html.slice(at, end);

  assert.match(fn, /tabindex="0"/, '必须可聚焦,否则键盘用户永远看不到敏感值');
  assert.match(fn, /role="button"/, '语义必须是按钮');
  assert.match(fn, /aria-expanded="false"/, '初始态必须声明折叠');
  assert.match(fn, /aria-label="[^"]+"/, '必须有无障碍名');
  assert.ok(!/aria-label="[^"]*"\s*\+\s*rdrEsc/.test(fn),
    '★ aria-label 里绝不能拼真值(读屏器会把敏感内容念出来)');

  // 键盘入口:只认事件源就是敏感块本身
  const kd = html.indexOf("$('view').addEventListener('keydown'", at);
  assert.ok(kd > at, '必须有 keydown 处理');
  const kdSeg = html.slice(kd, kd + 400);
  assert.match(kdSeg, /e\.key !== "Enter" && e\.key !== " "/, 'Enter / 空格都要能触发');
  assert.match(kdSeg, /e\.target !== t/, '子元素上的按键不得抢走(动画层/星号层除外)');
});

function recoverZipCrc(bytes) {
  // 复用 recover.html 内联脚本里的 crc32 —— 不导出,这里自己算
  const table = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

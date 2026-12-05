/* 库结构 / 文件名规则单测 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeCategoryName, findCaseCollision,
  looksLikeConflictCopy, backupFileName, parseBackupFileName,
  planBackupRotation, sortNotes, orderBetween,
  sortCats, catMovePatch, CAT_ORDER_STEP,
  stripEnc, isEncryptedName, SEAFILE_IGNORE_CONTENT,
  assessPassword, PASSWORD_MIN_LEN, relTime, genPassword,
  statusAllowsOverride, STATUS_RANK,
  pushSnap, normalizeSnaps, SNAP_KEEP, SNAP_WINDOW_MS,
  notePreview,
  mdFileToNote, MD_TITLE_MAX,
  trashDaysLeft, offlineBlobMessage, TRASH_DAYS,
  vaultBackupFileName, parseTags, tagsEqual, TAGS_MAX,
} from '../public/js/format.js';

test('分类名清洗:非法字符 / 空白 / 限长', () => {
  assert.equal(sanitizeCategoryName('秘钥'), '秘钥');
  assert.equal(sanitizeCategoryName('API/密钥'), 'API密钥');
  assert.equal(sanitizeCategoryName('  a:b*c?  '), 'abc');
  assert.equal(sanitizeCategoryName('x'.repeat(100)), 'x'.repeat(60));
  assert.equal(sanitizeCategoryName('///'), null);
  assert.equal(sanitizeCategoryName(''), null);
  assert.equal(sanitizeCategoryName(null), null);
});

test('大小写撞名检测(Win/macOS 文件系统不区分大小写)', () => {
  assert.equal(findCaseCollision(['攻略', 'api'], 'API'), 'api');
  assert.equal(findCaseCollision(['攻略', 'API'], 'API'), null);
  assert.equal(findCaseCollision(['攻略'], '秘钥'), null);
});

test('冲突副本识别', () => {
  assert.ok(looksLikeConflictCopy('攻略 (SF冲突).enc'));
  assert.ok(looksLikeConflictCopy('攻略 (冲突副本 2026-09-24).enc'));
  assert.ok(looksLikeConflictCopy('xxx (conflicted copy).enc'));
  assert.ok(!looksLikeConflictCopy('攻略.enc'));
});

test('备份命名往返', () => {
  const name = backupFileName('攻略', 1727000000000);
  assert.equal(name, '攻略.1727000000000.enc');
  assert.deepEqual(parseBackupFileName(name), { base: '攻略', ts: 1727000000000, suffix: '', name });
  assert.equal(parseBackupFileName('攻略.enc'), null);
  assert.equal(parseBackupFileName('vault.1727000000000.enc').base, 'vault');
  assert.ok(isEncryptedName(name));
  assert.equal(stripEnc(name), '攻略.1727000000000');

  // 带随机后缀(同一毫秒内多次备份):能解析,且原文件名原样带回
  const withSuffix = backupFileName('攻略', 1727000000000, 'a1b2c3');
  assert.equal(withSuffix, '攻略.1727000000000-a1b2c3.enc');
  assert.deepEqual(parseBackupFileName(withSuffix), { base: '攻略', ts: 1727000000000, suffix: 'a1b2c3', name: withSuffix });
});

test('恢复钥匙文件名带本地时间,不再固定 vault.json', () => {
  const d = new Date(2026, 11, 5, 9, 7, 0);
  assert.equal(vaultBackupFileName(d), 'jmbiji-vault-20261205-0907.json');
  assert.notEqual(vaultBackupFileName(new Date(2026, 11, 5, 9, 8, 0)), vaultBackupFileName(d));
});

test('标签解析:空格/中文逗号/顿号/井号,去重且限长', () => {
  assert.deepEqual(parseTags('信用卡 机场、贵宾厅,信用卡'), ['信用卡', '机场', '贵宾厅']);
  assert.deepEqual(parseTags('#攻略 #日本'), ['攻略', '日本']);
  assert.deepEqual(parseTags('   '), []);
  assert.deepEqual(parseTags(null), []);
  assert.deepEqual(parseTags(['甲', '乙 甲']), ['甲', '乙']);
  assert.equal(parseTags(Array.from({ length: 20 }, (_, i) => `t${i}`).join(' ')).length, TAGS_MAX);
  assert.equal(parseTags('x'.repeat(50))[0].length, 16);
  assert.ok(tagsEqual(['a', 'b'], ['a', 'b']));
  assert.ok(!tagsEqual(['a'], ['a', 'b']));
});

test('备份轮换:保留最新 10 份,删其余', () => {
  const names = [];
  for (let i = 0; i < 15; i++) names.push(backupFileName('攻略', 1727000000000 + i));
  const toDelete = planBackupRotation(names, 10);
  assert.equal(toDelete.length, 5);
  // 删的是最旧的 5 份
  for (const d of toDelete) {
    const ts = parseBackupFileName(d).ts;
    assert.ok(ts < 1727000000005);
  }
  // 少于 10 份时 nothing to delete
  assert.deepEqual(planBackupRotation(names.slice(0, 3), 10), []);
  // 非备份命名的文件不受影响
  assert.deepEqual(planBackupRotation(['readme.txt', '攻略.enc'], 10), []);
});

test('备份轮换:同一毫秒写入的多份(带随机后缀)不会互相顶掉', () => {
  // 实测连续 12 次 Date.now() 返回同一个值,靠时间戳命名会让 12 份备份只剩 1 份。
  const ts = 1727000000000;
  const names = ['a1', 'b2', 'c3', 'd4', 'e5', 'f6', '07', '18', '29', '3a', '4b', '5c']
    .map((sfx) => backupFileName('日志', ts, sfx));
  assert.equal(new Set(names).size, 12, '12 份备份必须是 12 个不同的文件名');
  const toDelete = planBackupRotation(names, 10);
  assert.equal(toDelete.length, 2);
  // 删除时按原文件名删(不能重新拼,否则会丢后缀 → 删不掉)
  for (const d of toDelete) assert.ok(names.includes(d));
});

/* 附件命名单测已随 blobDisplayName 删除(2026-09-27 审计 P3-3:与生效的
 * blobFileNameFor 规则不一致的平行实现,误导维护者)。真实规则的单测在
 * vault.test.mjs 的 blobFileNameFor 用例里。 */

test('笔记排序与 order 计算', () => {
  const notes = [
    { order: 2000, createdAt: 1 }, { order: 1000, createdAt: 9 }, { order: 1000, createdAt: 2 },
  ];
  const sorted = sortNotes(notes);
  assert.deepEqual(sorted.map((n) => n.order), [1000, 1000, 2000]);
  assert.equal(sorted[0].createdAt, 2);
  assert.ok(sortNotes(notes) !== notes, '应返回副本,不改原数组');

  assert.equal(orderBetween(null, null), 1000);
  assert.equal(orderBetween(null, 500), -500);
  assert.equal(orderBetween(500, null), 1500);
  assert.equal(orderBetween(1000, 2000), 1500);
});

test('笔记排序:置顶优先,组内按 order;pin 非布尔值不炸', () => {
  const notes = [
    { order: 1, createdAt: 1 },                // 普通组最前
    { order: 9000, createdAt: 2, pin: true },  // 置顶组,order 最大
    { order: 2, createdAt: 3 },                // 普通组
    { order: 1000, createdAt: 4, pin: 'yes' }, // 脏值:只有 === true 才算置顶
    { order: 500, createdAt: 5, pin: true },   // 置顶组,order 最小
  ];
  const sorted = sortNotes(notes);
  assert.deepEqual(sorted.map((n) => n.pin === true), [true, true, false, false, false]);
  assert.deepEqual(sorted.map((n) => n.order), [500, 9000, 1, 2, 1000]);
  assert.ok(sortNotes(notes) !== notes, '应返回副本,不改原数组');
});

test('seafile-ignore 内容恰好两行且不忽略自己人', () => {
  const lines = SEAFILE_IGNORE_CONTENT.trim().split('\n');
  assert.deepEqual(lines, ['*.crswap', 'backup/']);
  assert.ok(!SEAFILE_IGNORE_CONTENT.includes('.enc'));
  assert.ok(!SEAFILE_IGNORE_CONTENT.includes('vault.json'));
});

/* ---------- 主密码强度 ---------- */

test('密码强度:拒绝过短 / 常见 / 单一字符', () => {
  assert.equal(PASSWORD_MIN_LEN, 10);
  for (const pw of ['', 'short', 'a'.repeat(9), 'password', 'Password1', '1234567890', 'abcdEFGHIJ', null, undefined]) {
    const r = assessPassword(pw);
    assert.equal(r.ok, false, `「${pw}」应被拒`);
    assert.equal(r.level, 'weak');
    assert.ok(r.msg.length > 0);
  }
  const same = assessPassword('a'.repeat(15));
  assert.equal(same.ok, false);
  assert.ok(same.msg.includes('一种字符'), '整串同字符应单独提示');

  // 最短长度是硬底,且必须是「太短」这条提示 —— 9 位就算把字符池拉满
  // (大小写+数字+符号)也得被长度拦下,而不是绕到熵里给一句模糊的「偏弱」。
  const dense9 = assessPassword('Kx7#mQ2!v');
  assert.equal(dense9.ok, false);
  assert.ok(dense9.msg.includes('太短'), `9 位混合字符应报「太短」,实际:${dense9.msg}`);
});

test('密码强度:合格与优秀的分档', () => {
  const fair = assessPassword('hensy-tiger-9');
  assert.equal(fair.ok, true);
  assert.equal(fair.level, 'fair');
  const strong = assessPassword('Kx7#mQ2!vLn9@Wp4');
  assert.equal(strong.ok, true);
  assert.equal(strong.level, 'strong');
  // 单一字符类别但足够长(≥16)→ 放行:长度已把爆破成本拉够
  assert.equal(assessPassword('x'.repeat(20)).ok, false, '整串同字符仍应拒');
  assert.equal(assessPassword('qwrtpldkfjghsnmxbvz').ok, true, '20 位纯字母应放行');
  assert.equal(assessPassword('abc1234567').ok, false, '顺序串应拒');
});

test('genPassword:长度 / 字符集 / 易混淆剔除 / 类别保底 / 随机性', () => {
  for (const [len, sym] of [[8, true], [16, true], [32, false], [64, true]]) {
    const pw = genPassword(len, { symbols: sym });
    assert.equal(pw.length, len, `长度应为 ${len}`);
    assert.ok(!/[0O1lIo]/.test(pw), '易混淆字符(0/O/1/l/I/o)必须剔除');
    if (!sym) assert.ok(!/[!@#$%^&*()\-_=+[\]{}:,.?]/.test(pw), '关掉符号后不应出现符号');
  }
  const pw = genPassword(16);
  assert.ok(/[a-z]/.test(pw) && /[A-Z]/.test(pw) && /[0-9]/.test(pw), '三类字符各至少一个');
  // 类别保证必须是**构造出来**的:旧实现靠事后补塞(塞进的字符未必属于缺的那类),
  // 20 万次实测 len=8 约 47% 仍缺数字 —— 这里 300 次小长度全部四类齐全才能通过
  for (let i = 0; i < 300; i++) {
    const p8 = genPassword(8);
    assert.ok(/[a-z]/.test(p8) && /[A-Z]/.test(p8) && /[0-9]/.test(p8) && /[^a-zA-Z0-9]/.test(p8),
      `第 ${i} 次生成缺少字符类`);
  }
  for (let i = 0; i < 100; i++) {
    const p8 = genPassword(8, { symbols: false });
    assert.ok(/[a-z]/.test(p8) && /[A-Z]/.test(p8) && /[0-9]/.test(p8),
      `无符号模式第 ${i} 次缺少字符类`);
  }
  const seen = new Set();
  for (let i = 0; i < 50; i++) seen.add(genPassword(16));
  assert.ok(seen.size > 45, '50 次生成几乎不应重复');
  assert.equal(genPassword(3).length, 8, '低于下限按 8 处理');
  assert.equal(genPassword(999).length, 64, '高于上限按 64 处理');
  assert.equal(genPassword('垃圾').length, 16, '非法输入按默认 16 处理');
});

/* ---------- 相对时间 ---------- */

test('relTime:今天带时刻 / 昨天 / 同年月日 / 跨年补年份 / 非法输入', () => {
  const now = new Date(2026, 8, 24, 22, 0).getTime(); // 2026-09-24 22:00
  const t = (mo, d, h = 12, mi = 30, y = 2026) => new Date(y, mo, d, h, mi).getTime();
  assert.equal(relTime(t(8, 24), now), '今天 12:30');
  assert.equal(relTime(t(8, 24, 8, 5), now), '今天 08:05');
  assert.equal(relTime(t(8, 23), now), '昨天 12:30');
  assert.equal(relTime(t(8, 1), now), '9月1日');
  assert.equal(relTime(t(0, 15), now), '1月15日');
  assert.equal(relTime(t(11, 31, 12, 0, 2025), now), '2025年12月31日');
  // 未来时间戳(设备间时钟偏差):按今天算,不出负数怪话
  assert.equal(relTime(t(8, 24, 23, 0), now), '今天 23:00');
  assert.equal(relTime(Number.NaN, now), '');
  assert.equal(relTime(undefined, now), '');
});

/* ---------- 状态栏优先级(防「保存失败」被防抖的『已保存』盖掉) ---------- */

test('statusAllowsOverride:低优先级不得覆盖高优先级,error 粘性', () => {
  assert.equal(STATUS_RANK.error > STATUS_RANK.busy, true, 'error 高于 busy');
  assert.equal(STATUS_RANK.busy > STATUS_RANK.dirty, true, 'busy 高于 dirty');
  assert.equal(STATUS_RANK.dirty > STATUS_RANK.ok, true, 'dirty 高于 ok');

  // 未设过(-1)一律放行
  assert.equal(statusAllowsOverride(-1, 'ok'), true);
  assert.equal(statusAllowsOverride(-1, 'error'), true);

  // ★ 核心场景:已显示 error(rank 3),防抖回调想写『已保存』(ok, 0)→ 必须拦
  assert.equal(statusAllowsOverride(STATUS_RANK.error, 'ok'), false, 'error 不得被 ok 盖');
  assert.equal(statusAllowsOverride(STATUS_RANK.error, 'dirty'), false, 'error 不得被 dirty 盖');
  assert.equal(statusAllowsOverride(STATUS_RANK.error, 'busy'), false, 'error 不得被 busy 盖');
  assert.equal(statusAllowsOverride(STATUS_RANK.error, 'error'), true, 'error 可被新 error 刷新');

  // busy 可被 error 盖(升级);非权威来源不可被 ok/dirty 盖(降级)
  assert.equal(statusAllowsOverride(STATUS_RANK.busy, 'error'), true);
  assert.equal(statusAllowsOverride(STATUS_RANK.busy, 'ok'), false);

  // dirty 可被 busy/error 盖(保存开始/失败);非权威来源不可被 ok 盖(降级)
  assert.equal(statusAllowsOverride(STATUS_RANK.dirty, 'busy'), true);
  assert.equal(statusAllowsOverride(STATUS_RANK.dirty, 'ok'), false);

  // ok 可被任何状态盖
  assert.equal(statusAllowsOverride(STATUS_RANK.ok, 'dirty'), true);
  assert.equal(statusAllowsOverride(STATUS_RANK.ok, 'error'), true);
  // ok 自身可刷新(连续显示)
  assert.equal(statusAllowsOverride(STATUS_RANK.ok, 'ok'), true);

  // 未知 kind 按最低优先级处理:不得盖过高优先级
  assert.equal(statusAllowsOverride(STATUS_RANK.error, 'whatever'), false);
});

/* ★ 2026-09-27 回归修复:busy 是过渡态,不许粘住终态收尾。
 * 背景:上一轮加优先级守卫时,把 busy 也当成了粘性状态 →
 *   saveAll 里 setStatus('保存中…','busy') 之后,refreshSaveStatus 写的
 *   「已保存」(rank 0) 被守卫拒掉 → 状态栏**永久卡在「保存中…」**。
 *   保存其实成功了(PUT 全部 200),用户却以为没存上。此前的单测
 *   (上面那句 busy→ok 应为 false)恰好把错误行为固化了,所以全绿也没拦住。
 * 这条用例的存在意义:一旦有人把 authoritative 分支删掉,它必须立刻翻红。 */
test('statusAllowsOverride:权威终态可收尾过渡态,但永远盖不动 error', () => {
  // 保存流程跑完 → 权威写入「已保存」/「有未保存更改」,必须能盖掉 busy
  assert.equal(statusAllowsOverride(STATUS_RANK.busy, 'ok', true), true, '权威 ok 必须能收尾 busy');
  assert.equal(statusAllowsOverride(STATUS_RANK.busy, 'dirty', true), true, '权威 dirty 必须能收尾 busy');
  assert.equal(statusAllowsOverride(STATUS_RANK.dirty, 'ok', true), true, '权威 ok 必须能收尾 dirty');

  // ★ 但 error 是唯一粘性状态:权威终态也不许把它改写成假绿
  assert.equal(statusAllowsOverride(STATUS_RANK.error, 'ok', true), false, '权威 ok 不得盖 error');
  assert.equal(statusAllowsOverride(STATUS_RANK.error, 'dirty', true), false, '权威 dirty 不得盖 error');

  // 非权威来源在 busy 前依然要按优先级守规矩(防止中途被静默降级)
  assert.equal(statusAllowsOverride(STATUS_RANK.busy, 'ok', false), false);
  assert.equal(statusAllowsOverride(STATUS_RANK.busy, 'dirty', false), false);
});

/* ---------- 分类排序与手动调序(2026-09-28) ---------- */

/** 把 { 名: meta } 包成 sortCats / catMovePatch 要的 metaOf 取值器 */
const metaOf = (obj) => (n) => obj[n] || {};

test('sortCats:置顶优先 → 手动 order 升序 → 名称兜底', () => {
  const meta = { a: { order: 2000 }, b: { order: 1000 }, c: { pin: true, order: 9000 }, d: { pin: true, order: 8000 } };
  assert.deepEqual(sortCats(['a', 'b', 'c', 'd'], metaOf(meta)), ['d', 'c', 'b', 'a']);
});

test('sortCats:从未排过序的分类(无 order)落在末尾,组内按名称兜底', () => {
  const meta = { a: { order: 1000 } };
  assert.deepEqual(sortCats(['c', 'a', 'b'], metaOf(meta)), ['a', 'b', 'c']);
});

test('sortCats:不改入参(返回新数组)', () => {
  const names = ['b', 'a'];
  const out = sortCats(names, metaOf({}));
  assert.notEqual(out, names, '必须返回新数组');
  assert.deepEqual(names, ['b', 'a'], '入参顺序不得被就地改写');
});

test('catMovePatch:顺序干净时只交换相邻两项的值(order 不漂移)', () => {
  const meta = { a: { order: 1000 }, b: { order: 2000 }, c: { order: 3000 } };
  assert.deepEqual(catMovePatch(['a', 'b', 'c'], metaOf(meta), 'b', -1), { a: 2000, b: 1000, c: 3000 });
});

test('catMovePatch:★上移一次后视觉顺序确实前移一位(不是「点了没反应」)', () => {
  const meta = { a: { order: 1000 }, b: { order: 2000 }, c: { order: 3000 } };
  const m = metaOf(meta);
  assert.deepEqual(sortCats(['a', 'b', 'c'], m), ['a', 'b', 'c'], '前置:初始顺序');
  const patch = catMovePatch(['a', 'b', 'c'], m, 'c', -1);
  const after = metaOf(Object.fromEntries(
    Object.entries(patch).map(([k, v]) => [k, { ...(meta[k] || {}), order: v }])));
  assert.deepEqual(sortCats(['a', 'b', 'c'], after), ['a', 'c', 'b'],
    '★ 补丁应用回 meta 后,该分类必须真的前进一位');
});

test('catMovePatch:首次使用(全无 order)按当前视觉顺序铺一遍再交换', () => {
  // 视觉顺序 = 名称序 a,b,c → 铺开 a=1000 b=2000 c=3000,再把 b 与 a 交换
  assert.deepEqual(catMovePatch(['c', 'a', 'b'], metaOf({}), 'b', -1), { a: 2000, b: 1000, c: 3000 });
});

test('catMovePatch:补丁覆盖全部分类(materialize 只写两个会漏掉其余)', () => {
  const patch = catMovePatch(['a', 'b', 'c'], metaOf({}), 'c', -1);
  assert.equal(Object.keys(patch).length, 3);
  assert.equal(CAT_ORDER_STEP, 1000, '步长是外部依赖的值,改了要一起改文档');
});

test('catMovePatch:order 有重复值时重新铺开(交换两个相等的值 = 点了没反应)', () => {
  const meta = { a: { order: 1000 }, b: { order: 1000 } };
  const patch = catMovePatch(['a', 'b'], metaOf(meta), 'b', -1);
  assert.deepEqual(patch, { a: 2000, b: 1000 });
  assert.equal(new Set(Object.values(patch)).size, 2, '重铺后两个值必须互不相同');
});

test('catMovePatch:端点 / 不存在的分类一律返回 null', () => {
  const meta = { a: { order: 1000 }, b: { order: 2000 } };
  assert.equal(catMovePatch(['a', 'b'], metaOf(meta), 'a', -1), null, '首项上移');
  assert.equal(catMovePatch(['a', 'b'], metaOf(meta), 'b', 1), null, '末项下移');
  assert.equal(catMovePatch(['a', 'b'], metaOf(meta), '不存在', 1), null);
  assert.equal(catMovePatch([], metaOf(meta), 'a', 1), null, '空列表');
});

test('catMovePatch:★不跨置顶分区', () => {
  const meta = { a: { pin: true, order: 1000 }, b: { pin: true, order: 2000 }, c: { order: 3000 } };
  const m = metaOf(meta);
  assert.equal(catMovePatch(['a', 'b', 'c'], m, 'b', 1), null, '★ 置顶组末项不得下移进未置顶组');
  assert.equal(catMovePatch(['a', 'b', 'c'], m, 'c', -1), null, '★ 未置顶组首项不得上移进置顶组');
  assert.deepEqual(catMovePatch(['a', 'b', 'c'], m, 'b', -1), { a: 2000, b: 1000, c: 3000 },
    '分组内部照常可动');
});

test('catMovePatch:未排过序时置顶分区内部也能动(分区判定先于顺序铺开)', () => {
  const meta = { z: { pin: true }, y: { pin: true }, a: {} };
  const m = metaOf(meta);
  assert.deepEqual(sortCats(['z', 'y', 'a'], m), ['y', 'z', 'a'], '前置:视觉顺序');
  assert.deepEqual(catMovePatch(['z', 'y', 'a'], m, 'z', -1), { y: 2000, z: 1000, a: 3000 });
});

/* ---------- 2026-09-29 审计 P3:清洗集必须与服务端拒绝集对齐 ----------
 * 服务端 validCatName 还会拒 HTML 元字符 < > " 单引号 反引号 &,而客户端以前少收了
 * 单引号/反引号/& 三个 —— 「R&D」「O'Brien」能通过客户端校验,要跑一个来回才被 400 拒,
 * 用户只看到一句服务器错误。这里直接断言「清洗结果里不得残留服务端会拒的形态」。 */
test('P3:清洗后的分类名不得残留服务端会拒的字符(客户端该提前剔掉)', () => {
  const SERVER_REJECT = /[<>"'`&]/;   // 与 worker.js validCatName 的 HTML 元字符集一致
  for (const raw of ['R&D', "O'Brien", 'a`b', 'a<b>', 'a"b', 'a\\b', 'a/b', 'a\tb', ' 空格 ']) {
    const out = sanitizeCategoryName(raw);
    if (out === null) continue;   // 清洗后为空 = 合法结果(调用方会提示「名字不能为空」)
    assert.doesNotMatch(out, SERVER_REJECT, `「${raw}」清洗后仍是服务端会 400 拒的形态:「${out}」`);
    assert.equal(out, out.trim(), `「${raw}」清洗后不得有首尾空白(服务端会拒)`);
    assert.doesNotMatch(out, /[\u0000-\u001f]/, `「${raw}」清洗后不得残留控制字符`);
  }
  // 正对照:正常名字必须原样保留(证明不是「把所有名字都清空」)
  assert.equal(sanitizeCategoryName('R and D'), 'R and D');
  assert.equal(sanitizeCategoryName('秘钥'), '秘钥');
  // 边界:整串都是非法字符 → null(而不是空串,空串会静默建出一个无名分类)
  assert.equal(sanitizeCategoryName('&&&'), null);
});

/* ---------- 笔记列表 tooltip 摘要(2026-10-12 全站审计·性能)---------- */

test('notePreview:必须与朴素实现(trim → 折叠空白 → 截断)逐字符一致', () => {
  /* 旧写法对**整段正文**跑 /\s+/g 再取前 60 字符,而每次重画笔记列表都要对每一篇
   * 做一遍(100 篇 × 20KB ≈ 2MB 正则扫描)。改成有界扫描后,结果**不许变** ——
   * 「差不多」在这里就是可见的界面差异。 */
  const naive = (content, n = 60) => String(content || '').trim().replace(/\s+/g, ' ').slice(0, n);
  const cases = [
    '', '   ', '\n\n\t ', 'abc', '   abc   ', 'abc   def',
    'a'.repeat(5000), ('a'.repeat(399) + '\n' + 'b'.repeat(100)),
    ('a'.repeat(400) + '\n' + 'b'.repeat(100)),           // 窗口边界正好落在 \n 前
    ('a'.repeat(399) + '\n\n\n\n' + 'b'.repeat(99)),      // 窗口切在空白串里
    (' '.repeat(500) + 'abc'),                             // 前导空白超过窗口
    ('a'.repeat(200) + ' '.repeat(500) + 'b'.repeat(200)), // 中间一大段空白跨越窗口
    'x'.repeat(60), 'x'.repeat(59), 'x'.repeat(61),
    '  \u00a0 中文 \u3000 混合  空白 ', // 全角空格/不换行空格也属 \s
  ];
  for (const c of cases) {
    for (const n of [1, 10, 59, 60, 61, 200, 1000]) {
      assert.equal(notePreview(c, n), naive(c, n),
        `notePreview(${JSON.stringify(c.slice(0, 20))}…, ${n}) 与朴素实现不一致`);
    }
  }
  // 随机输入(含大量空白)也必须逐字符相同
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 300; i += 1) {
    let s = '';
    const len = 1 + Math.floor(rnd() * 900);
    for (let j = 0; j < len; j += 1) s += rnd() < 0.3 ? ' \n\t'[Math.floor(rnd() * 3)] : String.fromCharCode(97 + Math.floor(rnd() * 4));
    assert.equal(notePreview(s), naive(s), `随机串第 ${i} 条不一致`);
  }
});

test('notePreview:全空白 → 空串(不是原样吐出空白);默认截 60 字符', () => {
  assert.equal(notePreview('   \n\t  '), '', '整段只有空白时必须给空串,否则 tooltip 是一行看不见的空白');
  assert.equal(notePreview(null), '', '非字符串输入不得抛错(列表里可能有脏数据)');
  assert.equal(notePreview(undefined), '');
  assert.equal(notePreview('a'.repeat(100)), 'a'.repeat(60), '默认摘要长度 60');
  assert.equal(notePreview('a   b', 10), 'a b');
});

/* ---------- 版本历史(快照)纯函数 ---------- */

test('pushSnap:空历史 → 新版本入史,且不改入参(纯函数)', () => {
  const snaps = [];
  const out = pushSnap(snaps, { file: 'b1.md', ts: 1000 });
  assert.deepEqual(out, [{ file: 'b1.md', ts: 1000 }]);
  assert.equal(snaps.length, 0, '入参不得被原地修改');
  assert.notEqual(out, snaps);
});

test('pushSnap:与最新版同内容 → 原引用返回(去重,不产生新条目)', () => {
  const snaps = [{ file: 'b1.md', ts: 1000 }];
  assert.equal(pushSnap(snaps, { file: 'b1.md', ts: 999000 }), snaps);
  assert.equal(pushSnap(snaps, { file: 'b1.md', ts: 1000 + SNAP_WINDOW_MS + 1 }), snaps);
});

test('pushSnap:窗口内滚动合并 —— 锚保留,合并槽随保存滚动更新', () => {
  // 会话起点:head 是普通锚 → 新开合并槽,锚原样保留
  const s1 = pushSnap([{ file: 'v1.md', ts: 0 }], { file: 'v2.md', ts: 1000 });
  assert.deepEqual(s1, [{ file: 'v2.md', ts: 1000, m: 1 }, { file: 'v1.md', ts: 0 }]);
  // 会话内继续保存:head 是合并槽 → 原地滚动,锚不动
  const s2 = pushSnap(s1, { file: 'v3.md', ts: 2000 });
  assert.deepEqual(s2, [{ file: 'v3.md', ts: 2000, m: 1 }, { file: 'v1.md', ts: 0 }]);
  assert.equal(s2.length, 2, '连打期间的中间态不占新槽');
  // 入参不可变
  assert.equal(s1[0].file, 'v2.md');
});

test('pushSnap:窗口外 → 新会话起点(普通条目),旧合并槽保留为历史', () => {
  const out = pushSnap([{ file: 'v3.md', ts: 0, m: 1 }, { file: 'v1.md', ts: -99 }], { file: 'v4.md', ts: SNAP_WINDOW_MS });
  assert.deepEqual(out, [
    { file: 'v4.md', ts: SNAP_WINDOW_MS },
    { file: 'v3.md', ts: 0, m: 1 },
    { file: 'v1.md', ts: -99 },
  ]);
});

test('pushSnap:恰好等于窗口时长 → 不合并(判据是严格小于)', () => {
  const out = pushSnap([{ file: 'old.md', ts: 0 }], { file: 'new.md', ts: SNAP_WINDOW_MS });
  assert.equal(out.length, 2);
  assert.equal(out[0].m, undefined, '新会话起点必须是普通条目');
});

test('pushSnap:anchor(恢复前)—— head 合并槽先降级为锚,当前正文钉成永久锚', () => {
  // 现场:v1 锚 + v3 合并槽;恢复前当前正文是 v3(已保存,head.file === entry.file)
  const snaps = [{ file: 'v3.md', ts: 1000, m: 1 }, { file: 'v1.md', ts: 0 }];
  const out = pushSnap(snaps, { file: 'v3.md', ts: 2000 }, { anchor: true });
  assert.deepEqual(out, [{ file: 'v3.md', ts: 1000 }, { file: 'v1.md', ts: 0 }],
    '不新增条目,但 head 的 m 必须被摘掉(升格为永久锚)');
  // 恢复后的新内容(v0)落史:v1 锚、v3 锚都不许被窗口规则吞掉
  const out2 = pushSnap(out, { file: 'v0.md', ts: 3000 }, { anchor: true });
  assert.deepEqual(out2, [
    { file: 'v0.md', ts: 3000 },
    { file: 'v3.md', ts: 1000 },
    { file: 'v1.md', ts: 0 },
  ], 'anchor 不受窗口合并约束');
  // 恢复前有未保存改动:当前正文 C 与 head 不同 → C 也要成为锚
  const out3 = pushSnap(out, { file: 'C.md', ts: 2500 }, { anchor: true });
  assert.equal(out3[0].m, undefined, 'anchor 插入的必须是普通条目');
});

test('pushSnap:超过保留上限 → 丢最旧,长度守恒', () => {
  const far = (i) => ({ file: 'b' + i + '.md', ts: i * SNAP_WINDOW_MS * 2 });
  let snaps = [];
  for (let i = 0; i < SNAP_KEEP; i++) snaps = pushSnap(snaps, far(i));
  assert.equal(snaps.length, SNAP_KEEP);
  assert.equal(snaps[0].file, 'b' + (SNAP_KEEP - 1) + '.md');
  snaps = pushSnap(snaps, { file: 'newest.md', ts: SNAP_KEEP * SNAP_WINDOW_MS * 2 });
  assert.equal(snaps.length, SNAP_KEEP, '超限后长度守恒');
  assert.equal(snaps[0].file, 'newest.md');
  assert.equal(snaps.at(-1).file, 'b1.md', '最旧的 b0 被挤出');
});

test('pushSnap:非法条目 / 非数组历史 → 原样返回或按空处理;缺 ts 兜底当前时刻', () => {
  const snaps = [{ file: 'b1.md', ts: 1000 }];
  assert.equal(pushSnap(snaps, null), snaps);
  assert.equal(pushSnap(snaps, {}), snaps, '缺 file 的条目不得入史');
  assert.equal(pushSnap(snaps, { file: '' }), snaps);
  assert.deepEqual(pushSnap(null, { file: 'b1.md', ts: 1 }), [{ file: 'b1.md', ts: 1 }]);
  assert.deepEqual(pushSnap('垃圾', { file: 'b1.md', ts: 1 }), [{ file: 'b1.md', ts: 1 }]);
  const t0 = Date.now();
  const out = pushSnap([], { file: 'b1.md' });
  assert.equal(out.length, 1);
  assert.ok(out[0].ts >= t0, '缺 ts 兜底为当前时刻');
});

test('normalizeSnaps:收敛脏数据(非数组 / 坏条目 / 坏 ts / 超上限)', () => {
  assert.deepEqual(normalizeSnaps(null), []);
  assert.deepEqual(normalizeSnaps('x'), []);
  assert.deepEqual(normalizeSnaps([null, 3, { file: 42 }, { ts: 5 }, { file: 'ok.md', ts: 7.5 }]),
    [{ file: 'ok.md', ts: 7.5 }], '只留「file 为非空字符串」的条目,并收敛为 {file,ts} 白名单');
  assert.deepEqual(normalizeSnaps([{ file: 'a.md' }]), [{ file: 'a.md', ts: 0 }], '缺 ts 兜底 0');
  assert.deepEqual(normalizeSnaps([{ file: 'a.md', ts: 3, m: 1 }, { file: 'b.md', ts: 2, m: 'x' }]),
    [{ file: 'a.md', ts: 3, m: 1 }, { file: 'b.md', ts: 2, m: 1 }], '真值 m 一律收敛为 m:1(决定窗口内 head 的去向)');
  const many = Array.from({ length: SNAP_KEEP + 3 }, (_, i) => ({ file: 'f' + i + '.md', ts: i }));
  assert.equal(normalizeSnaps(many).length, SNAP_KEEP, '超上限丢最旧(按存储序)');
});

/* ---------- 2026-10-11(本批):回收站剩余天数 / 离线感知文案 ----------
 * 两个都是纯函数,直接真跑 —— 不靠「文件里出现过某字符串」。 */

test('trashDaysLeft:到期时刻 = deletedAt + TRASH_DAYS 天,负值不外传', () => {
  const DAY = 86400000;
  const now = 1_700_000_000_000;
  assert.equal(trashDaysLeft(now, now), TRASH_DAYS, '刚删除 → 还剩满期天数');
  assert.equal(trashDaysLeft(now - 10 * DAY, now), TRASH_DAYS - 10, '过了 10 天 → 差额');
  assert.equal(trashDaysLeft(now - (TRASH_DAYS - 1) * DAY - 1000, now), 1, '不足 1 天按 1 天(向上取整)');
  assert.equal(trashDaysLeft(now - TRASH_DAYS * DAY, now), 0, '正好到期 → 0');
  assert.equal(trashDaysLeft(now - 40 * DAY, now), 0, '已过期 → 0,不得是负数(UI 会念出「还剩 -10 天」)');
  assert.equal(trashDaysLeft(undefined, now), 0, '脏数据兜底 0,不抛');
});

test('mdFileToNote:首行 # 当标题并去掉,无 # 用文件名', () => {
  assert.deepEqual(mdFileToNote('# 服务器 A\n\n地址:https://a.example\n密码: p1', 'a.md'),
    { title: '服务器 A', content: '地址:https://a.example\n密码: p1' },
    '标题行与其后的空行都不算正文 —— 否则导入后正文第一行重复一遍标题');
  assert.deepEqual(mdFileToNote('没有标题行\n第二行', '我的笔记.md'),
    { title: '我的笔记', content: '没有标题行\n第二行' },
    '没有一级标题时标题取文件名去扩展名:那才是用户在文件管理器里认得的名字');
});

test('mdFileToNote:BOM / CRLF / 空文件 / 非法字符 / 超长标题', () => {
  // BOM:Windows 记事本会写,不剥掉它会成为正文第一个字符
  assert.equal(mdFileToNote('\uFEFF# 标题\n正文', 'x.md').content, '正文');
  // CRLF 归一成 LF:导入的正文要与站内手打出来的字节形态一致
  assert.deepEqual(mdFileToNote('# t\r\n第一行\r\n第二行', 'x.md'),
    { title: 't', content: '第一行\n第二行' });
  // 空文件:标题退回文件名、正文为空,不抛错 —— 批量导入要能部分成功
  assert.deepEqual(mdFileToNote('', 'empty.md'), { title: 'empty', content: '' });
  // 标题里的非法文件字符要清洗(与 exportNoteMd 同一口径),否则下载名会坏
  assert.equal(mdFileToNote('# a/b:c*d?', 'x.md').title, 'a_b_c_d_');
  // 超长标题截断:标题同时进侧栏行文本与下载文件名
  const long = mdFileToNote(`# ${'标'.repeat(MD_TITLE_MAX + 50)}`, 'x.md');
  assert.equal(long.title.length, MD_TITLE_MAX);
  // 标题整行空白 → 退回文件名(不能让标题变成空串)
  assert.equal(mdFileToNote('#   \n正文', 'fallback.md').title, 'fallback');
});

test('offlineBlobMessage:只在「确定离线」时换文案,方向不能反', () => {
  const OFF = '离线:要联网';
  const ERR = '附件解密失败:Failed to fetch';
  assert.equal(offlineBlobMessage(false, OFF, ERR), OFF, 'onLine === false → 离线文案');
  assert.equal(offlineBlobMessage(true, OFF, ERR), ERR, '在线 → 原错误文案(密文真坏时不得盖成「离线」)');
  assert.equal(offlineBlobMessage(undefined, OFF, ERR), ERR, '取不到 onLine(Node / 老环境)→ 按在线,不得误报离线');
});

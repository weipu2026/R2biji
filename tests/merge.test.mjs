/* ============================================================
 * 逐篇三方合并:冲突不再整包二选一
 * ============================================================ */
import test from 'node:test';
import assert from 'node:assert/strict';

import { mergeThreeWay, finalizeMerge, conflictPreview } from '../public/js/merge.js';
import { noteFingerprint } from '../public/js/format.js';

function note(id, content, extra = {}) {
  return { id, title: id, content, order: 1000, createdAt: 1, updatedAt: 1, attachments: [], ...extra };
}

function baseOf(...notes) {
  return new Map(notes.map((n) => [n.id, { updatedAt: n.updatedAt, hash: noteFingerprint(n) }]));
}

const ids = (data) => data.notes.map((n) => n.id).sort();

test('三方合并:两边改不同篇 → 自动合并,零冲突', () => {
  const a = note('a', 'A0'); const b = note('b', 'B0'); const c = note('c', 'C0');
  const base = baseOf(a, b, c);
  const mine = { notes: [note('a', 'A1'), b, c] };
  const theirs = { notes: [a, note('b', 'B1'), c] };
  const m = mergeThreeWay(base, mine, theirs);
  assert.equal(m.conflicts.length, 0);
  const out = finalizeMerge(m, new Map());
  const byId = new Map(out.notes.map((n) => [n.id, n.content]));
  assert.equal(byId.get('a'), 'A1', '本机改的 A 必须保留');
  assert.equal(byId.get('b'), 'B1', '云端改的 B 必须保留');
  assert.equal(byId.get('c'), 'C0', '没改的 C 原样保留');
});

test('三方合并:两边改同一篇 → 记一条冲突,选谁听谁的', () => {
  const a = note('a', 'A0');
  const base = baseOf(a);
  const mine = { notes: [note('a', 'mine')] };
  const theirs = { notes: [note('a', 'theirs')] };
  const m = mergeThreeWay(base, mine, theirs);
  assert.equal(m.conflicts.length, 1);
  assert.equal(m.conflicts[0].id, 'a');

  const pickMine = finalizeMerge(m, new Map([['a', 'mine']]));
  assert.equal(pickMine.notes.find((n) => n.id === 'a').content, 'mine');
  const pickTheirs = finalizeMerge(m, new Map([['a', 'theirs']]));
  assert.equal(pickTheirs.notes.find((n) => n.id === 'a').content, 'theirs');
});

test('三方合并:一边删、另一边没改 → 接受删除;另一边改了 → 冲突', () => {
  const a = note('a', 'A0'); const b = note('b', 'B0');
  const base = baseOf(a, b);
  // 本机删了 a,云端没改 a / 改了 b
  const m1 = mergeThreeWay(base, { notes: [b] }, { notes: [a, note('b', 'B1')] });
  assert.equal(m1.conflicts.length, 0, '删 vs 没改不算冲突');
  assert.deepEqual(ids(finalizeMerge(m1, new Map())), ['b']);

  // 本机删了 a,云端改了 a → 冲突
  const m2 = mergeThreeWay(base, { notes: [b] }, { notes: [note('a', 'A1'), b] });
  assert.equal(m2.conflicts.length, 1);
  assert.equal(m2.conflicts[0].mine, null);
  assert.equal(m2.conflicts[0].theirs.content, 'A1');
});

test('三方合并:两边各自新增 → 都保留;同一 id 不同内容 → 冲突', () => {
  const base = new Map();
  const m1 = mergeThreeWay(base, { notes: [note('x', 'X')] }, { notes: [note('y', 'Y')] });
  assert.equal(m1.conflicts.length, 0);
  assert.deepEqual(ids(finalizeMerge(m1, new Map())), ['x', 'y']);

  const m2 = mergeThreeWay(base, { notes: [note('z', 'one')] }, { notes: [note('z', 'two')] });
  assert.equal(m2.conflicts.length, 1);
});

test('三方合并:回收站按 deletedAt 取最新,正文里的 id 不会同时留在回收站', () => {
  const a = note('a', 'A0');
  const base = baseOf(a);
  const mine = { notes: [], trash: [{ ...a, deletedAt: 100 }] };
  const theirs = { notes: [], trash: [{ ...a, deletedAt: 200 }] };
  const m = mergeThreeWay(base, mine, theirs);
  assert.equal(finalizeMerge(m, new Map()).notes.length, 0);
  const out = finalizeMerge(m, new Map());
  assert.equal(out.trash.length, 1);
  assert.equal(out.trash[0].deletedAt, 200);
});

test('指纹:标题/正文/附件/排序/置顶/历史引用/标签/收藏任一变化都必须变;空白差异不忽略', () => {
  const a = note('a', 'x');
  const b = note('a', 'x ');
  const c = note('a', 'x', { title: 'other' });
  const d = note('a', 'x', { attachments: [{ file: 'f', name: 'n' }] });
  const e = note('a', 'x', { pin: true });
  const f = note('a', 'x', { snaps: [{ file: 's', name: '旧版' }] });
  const g = note('a', 'x', { tags: ['信用卡'] });
  const h = note('a', 'x', { fav: true });
  assert.notEqual(noteFingerprint(a), noteFingerprint(b));
  assert.notEqual(noteFingerprint(a), noteFingerprint(c));
  assert.notEqual(noteFingerprint(a), noteFingerprint(d));
  assert.notEqual(noteFingerprint(a), noteFingerprint(e), '置顶也是用户可见改动,不能被合并静默丢掉');
  assert.notEqual(noteFingerprint(a), noteFingerprint(f), '版本历史引用变了也要参与合并判断');
  assert.notEqual(noteFingerprint(a), noteFingerprint(g), '标签变了必须参与合并,否则会被静默丢掉');
  assert.notEqual(noteFingerprint(a), noteFingerprint(h), '收藏状态变了必须参与合并');
});

test('冲突预览:删除侧与超长正文都给人话', () => {
  assert.match(conflictPreview(null), /已删除/);
  assert.match(conflictPreview(note('a', 'x'.repeat(200))), /^「a」/);
});

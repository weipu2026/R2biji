/* 全库视图:全部 / 最近 / 收藏 + 标签筛选(2026-12-05)
 * 只验「聚合与筛选」这条纯 UI 逻辑;真实弹窗的开关由 ui.js 的 modal 单测覆盖。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withDom, FakeNode } from './dom-stub.mjs';
import { Store } from '../public/js/store.js';
import { openAllNotes } from '../public/js/features/sidebar.js';

function note(id, title, extra = {}) {
  return {
    id, title, content: '', order: 1000, createdAt: 1, updatedAt: 1,
    attachments: [], ...extra,
  };
}

/** dom-stub 的 textContent setter 会留下空 _text;这里按子节点优先读取。 */
function textOf(node) {
  if (node.children && node.children.length) return node.children.map(textOf).join('');
  return node._text ?? '';
}

test('全库视图:全部按分类分组,收藏/标签可筛选,最近按更新时间倒序', async () => {
  await withDom(async (_, byId) => {
    const cats = new Map([
      ['甲', { data: { notes: [
        note('a1', '甲一', { updatedAt: 10 }),
        note('a2', '甲二', { updatedAt: 30, tags: ['信用卡'], fav: true }),
      ] } }],
      ['乙', { data: { notes: [
        note('b1', '乙一', { updatedAt: 20, tags: ['信用卡', '机场'] }),
        note('b2', '乙二', { updatedAt: 40, fav: true }),
      ] } }],
    ]);
    const lib = {
      categories: cats,
      categoryInfo: (name) => cats.get(name) || null,
      async loadAllCategories() {},
    };
    const store = new Store();
    store.set('lib', lib);

    let body = null;
    const ctx = {
      store,
      dom: { byId },
      toast: () => {},
      fmtTime: () => 't',
      modal: async ({ build }) => {
        body = new FakeNode('div');
        build(body, { choose: () => {} });
        return null;
      },
    };
    await openAllNotes(ctx);
    assert.ok(body, '必须打开全库弹窗');

    const [tabs, tagBar, list] = body.children;
    const tab = (name) => tabs.children.find((b) => b.dataset.tab === name);
    const clickTab = (name) => tab(name).fire('click');

    assert.match(textOf(list), /甲一/);
    assert.match(textOf(list), /甲二/);
    assert.match(textOf(list), /乙一/);
    assert.match(textOf(list), /乙二/);
    assert.match(textOf(list), /甲/);
    assert.match(textOf(list), /乙/);

    clickTab('fav');
    assert.match(textOf(list), /甲二/);
    assert.match(textOf(list), /乙二/);
    assert.doesNotMatch(textOf(list), /甲一/);
    assert.doesNotMatch(textOf(list), /乙一/);

    // 回到全部,再点「信用卡」标签:只剩带该标签的两篇
    clickTab('all');
    const credit = tagBar.children.find((b) => b.textContent === '#信用卡');
    assert.ok(credit, '标签栏必须出现 #信用卡');
    credit.fire('click');
    assert.match(textOf(list), /甲二/);
    assert.match(textOf(list), /乙一/);
    assert.doesNotMatch(textOf(list), /甲一/);
    assert.doesNotMatch(textOf(list), /乙二/);

    // 最近:按 updatedAt 倒序,乙二(40)在甲二(30)前
    clickTab('recent');
    const text = textOf(list);
    assert.ok(text.indexOf('乙二') < text.indexOf('甲二'), '最近必须按更新时间倒序');
  });
});

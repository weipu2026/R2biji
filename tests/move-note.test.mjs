/* ============================================================
 * 分类改名 / 跨分类移动 —— 端侧接线护栏(2026-09-29)
 * ------------------------------------------------------------
 * 背景:
 *   ① 用户反馈「缺少分类改名」—— 功能其实 2026-09 就实现了(lib + ctx + 侧栏头部
 *      铅笔按钮),只是入口纯图标、且**未选分类时静默 return**,点了毫无反馈。
 *   ② 「文章移动分类」确实没有,本轮新加。它是全应用唯一会同时写两个分类文件的
 *      操作 —— 顺序写反遇上中断就是笔记丢失,所以这里把顺序与失败语义钉死。
 *
 * 这里只测「接线接上没有、失败时有没有乱动数据」。真实布局与手势仍需真机验证。
 * ★ 调用链会走到 renderCategoryList / renderNoteList(它们是 sidebar 内部直接调用,
 *   不走 ctx),所以每个用例都必须在 withDom 里跑 —— 否则渲染一抛错就被
 *   renameCategoryByName 自己的 catch 吞掉,用例「通过」得毫无意义(假绿)。
 * ============================================================ */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withDom, withLocalStorage } from './dom-stub.mjs';
import { Store } from '../public/js/store.js';
import { renameCategory, renameCategoryByName, renderCategoryList, renderNoteList, openNote, openCategory, deleteCategory } from '../public/js/features/sidebar.js';
import { moveNoteToCategory, pickCategoryForNote, deleteNote, collectEditChanges } from '../public/js/features/note.js';
import { Library } from '../public/js/lib.js';

/** 把一个 Store + 一堆「被调过就记下来」的桩拼成 ctx。
 *  dom 必须由调用方(通常是 withDom 的 byId)注入 —— 见文件头那条说明。 */
function recorder(st, extra = {}) {
  const rec = { toasts: [], dirty: [], sent: [], empties: [], modals: [] };
  const ctx = {
    store: st,
    icons: new Proxy({}, { get: () => '<svg></svg>' }),
    toast: (m, k) => rec.toasts.push([m, k]),
    markDirty: (n) => rec.dirty.push(n),
    renderNoteList: () => {},
    renderCategoryList: () => {},
    renderReadView: () => {},
    showEmpty: (t) => rec.empties.push(t),
    fmtTime: () => '刚刚',
    closeDrawer: () => {},
    modal: async () => null,
    moveNote: () => {},
    toggleNotePin: () => {},
    pickCategoryForNote: () => {},
    ...extra,
  };
  return { ctx, rec };
}

/** 渲染链需要的最小 Library 面(少了任何一个,renderCategoryList/renderNoteList 都会抛)。 */
function renderableLib(extra = {}) {
  return {
    sortedCategories: () => [],
    categoryInfo: () => ({ data: { notes: [] } }),
    catPin: () => false,
    catCount: () => null,
    ...extra,
  };
}

/** 造一个只有「甲 / 乙」两个分类的 Library 桩。 */
function libStub({ jia, yi = [], appendResult = { ok: true }, withYi = true } = {}) {
  const calls = { load: [], appended: [], removed: [], counts: [] };
  const state = {
    甲: { data: { notes: jia.map((n, i) => ({ ...n, order: (i + 1) * 1000 })), trash: [] } },
  };
  if (withYi) state.乙 = { data: { notes: yi.map((n, i) => ({ ...n, order: (i + 1) * 1000 })), trash: [] } };
  const lib = {
    categoryInfo: (n) => state[n] || null,
    sortedCategories: () => Object.keys(state),
    catPin: () => false,
    catCount: (n) => (state[n]?.data ? state[n].data.notes.length : null),
    loadCategory: async (n) => { calls.load.push(n); return state[n]?.data; },
    appendNoteToCategory: async (n, note) => {
      calls.appended.push(n);
      if (appendResult.ok && state[n]) state[n].data.notes.push(note);
      return appendResult;
    },
    removeNoteFromCategory: async (n, id) => {
      calls.removed.push([n, id]);
      const notes = state[n]?.data?.notes;
      if (!notes) return { ok: true, missing: true };
      const idx = notes.findIndex((x) => x.id === id);
      if (idx < 0) return { ok: true, missing: true };
      notes.splice(idx, 1);
      return { ok: true, missing: false };
    },
    setCatCounts: async (pairs) => { calls.counts.push(pairs); return true; },
  };
  return { lib, calls, state };
}

/* ================= 功能一:分类改名 ================= */

test('★ renameCategory:没选分类时必须给出提示(旧写法静默 return → 用户以为功能不存在)', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();                 // activeCat 初值就是 null
    let modalCalled = 0;
    const { ctx, rec } = recorder(st, { dom: { byId }, modal: async () => { modalCalled += 1; return null; } });
    await renameCategory(ctx);
    assert.equal(modalCalled, 0, '没选分类时不该弹输入框');
    assert.equal(rec.toasts.length, 1, '★ 必须给一次反馈,否则用户判定「没有这个功能」');
    assert.equal(rec.toasts[0][1], 'warn', '提示是提醒级,不是错误级');
    assert.match(rec.toasts[0][0], /先选择一个/);
  });
});

test('★ renameCategoryByName:改「不是当前选中」的那个分类 —— 不能动 activeCat', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();
    st.set('activeCat', '乙');
    st.set('activeNoteId', 'k1');
    const renamed = [];
    let lastReadMigrated = null;
    st.set('lib', renderableLib({ renameCategory: async (o, n) => { renamed.push([o, n]); return n; } }));
    st.set('dirty', new Set(['甲', '乙']));
    const { ctx, rec } = recorder(st, {
      dom: { byId },
      modal: async () => '甲改',                                  // 用户输入的新名
      renameLastReadCat: (from, to) => { lastReadMigrated = [from, to]; },
    });
    st.set('tabs', { send: (m) => rec.sent.push(m) });

    await renameCategoryByName(ctx, '甲');

    assert.deepEqual(renamed, [['甲', '甲改']], '改的必须是被点的那一行,不是当前选中的那个');
    assert.equal(st.get('activeCat'), '乙', '★ 改别的分类时当前分类不能被挪走');
    assert.deepEqual(lastReadMigrated, ['甲', '甲改'], '本机阅读位置记录也要跟着换名');
    assert.equal(rec.sent.length, 1, '要通知其他标签页:分类清单变了');
    assert.ok(st.get('dirty').has('甲改') && !st.get('dirty').has('甲'),
      '未保存标记要搬到新名下(留在旧名上等于脱离保存队列)');
    assert.equal(rec.toasts.length, 1, '成功要给出反馈');
    assert.match(rec.toasts[0][0], /已重命名为「甲改」/);
  });
});

test('★ renameCategoryByName:改的是当前分类时 activeCat 与标题行都跟着走', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k1');
    st.set('lib', renderableLib({ renameCategory: async (o, n) => n }));
    st.set('tabs', { send: () => {} });
    const { ctx } = recorder(st, { dom: { byId }, modal: async () => '甲新' });

    await renameCategoryByName(ctx, '甲');

    assert.equal(st.get('activeCat'), '甲新', '当前分类改名后要指向新名字');
    assert.match(byId('activeCatName').textContent, /甲新/,
      '★ 标题行要显示新名 —— 旧实现在渲染后又手动覆盖一次,把「· N 篇」抹掉了');
  });
});

test('★ renameLastReadCat:只改 cat、noteId 原样;不匹配就不动', async () => {
  const ls = withLocalStorage();
  try {
    const { renameLastReadCat } = await import('../public/js/ui.js');
    assert.equal(renameLastReadCat('甲', '乙'), false, '没有记录 → false');
    ls.map.set('jmbiji.lastRead', JSON.stringify({ cat: '甲', noteId: 'k1' }));
    assert.equal(renameLastReadCat('丙', '丁'), false, '记录不属于这个分类 → 不动');
    assert.equal(JSON.parse(ls.map.get('jmbiji.lastRead')).cat, '甲');
    assert.equal(renameLastReadCat('甲', '乙'), true, '匹配 → 改写');
    assert.deepEqual(JSON.parse(ls.map.get('jmbiji.lastRead')), { cat: '乙', noteId: 'k1' },
      '★ noteId 必须原样保留(笔记没动,只是分类换了名字)');
    assert.equal(renameLastReadCat('乙', '乙'), false, '同名改名是空操作');
  } finally { ls.restore(); }
});

test('★ 分类行的重命名按钮:改的是它所在那一行(不是当前选中那个)', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();
    st.set('activeCat', '甲');                 // 当前选中的是甲
    const renamed = [];
    let asked = null;
    st.set('lib', renderableLib({
      sortedCategories: () => ['甲', '乙'],
      renameCategory: async (o, n) => { renamed.push([o, n]); return n; },
    }));
    st.set('tabs', { send: () => {} });
    const { ctx } = recorder(st, {
      dom: { byId },
      modal: async (o) => { asked = o.title; return '乙新'; },
    });

    renderCategoryList(ctx);
    const li = byId('catList').children[1];      // 第二行 = 乙
    const btns = li.children.find((c) => c.className === 'cat-btns');
    btns.children.find((b) => b.title === '重命名分类').fire('click');
    await new Promise((r) => setTimeout(r, 0));

    assert.match(asked, /「乙」/, '弹窗标题要指出改的是哪一行');
    assert.deepEqual(renamed, [['乙', '乙新']],
      '★ 点哪一行就改哪一行 —— 退化成「按当前选中改名」会改错分类');
  });
});

/* ================= 功能二:跨分类移动 ================= */

test('★ moveNoteToCategory:目标先落盘、源后删;篇数一次写两处', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k2');
    const { lib, calls, state } = libStub({ jia: [{ id: 'k1', title: '留下', content: 'a' }, { id: 'k2', title: '搬走', content: 'b' }] });
    st.set('lib', lib);
    const { ctx, rec } = recorder(st, { dom: { byId } });
    st.set('tabs', { send: (m) => rec.sent.push(m) });

    const ok = await moveNoteToCategory(ctx, 'k2', '乙');

    assert.equal(ok, true);
    assert.deepEqual(calls.appended, ['乙'], '先写的是**目标**分类');
    assert.equal(state['乙'].data.notes.length, 1, '目标里多了一篇');
    assert.equal(state['乙'].data.notes[0].id, 'k2');
    assert.deepEqual(state['甲'].data.notes.map((n) => n.id), ['k1'], '源里少了一篇');
    assert.deepEqual(calls.removed, [['甲', 'k2']], '★ 目标成功后必须立即把源落盘删除,不能只标脏等下一轮');
    assert.deepEqual(calls.counts, [{ 甲: 1, 乙: 1 }], '★ 两处篇数必须**一次**写完(拆两次就是两次网络往返)');
    assert.deepEqual(rec.sent, [{ type: 'cat-saved', name: '乙' }], '目标分类的云端版本变了 → 通知其他标签页');
    assert.equal(st.get('activeNoteId'), null, '搬走的正是当前在读的那篇 → 选中态要清掉');
    assert.match(rec.empties[0], /已移动到「乙」/, '阅读区要告诉用户它去哪了');
  });
});

test('★ moveNoteToCategory:目标写失败(冲突)→ 源一动不动,也不标脏', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k2');
    const { lib, calls, state } = libStub({
      jia: [{ id: 'k2', title: '搬走', content: 'b' }],
      appendResult: { conflict: true },
    });
    st.set('lib', lib);
    const { ctx, rec } = recorder(st, { dom: { byId } });

    const ok = await moveNoteToCategory(ctx, 'k2', '乙');

    assert.equal(ok, false, '目标没写成就不能算移动成功');
    assert.deepEqual(state['甲'].data.notes.map((n) => n.id), ['k2'],
      '★ 源分类必须纹丝不动 —— 这正是「先写目标」换来的安全性');
    assert.equal(rec.dirty.length, 0, '★ 失败就不该标记源分类待保存(那等于把源改成「已删」的样子)');
    assert.equal(calls.counts.length, 0, '没移动成功就不该动篇数');
    assert.equal(st.get('activeNoteId'), 'k2', '当前阅读的笔记不能被清掉');
    assert.equal(rec.toasts.length, 1, '必须如实报错');
    assert.equal(rec.toasts[0][1], 'error');
  });
});

test('★ moveNoteToCategory:并发第二次调用被忙态守卫挡住(否则会造出两份副本)', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k2');
    let resolveAppend;
    const gate = new Promise((r) => { resolveAppend = r; });
    const { lib, calls } = libStub({ jia: [{ id: 'k2', title: 'x', content: '' }] });
    lib.appendNoteToCategory = (n) => { calls.appended.push(n); return gate; };
    st.set('lib', lib);
    const { ctx } = recorder(st, { dom: { byId } });

    const first = moveNoteToCategory(ctx, 'k2', '乙');
    const second = await moveNoteToCategory(ctx, 'k2', '乙');
    assert.equal(second, false, '★ 网络往返期间的第二次点击必须被挡掉');
    resolveAppend({ ok: true });
    assert.equal(await first, true, '第一次照常完成');
    assert.deepEqual(calls.appended, ['乙'], '只追加了一次');
  });
});

test('★ pickCategoryForNote:只有一个分类时直接提示,不弹空窗', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();
    st.set('activeCat', '甲');
    const { lib } = libStub({ jia: [{ id: 'k1', title: 'a', content: '' }], withYi: false });
    st.set('lib', lib);
    let modalCalled = 0;
    const { ctx, rec } = recorder(st, { dom: { byId }, modal: async () => { modalCalled += 1; return null; } });

    await pickCategoryForNote(ctx, 'k1');
    assert.equal(modalCalled, 0, '没有可去的地方就不该弹窗');
    assert.equal(rec.toasts.length, 1);
    assert.match(rec.toasts[0][0], /只有一个分类/);
  });
});

test('★ pickCategoryForNote:列出其他分类(不含当前),点选后真的移动', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k1');
    const { lib, calls, state } = libStub({
      jia: [{ id: 'k1', title: '搬我', content: '' }],
      yi: [{ id: 'y1', title: '乙原有', content: '' }],
    });
    st.set('lib', lib);
    let pickedBody = null;
    const { ctx } = recorder(st, {
      dom: { byId },
      // 弹窗桩:真的执行 build(把按钮建出来),并让「关闭」resolve —— 模拟真实 <dialog>
      modal: (opts) => new Promise((resolve) => {
        const body = { children: [], appendChild(c) { this.children.push(c); return c; } };
        pickedBody = body;
        opts.build(body);
        byId('modal').close = () => resolve(null);
      }),
    });

    const p = pickCategoryForNote(ctx, 'k1');
    await Promise.resolve(); await Promise.resolve();   // 让 modal 桩跑到 build
    const list = pickedBody.children[0];
    assert.deepEqual(list.children.map((b) => b.textContent), ['乙'],
      '★ 清单里只该有「其他」分类 —— 当前分类不能出现(移到自己等于空操作)');
    list.children[0].fire('click');
    await p;

    assert.deepEqual(calls.appended, ['乙'], '点选后要真的把笔记写进目标分类');
    assert.deepEqual(state['甲'].data.notes.map((n) => n.id), [], '源的这篇要被移走');
    assert.equal(state['乙'].data.notes.length, 2, '目标分类多了一篇');
  });
});

test('★ renderNoteList:笔记行的操作按钮是 4 个且含「移动到其他分类」', async () => {
  await withDom(async (f, byId) => {
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('lib', {
      categoryInfo: () => ({ data: { notes: [{ id: 'k1', title: '一篇', content: '', order: 1000, updatedAt: 1, pin: false, attachments: [] }] } }),
    });
    const { ctx } = recorder(st, { dom: { byId } });
    renderNoteList(ctx);
    const li = byId('noteList').children[0];
    const btns = li.children.find((c) => c.className === 'note-btns');
    assert.ok(btns, '笔记行必须有 .note-btns 浮层');
    assert.deepEqual(btns.children.map((b) => b.title), ['上移', '下移', '置顶', '移动到其他分类'],
      '★ 顺序与分类列同构(排序三项在前,跨分类操作在后),数量必须与分类列一致');
    for (const b of btns.children) {
      assert.equal(b.attrs['aria-label'], b.title, `「${b.title}」按钮缺 aria-label`);
    }
  });
});

/* ================= 2026-09-29 下午审计补丁 ================= */

test('★ moveNoteToCategory:移动「正在编辑」的这篇前,必须先把编辑框未提交的修改收进内存', async () => {
  await withDom(async (f, byId) => {
    const { lib, state } = libStub({ jia: [{ id: 'k1', title: '旧标题', content: '旧内容' }] });
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k1');
    st.set('editing', true);
    st.set('lib', lib);
    let collected = 0;
    const { ctx } = recorder(st, {
      dom: { byId },
      // 模拟真实 collectEditChanges:把编辑框内容写进 note 对象
      collectEditChanges: () => {
        collected += 1;
        state.甲.data.notes.find((n) => n.id === 'k1').title = '编辑框里的新标题';
      },
    });

    const ok = await moveNoteToCategory(ctx, 'k1', '乙');

    assert.equal(ok, true);
    assert.equal(collected, 1, '★ 移动前必须先收集编辑框,否则未提交的字随移动丢失');
    assert.equal(state.乙.data.notes[0].title, '编辑框里的新标题',
      '★ 移动副本必须带着编辑框的最新内容,而不是上次收尾的旧版');
  });
});

test('★ moveNoteToCategory:编辑的是别的笔记时不收集(不惊动无关的编辑框)', async () => {
  await withDom(async (f, byId) => {
    const { lib } = libStub({ jia: [{ id: 'k1', title: 'a', content: '' }] });
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', '另一篇');
    st.set('editing', true);
    st.set('lib', lib);
    let collected = 0;
    const { ctx } = recorder(st, { dom: { byId }, collectEditChanges: () => { collected += 1; } });

    await moveNoteToCategory(ctx, 'k1', '乙');

    assert.equal(collected, 0, '编辑的不是这篇就别碰编辑框');
  });
});

test('★ deleteNote:编辑中删除,先把编辑框收进内存再入回收站(用户确认的是「眼前这份」)', async () => {
  await withDom(async (f, byId) => {
    const { lib, state } = libStub({ jia: [{ id: 'k1', title: '旧标题', content: 'c' }] });
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k1');
    st.set('editing', true);
    st.set('lib', lib);
    const { ctx } = recorder(st, {
      dom: { byId },
      modal: async () => true,   // 确认删除
      activeNoteData: () => state.甲.data.notes.find((n) => n.id === st.get('activeNoteId')),
      collectEditChanges: () => {
        state.甲.data.notes.find((n) => n.id === 'k1').title = '编辑框里的新标题';
      },
    });

    await deleteNote(ctx);

    assert.equal(state.甲.data.notes.length, 0, '源列表里删掉');
    assert.equal(state.甲.data.trash.length, 1, '进了回收站');
    assert.equal(state.甲.data.trash[0].title, '编辑框里的新标题',
      '★ 回收站里必须是编辑框的最新内容,而不是上次收尾的旧版');
  });
});

test('★ .cat-pick 必须有纵向间距规则(没有时弹层按钮零间距叠放成一整块)', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../public/css/style.css', import.meta.url), 'utf8');
  const rule = /\.cat-pick\s*\{[^}]*\}/.exec(css);
  assert.ok(rule, '.cat-pick 规则必须存在');
  assert.match(rule[0], /gap:\s*\d+px/, '★ 必须声明 gap(按钮间距)');
});

/* ============ 切换/删除时的编辑框收集(2026-09-29 下午二轮复审) ============ */
/* 结论先行:shell 的 input 接线做到了「逐键收集」,正常打字时内存永远是最新的,
 * 所以「编辑中切笔记/切分类」**不丢字** —— 此前「只在收尾时提交」的前提是错的。
 * 但该不变量此前依赖别处的接线细节,这里补结构护栏:切换前再收一道,与移动/
 * 删除前收集同一不变量「离开编辑态,字必须已进内存」。 */

test('★ openNote:编辑中逐键收集已同步,切换不丢字(真实 collect + 真实 input 接线)', async () => {
  await withDom(async (f, byId) => {
    const { lib, state } = libStub({
      jia: [
        { id: 'k1', title: '旧标题', content: '旧内容', attachments: [] },
        { id: 'k2', title: '第二篇', content: '', attachments: [] },
      ],
    });
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k1');
    st.set('editing', true);
    st.set('dirty', new Set());
    st.set('lib', lib);
    const { ctx } = recorder(st, {
      dom: { byId },
      activeNoteData: () => state.甲.data.notes.find((n) => n.id === st.get('activeNoteId')),
      collectEditChanges: () => collectEditChanges(ctx),   // 真实实现(shell 同款接法)
      markDirty: (n) => st.get('dirty').add(n),            // 真实语义:记进 store 的脏集合
    });
    // 复刻 shell.js 的逐键收集接线:input 事件 → collectEditChanges
    byId('editTitle').addEventListener('input', () => ctx.collectEditChanges());
    byId('editBody').addEventListener('input', () => ctx.collectEditChanges());

    // 模拟用户打字:改值 + input 事件(与真机一致的事件序)
    byId('editTitle').value = '打字中的新标题';
    byId('editBody').value = '打字中的新内容';
    byId('editTitle').fire('input');
    byId('editBody').fire('input');

    openNote(ctx, 'k2');   // 编辑中直接点另一篇笔记

    assert.equal(state.甲.data.notes[0].title, '打字中的新标题', '★ 打过的字必须已在内存(逐键收集)');
    assert.equal(state.甲.data.notes[0].content, '打字中的新内容');
    assert.ok(st.get('dirty').has('甲'), '收集要置脏,4 秒兜底保存才接得住');
    assert.equal(st.get('activeNoteId'), 'k2', '正常切换到目标笔记');
    assert.equal(st.get('editing'), false, '切换即离开编辑态');
  });
});

test('★ openNote:切换前必须把编辑框收进内存(结构护栏 —— 不依赖逐键收集接线)', async () => {
  await withDom(async (f, byId) => {
    const { lib, state } = libStub({
      jia: [
        { id: 'k1', title: '旧标题', content: '', attachments: [] },
        { id: 'k2', title: '二', content: '', attachments: [] },
      ],
    });
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k1');
    st.set('editing', true);
    st.set('dirty', new Set());
    st.set('lib', lib);
    const { ctx } = recorder(st, {
      dom: { byId },
      activeNoteData: () => state.甲.data.notes.find((n) => n.id === st.get('activeNoteId')),
      collectEditChanges: () => collectEditChanges(ctx),
      markDirty: (n) => st.get('dirty').add(n),
    });
    // 用户改了编辑框的值但 input 事件没有派发(程序化赋值等异常路径)——护栏必须兜住
    byId('editTitle').value = '只改了值没派事件';
    openNote(ctx, 'k2');
    assert.equal(state.甲.data.notes[0].title, '只改了值没派事件',
      '★ 切换前的收集必须把编辑框里的字带进内存');
  });
});

test('★ openCategory:切换分类前同样先收集编辑框(护栏必须赶在 activeCat 改写之前)', async () => {
  await withDom(async (f, byId) => {
    const { lib, state } = libStub({ jia: [{ id: 'k1', title: '旧标题', content: '', attachments: [] }] });
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k1');
    st.set('editing', true);
    st.set('dirty', new Set());
    st.set('lib', lib);
    const { ctx } = recorder(st, {
      dom: { byId },
      activeNoteData: () => state.甲.data.notes.find((n) => n.id === st.get('activeNoteId')),
      collectEditChanges: () => collectEditChanges(ctx),
      markDirty: (n) => st.get('dirty').add(n),
    });
    byId('editTitle').value = '跨分类切换前的新标题';
    await openCategory(ctx, '乙');
    assert.equal(state.甲.data.notes[0].title, '跨分类切换前的新标题',
      '★ 切分类前必须收集 —— 此时 collect 还靠旧 activeCat 定位那篇笔记');
    assert.equal(st.get('activeCat'), '乙', '正常切换到目标分类');
  });
});

test('★ deleteCategory:删除后 editing 必须复位(否则留下「编辑态恒真」的脏状态)', async () => {
  await withDom(async (f, byId) => {
    const { lib } = libStub({ jia: [{ id: 'k1', title: 'a', content: '', attachments: [] }] });
    lib.deleteCategory = async () => {};           // libStub 没有这个方法,补上
    const st = new Store();
    st.set('activeCat', '甲');
    st.set('activeNoteId', 'k1');
    st.set('editing', true);
    st.set('dirty', new Set());
    st.set('lib', lib);
    const { ctx } = recorder(st, { dom: { byId }, modal: async () => true });
    await deleteCategory(ctx);
    assert.equal(st.get('activeCat'), null, '分类已删,选中清空');
    assert.equal(st.get('editing'), false, '★ 编辑标志必须跟着复位');
  });
});

/* ============================================================
 * 库层:跨分类移动的「目标先写」那一步失败后的内存回滚
 *
 * 这是全应用唯一同时写两个分类文件的操作,追问的是同一件事:
 * **失败之后内存里有没有留下云端并不存在的假象**。
 * 上面的用例从 features/ 层用桩盯顺序;这里下到 Library 层,盯回滚**真的执行了**。
 * ============================================================ */

test('★ 库层 appendNoteToCategory:失败时必须回滚内存与快照引用(死分支会让孤儿引用留下)', async () => {
  /* 2026-10-12 全站审计:原写法先 `notes.length = before`,再读 `notes[before]` ——
   *   截断之后该下标恒为 undefined ⇒ 紧随其后那段「顺手截掉多出来的 snap 引用」
   *   **从来没有执行过**:代码声称做了防孤儿处理而实际没做,且没有任何迹象能看出来。
   *   这里直接盯住那条语句的**可观测结果**(快照引用数量),而不是盯它的写法。 */
  const lib = new Library({}, { categories: [] }, new Uint8Array(32), null);
  const cat = { data: { notes: [], trash: [] }, lastSeenEtag: 'e1' };
  lib.categories.set('甲', cat);
  lib.loadCategory = async () => cat.data;
  lib.saveCategory = async () => {
    // 复刻 saveCategory 的真实副作用:保存过程中会给这篇笔记留下一条快照引用
    cat.data.notes[0].snaps.push({ file: 'snap-1.md', ts: 1 });
    return { conflict: true };
  };
  const note = { id: 'n1', title: 't', content: 'c', createdAt: 1, updatedAt: 1, attachments: [], snaps: [] };
  const res = await lib.appendNoteToCategory('甲', note);

  assert.deepEqual(res, { conflict: true }, '冲突时原样把结果交给调用方');
  assert.equal(cat.data.notes.length, 0, '失败时必须回滚内存:界面不得留下云端并不存在的笔记');
  assert.equal(note.snaps.length, 0,
    '★ 失败时「截掉多出来的 snap 引用」必须真的执行 —— 先截断再读会恒取到 undefined,该分支等于不存在');
});

test('库层 appendNoteToCategory:成功时不得动快照,且笔记与快照都在', async () => {
  // 正对照:证明上面那条不是「一律把 snaps 清空」也能通过
  const lib = new Library({}, { categories: [] }, new Uint8Array(32), null);
  const cat = { data: { notes: [], trash: [] }, lastSeenEtag: 'e1' };
  lib.categories.set('甲', cat);
  lib.loadCategory = async () => cat.data;
  lib.saveCategory = async () => {
    cat.data.notes[0].snaps.push({ file: 'snap-1.md', ts: 1 });
    return { ok: true };
  };
  const note = { id: 'n1', title: 't', content: 'c', createdAt: 1, updatedAt: 1, attachments: [], snaps: [] };
  const res = await lib.appendNoteToCategory('甲', note);

  assert.deepEqual(res, { ok: true });
  assert.equal(cat.data.notes.length, 1, '成功时笔记必须留在内存里');
  assert.equal(note.snaps.length, 1, '成功时快照引用不得被截掉(截掉 = 版本历史凭空消失)');
});

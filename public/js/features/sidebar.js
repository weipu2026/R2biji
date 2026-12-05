/* ============================================================
 * feature: 左侧栏(分类列表 + 笔记列表)
 * ------------------------------------------------------------
 * 从 ui.js 的「左侧:分类」「左侧:笔记列表」两个区块原样迁出。
 *
 * ★ 与 note.js 互为依赖,靠 ctx 解开循环:
 *   sidebar → note : openCategory 的「新建笔记」引导按钮要 addNote;
 *                    openNote 要 renderReadView;
 *                    renderNoteList 的按钮要 moveNote / toggleNotePin
 *   note    → sidebar : 几乎每个操作后都要 renderNoteList / activeNoteData
 *   两个模块**都不 import 对方** —— 由 ui.js 在 ctx 里把两边接起来。
 *   一旦谁 import 了谁,加载顺序就未定义(tests/features.test.mjs 会红)。
 *
 * 依赖(经 ctx 注入):
 *   - dom.byId(id)         取元素
 *   - icons                描边图标表
 *   - toast / modal        通知与对话框
 *   - store                会话态(lib / activeCat / activeNoteId / editing / dirty / tabs)
 *   - addNote()            新建笔记(note.js)
 *   - renderReadView()     重绘阅读视图(note.js)
 *   - moveNote(id,dir)     笔记上移/下移(note.js)
 *   - toggleNotePin(id)    笔记置顶开关(note.js)
 *   - pickCategoryForNote(id)  选目标分类的弹窗(note.js,跨分类移动)
 *   - renameLastReadCat(from,to) 本机阅读位置记录跟着改名(ui.js)
 *   - showEmpty(...)       空状态区
 *   - closeDrawer()        移动端收起抽屉
 *   - format               { sortNotes }(也可以直接 import)
 * ============================================================ */
import * as F from '../format.js';

/** 列表项统一可点:键盘可达(Tab 聚焦 + Enter/空格触发),而非只认鼠标 click。
 *  ⚠️ 角色语义:侧栏列表是单选场景,用 listbox/option(而非 button/列表项各设
 *  role="button")保住「列表, N 项」的读屏播报。
 *  ⚠️ 这里**不设** aria-selected —— 选中态是列表渲染器的职责(渲染循环里
 *  按 active 与否设值),在此无条件设 false 会把渲染循环先设好的 true 覆盖掉
 *  (2026-09-27 修复探针实测踩到:active 类在、aria-selected 却是 false)。
 *  实际「按下」走 Enter/空格监听。(2026-09-27 审计 P3-5) */
export function clickable(el, fn) {
  el.tabIndex = 0;
  el.setAttribute('role', 'option');
  el.addEventListener('click', fn);
  el.addEventListener('keydown', (e) => {
    // ★ 只认「事件源就是本行」的按键:行内的按钮(上移/下移/置顶)有自己的 click,
    //   若在这里无条件 fn(),键盘用户按 Enter 会既按不动按钮、又把分类/笔记切走
    //   (2026-09-28 审计 P1:真机实测当前打开分类被改)。按钮的激活交给浏览器默认行为。
    if (e.target !== el) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(e); }
  });
}

/**
 * 整表重建后把键盘焦点还回去(2026-09-29 审计 P3)。
 *
 * 上移 / 下移 / 置顶 / 切笔记都会**整表重建**列表 —— 不还焦点的话,键盘用户按一次回车,
 * 焦点就掉回 body,想连按两次「下移」得重新 Tab 一路找回来(视觉上像「按钮只灵一次」)。
 *
 * 键存的是**语义标识**(cat-up:名字 / note:noteId),不是行号 —— 移动后行号变了、标识不变。
 * ⚠️ 两个函数都按「DOM 替身 / 老浏览器可能缺方法」写:缺方法就静默不动,
 *    绝不能让一个无障碍增强把渲染链打断(离线替身 FakeNode 就没有 contains)。
 */
function captureFocusKey(ul) {
  const a = document.activeElement;
  if (!a || typeof ul.contains !== 'function' || !ul.contains(a)) return null;
  return a.dataset?.focusKey || null;
}
function restoreFocusKey(ul, key) {
  if (!key) return;
  const el = typeof ul.querySelector === 'function' ? ul.querySelector(`[data-focus-key="${key}"]`) : null;
  if (el && typeof el.focus === 'function') el.focus();
}

export function renderCategoryList(ctx) {
  const S = ctx.store;
  const $ = (id) => ctx.dom.byId(id);
  const ul = $('catList');
  // 必须在清空**之前**取:清空那一刻焦点就掉回 body 了
  const keepFocus = captureFocusKey(ul);
  ul.textContent = '';
  ul.setAttribute('role', 'listbox');
  ul.setAttribute('aria-label', '分类列表');
  const lib = S.get('lib');
  // 锁屏/切库的极短竞态里会渲染到「lib 已置 null」的瞬间(store.js:releaseSession)。
  // 此前直接 lib.listCategories() 会抛 TypeError 打断整条渲染链
  // (2026-09-27 审计 P2)。空手画个空列表即可,下一拍 boot 会重画。
  if (!lib) return;
  // 视觉顺序单一来源:置顶优先 → 手动 order → 名称兜底(与「上移/下移」同源)
  const names = lib.sortedCategories();
  const activeCat = S.get('activeCat');
  for (const name of names) {
    const info = lib.categoryInfo(name);
    const pinned = lib.catPin(name);
    const li = document.createElement('li');
    li.className = 'cat-item' + (name === activeCat ? ' active' : '');
    li.classList.toggle('pinned', pinned);
    li.dataset.focusKey = `cat:${name}`;
    if (info?.conflict) li.classList.add('warn');
    if (info?.error) li.classList.add('broken');
    // 选中态同步到可访问名:读屏器由此知道「当前打开的是哪个分类」
    li.setAttribute('aria-selected', name === activeCat ? 'true' : 'false');

    const label = document.createElement('span');
    label.className = 'cat-name';
    label.textContent = name;
    label.title = info?.conflict ? '疑似同步冲突副本,请核对内容后处理'
      : info?.error ? `无法解密:${info.error}`
        // 瞬时失败(网络/5xx)只作提示,不标 broken —— 它下次会自己重试好(2026-09-29 P2-7)
        : info?.transient ? `上次读取失败:${info.transient}(点开可重试)` : name;
    li.appendChild(label);

    /* 笔记篇数徽章:规模一眼可见,不用逐个点开数。
     * 值是本地缓存的(catMeta.count),冷启动时可能还不知道 —— 此时整块不渲染,
     * 而不是先画一个 0 再跳成真实数(闪烁比没有更糟)。 */
    const count = lib.catCount(name);
    if (count !== null) {
      const cnt = document.createElement('span');
      cnt.className = 'cat-count';
      cnt.textContent = String(count);
      cnt.title = `${count} 篇笔记`;
      li.appendChild(cnt);
    }

    /* 状态告警(⚠ 冲突 / ⛔ 无法解密):同样是 SVG 图标 + 定宽槽位,
     * 与图钉槽位同款做法 —— 名字多长都不会把告警符推到不同位置,
     * 也不会因为告警符从无到有而让标题宽度跳动。
     * 语义进 aria-label,读屏用户不再只听到一个裸字符。 */
    const warnSlot = document.createElement('span');
    warnSlot.className = 'warn-slot';
    if (info?.conflict || info?.error) {
      warnSlot.classList.add(info.error ? 'blocked' : 'warn');
      warnSlot.innerHTML = info.error ? ctx.icons.blocked : ctx.icons.warn;
      warnSlot.setAttribute('aria-label', info.error ? `无法解密:${info.error}` : '疑似同步冲突');
      warnSlot.title = label.title;
    }
    li.appendChild(warnSlot);

    /* 置顶图钉挂在标题之后:正文列从左对齐,不再被图标推右。
     * 空槽位也占位,悬停浮层出现/消失时标题宽度纹丝不动 */
    const slot = document.createElement('span');
    slot.className = 'pin-slot';
    if (pinned) {
      const mark = document.createElement('span');
      mark.className = 'pin-mark';
      mark.innerHTML = ctx.icons.pin;
      slot.appendChild(mark);
    }
    li.appendChild(slot);

    const btns = document.createElement('div');
    btns.className = 'cat-btns';
    /* 上移/下移:顺序写 vault.json(catMeta.order),因此每次点击都有网络往返。
     * 写完再重绘(不做乐观 UI)—— 端点与跨置顶分区时静默,与笔记的 moveNote 同规矩。 */
    const move = async (dir) => {
      try {
        const moved = await lib.moveCat(name, dir);
        // 无条件重绘:冲突(412)时 lib 已把 vault 视图刷成最新,这一次重绘就能把
        // 真实顺序画出来(而不是停在一个已经过期的界面上)
        renderCategoryList(ctx);
        // 成功了才广播:别的标签页的顺序/置顶视图跟着失效(2026-09-28 审计 P2)
        if (moved) ctx.store.get('tabs')?.send({ type: 'cats-changed' });
      } catch (err) {
        ctx.toast(`移动分类失败:${err.message}`, 'error');
      }
    };
    const upBtn = document.createElement('button');
    upBtn.className = 'icon-btn';
    upBtn.title = '上移';
    upBtn.setAttribute('aria-label', '上移'); // svg 带 aria-hidden,title 不作可访问名
    upBtn.innerHTML = ctx.icons.up;
    upBtn.dataset.focusKey = `cat-up:${name}`;
    upBtn.addEventListener('click', (e) => { e.stopPropagation(); move(-1); });
    const downBtn = document.createElement('button');
    downBtn.className = 'icon-btn';
    downBtn.title = '下移';
    downBtn.setAttribute('aria-label', '下移');
    downBtn.innerHTML = ctx.icons.down;
    downBtn.dataset.focusKey = `cat-down:${name}`;
    downBtn.addEventListener('click', (e) => { e.stopPropagation(); move(1); });
    const pinBtn = document.createElement('button');
    pinBtn.className = 'icon-btn';
    pinBtn.title = pinned ? '取消置顶' : '置顶';
    // svg 图标带 aria-hidden="true",title 又不算可访问名 → 必须显式给 aria-label,
    // 否则读屏器只播报「按钮」(2026-09-27 审计 P3-4)
    pinBtn.setAttribute('aria-label', pinBtn.title);
    pinBtn.dataset.focusKey = `cat-pin:${name}`;
    pinBtn.innerHTML = ctx.icons.pin;
    pinBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await lib.setCatPin(name, !pinned);
        ctx.store.get('tabs')?.send({ type: 'cats-changed' }); // 别的标签页的置顶视图跟着失效
        ctx.toast(pinned ? `已取消置顶「${name}」` : `已置顶「${name}」`);
      } catch (err) {
        ctx.toast(`置顶失败:${err.message}`, 'error');
      }
      renderCategoryList(ctx);
    });
    /* 分类行内的重命名入口:与侧栏头部那支铅笔是「两个入口、同一实现」
     * (按名字改,所以点哪一行就改哪一行)。只放在头部时用户找不到它 ——
     * 那正是「缺少改名功能」这个反馈的真实来源(2026-09-29)。
     * ⚠️ 按钮数必须与笔记列保持一致(都是 4 个):.pin-slot 的净空是按
     *    「两列按钮数相同」推出来的,单侧变宽会让两列的图钉槽位错位。 */
    const renameBtn = document.createElement('button');
    renameBtn.className = 'icon-btn';
    renameBtn.title = '重命名分类';
    renameBtn.setAttribute('aria-label', renameBtn.title);
    renameBtn.dataset.focusKey = `cat-rename:${name}`;
    renameBtn.innerHTML = ctx.icons.pencil;
    renameBtn.addEventListener('click', (e) => { e.stopPropagation(); renameCategoryByName(ctx, name); });
    btns.append(upBtn, downBtn, pinBtn, renameBtn);   // 顺序与笔记列一致
    li.appendChild(btns);

    clickable(li, () => openCategory(ctx, name));
    ul.appendChild(li);
  }
  if (!names.length) {
    const li = document.createElement('li');
    li.className = 'cat-item none';
    li.textContent = '暂无分类,点上方 + 新建';
    ul.appendChild(li);
  }
  restoreFocusKey(ul, keepFocus);
}

/** 打开分类的序号守卫:慢请求后到不得覆盖用户后选的分类。
 *  ★ 与 search.js 的 searchSeq 同款做法 —— 这类竞态句柄只服务本模块,不进 store。 */
let catOpenSeq = 0;

/** 打开分类并选中该读的那篇。
 *  @returns {Promise<boolean>} 是否**真的**打开了。失败(含慢请求后到被放弃、
 *   会话已销毁)一律返回 false 且不渲染 —— 调用方必须看这个返回值再决定要不要报喜,
 *   否则重载失败时会和 openCategory 自己那条红 toast 叠成自相矛盾的两句
 *   (2026-10-17 审计 P1:await 不等于校验)。 */
export async function openCategory(ctx, name) {
  const S = ctx.store;
  const seq = ++catOpenSeq;
  try {
    await S.get('lib').loadCategory(name);
  } catch (e) {
    if (seq !== catOpenSeq) return false; // 期间用户已换分类,这个失败不必再弹
    ctx.toast(`分类「${name}」无法打开:${e.message}`, 'error');
    renderCategoryList(ctx);
    return false;
  }
  if (seq !== catOpenSeq) return false; // 慢的分类请求后到:放弃,别覆盖用户新选的分类
  /* 点分类默认读列表最顶端那篇(2026-09-28 用户要求:省掉「再点一次笔记」这步)。
   * 顺序必须用 F.sortNotes —— 与侧栏渲染同源,视觉第一行就是第一篇。
   * 例外:重载**当前**分类(冲突回云端 / 多标签页同步)时,原选中的笔记还在
   * 就保持不动 —— 那两种场景用户正读着它,拽到顶端等于把人踢走。 */
  /* 切分类前收集编辑框(同 openNote:逐键收集已在,这道是结构护栏;必须赶在
   * activeCat/activeNoteId 改写之前 —— collect 靠它们定位「正在编辑的那篇」)。 */
  if (S.get('editing')) { try { ctx.collectEditChanges?.(); } catch { /* 按内存现状切换 */ } }
  /* ★ await 之后必须**重新取 lib 并复核存活**(2026-10-17 审计 P2):
   *   loadCategory 是在捕获到的旧实例上跑的,锁定之后它也能正常 resolve;
   *   而这里重新 S.get('lib') 拿到的可能已是 null(锁屏已销毁会话)→ 抛 TypeError。
   *   最重的一条路径:解锁流程 restoreReading → openCategory,异常冒泡到
   *   doUnlock 的 catch,在**锁屏上**写一条「打开失败:Cannot read properties of null」。 */
  const lib = S.get('lib');
  if (!lib || seq !== catOpenSeq) return false;
  const catInfo = lib.categoryInfo(name);
  const notes = catInfo?.data ? F.sortNotes(catInfo.data.notes) : [];
  const prevId = S.get('activeNoteId');
  const openId = notes.some((n) => n.id === prevId) ? prevId : (notes[0]?.id ?? null);
  S.patch({ activeCat: name, activeNoteId: openId, editing: false });
  ctx.dom.byId('activeCatName').textContent = name;
  renderCategoryList(ctx);
  renderNoteList(ctx);
  scrollActiveNoteIntoView(ctx); // 打开分类会选中第一篇 —— 列表若停在别处,把它带回来
  ctx.closeDrawer(); // 移动端:选完分类收起抽屉,把屏幕还给内容
  if (openId) {
    ctx.renderReadView();
  } else {
    /* 真正空分类才落空状态,并顺手给「新建笔记」引导 */
    ctx.showEmpty(`「${name}」暂无笔记`, { label: '新建笔记', fn: () => ctx.addNote() });
  }
  return true;
}

export async function addCategory(ctx) {
  const name = await ctx.modal({ type: 'prompt', title: '新建分类', label: '分类名,如:秘钥 / 攻略' });
  if (name == null) return;
  try {
    const created = await ctx.store.get('lib').createCategory(name);
    ctx.store.get('tabs')?.send({ type: 'cats-changed' });
    await openCategory(ctx, created);
  } catch (e) {
    ctx.toast(e.message, 'error');
  }
}

/**
 * 重命名指定分类(按名字,不依赖当前选中)。
 * 侧栏头部的铅笔按钮与分类行内的铅笔按钮共用它 —— 后者点的是**任意一行**,
 * 若直接复用「按当前选中改名」的入口就会改错分类。
 */
export async function renameCategoryByName(ctx, name) {
  const S = ctx.store;
  if (!name) return;
  const raw = await ctx.modal({
    type: 'prompt',
    title: `重命名分类「${name}」`,
    value: name,
    text: '改名只换文件名,笔记内容零改动、零重加密传输',
  });
  if (raw == null || raw === name) return;
  try {
    const created = await S.get('lib').renameCategory(name, raw);
    // 未保存的改动跟着搬到新名字:重命名只是换键名,本地这份改过的数据
    // 仍是最新内容;脏标记留在旧名上等于让它脱离保存队列(静默丢失)。
    // 代数一并搬迁 —— 重命名不改变内容新旧,saveAll 的窗口期判定要延续。
    S.moveDirty(name, created);
    // 本机的「上次读到哪」记的是分类名,不跟着换名就会在下次进应用时失效
    // (降级不崩,但阅读位置丢成「第一个分类」)。
    ctx.renameLastReadCat?.(name, created);
    S.get('tabs')?.send({ type: 'cats-changed' });
    const wasActive = S.get('activeCat') === name;
    if (wasActive) S.set('activeCat', created);
    renderCategoryList(ctx);
    // 标题栏(activeCatName)由 renderNoteList 统一维护 —— 它写的是「名字 · N 篇」,
    // 这里再手动覆盖一次只会把篇数抹掉(直到下次重绘才回来)。
    renderNoteList(ctx);
    ctx.toast(`已重命名为「${created}」`);
  } catch (e) {
    ctx.toast(e.message, 'error');
  }
}

export async function renameCategory(ctx) {
  const activeCat = ctx.store.get('activeCat');
  if (!activeCat) {
    // 从前的写法是静默 return —— 点了没有任何反馈,用户会判定「根本没有改名功能」
    // (2026-09-29 用户反馈「缺少分类改名」,功能其实早就在)。与同文件的 deleteCategory 对齐。
    ctx.toast('先选择一个要改名的分类', 'warn');
    return;
  }
  await renameCategoryByName(ctx, activeCat);
}

export async function deleteCategory(ctx) {
  const S = ctx.store;
  const activeCat = S.get('activeCat');
  if (!activeCat) {
    ctx.toast('先选择一个要删除的分类', 'warn');
    return;
  }
  const yes = await ctx.modal({
    type: 'confirm', danger: true,
    title: `删除分类「${activeCat}」`,
    text: '分类文件将从服务器删除。删除前会先把当前版本写入服务器备份(每分类保留最近 10 份);'
      + '如果备份写入失败,删除会被取消,不会出现「删了却没备份」。引用的图片不会自动删,可稍后手动「清理未引用图片」。',
  });
  if (!yes) return;
  try {
    const lib = S.get('lib');
    if (!lib) return;
    await lib.deleteCategory(activeCat);
    if (!S.get('lib')) return; // 删除期间被锁屏:会话已销毁,别再碰 S.lib
    S.clearDirty(activeCat);
    S.get('lib').discardDraft?.(activeCat);
    S.get('tabs')?.send({ type: 'cats-changed' });
    // 删掉「正在编辑」所在的分类时,编辑视图随 showEmpty 一起消失,editing 必须
    // 一并复位 —— 否则留下「编辑态恒真」的脏状态(moveNoteSelection 被它拦住、
    // collectEditChanges 找不到笔记,后续行为难以推理)。
    S.patch({ activeCat: null, activeNoteId: null, editing: false });
    renderCategoryList(ctx);
    renderNoteList(ctx);
    ctx.dom.byId('activeCatName').textContent = '未选择分类';
    ctx.showEmpty('从左侧选择一个分类', null, 'sparkle', '点左上角的菜单按钮打开分类列表');
    ctx.toast('分类已删除(旧版本已自动备份到服务器)');
  } catch (e) {
    ctx.toast(e.message, 'error');
  }
}

/**
 * 服务器备份:列出当前分类的备份,选一份恢复。
 * 此前 backup/ 只写不读 —— 用户被告知「旧版已备份」,却没有任何入口拿回来。
 */
export async function openBackups(ctx) {
  const S = ctx.store;
  const name = S.get('activeCat');
  if (!name) {
    ctx.toast('先选择一个分类,再查看它的历史备份', 'warn');
    return;
  }
  let list;
  try {
    list = await S.get('lib').listBackups(name);
  } catch (e) {
    ctx.toast(`读取备份清单失败:${e?.message || e}`, 'error');
    return;
  }
  if (!list.length) {
    ctx.toast('这个分类在服务器上还没有备份(首次覆盖时才会产生)', 'warn');
    return;
  }
  const picked = await ctx.modal({
    type: 'custom',
    title: `「${name}」的服务器备份(${list.length} 份)`,
    build(body, { choose }) {
      const tip = document.createElement('p');
      tip.className = 'modal-text';
      tip.textContent = '备份在服务器上是加密的,只在本机解密。恢复会用所选版本覆盖当前分类;'
        + '服务器会先把「当前版本」再备份一次,备份失败则中止。';
      body.appendChild(tip);
      const ul = document.createElement('ul');
      ul.className = 'backup-list';
      for (const b of list) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.className = 'btn ghost tiny block';
        const kb = Math.max(1, Math.round((b.size || 0) / 1024));
        btn.textContent = `${ctx.fmtTime(b.uploaded)} · ${kb} KB`;
        btn.addEventListener('click', () => choose(b.file));
        li.appendChild(btn);
        ul.appendChild(li);
      }
      body.appendChild(ul);
    },
  });
  if (!picked || !S.get('lib')) return;
  const yes = await ctx.modal({
    type: 'confirm', danger: true,
    title: '恢复这份备份?',
    text: `将用所选版本覆盖「${name}」的当前内容。当前版本会先被服务器备份,恢复后仍可退回。`,
    okLabel: '恢复',
  });
  if (!yes || !S.get('lib')) return;
  try {
    const r = await S.get('lib').restoreBackup(name, picked);
    if (!S.get('lib')) return;
    if (r?.conflict) {
      ctx.toast('云端刚被其他设备修改,本次恢复未执行;请刷新后再试', 'error');
      return;
    }
    S.get('tabs')?.send({ type: 'cat-saved', name });
    if (S.get('activeCat') === name) await openCategory(ctx, name);
    if (!S.get('lib')) return;
    renderCategoryList(ctx);
    ctx.toast(`「${name}」已恢复到所选备份;恢复前的版本也已备份`);
  } catch (e) {
    ctx.toast(`恢复失败:${e?.message || e}`, 'error');
  }
}

/**
 * 备份中心:列出 backup/ 下所有分类目录(含已删除 / 改名前的旧名)。
 * 这是「删除时承诺已备份,删完却找不到入口」的补齐:入口不能依赖 activeCat,
 * 否则分类一旦从分类清单消失,旧备份就永远不可达。
 */
export async function openBackupCenter(ctx) {
  const S = ctx.store;
  const lib = S.get('lib');
  if (!lib) return;
  let groups;
  try {
    groups = await lib.listBackupGroups();
  } catch (e) {
    ctx.toast(`读取备份中心失败:${e?.message || e}`, 'error');
    return;
  }
  if (!groups.length) {
    ctx.toast('服务器上还没有分类备份;首次覆盖/删除/改名时才会产生', 'warn');
    return;
  }
  const picked = await ctx.modal({
    type: 'custom',
    title: `备份中心(${groups.length} 个分类)`,
    text: '这些是服务器上保留的分类历史版本,含已删除或改名前的旧目录。'
      + '恢复只会新建分类,不会覆盖现有分类。',
    build(body, { choose }) {
      const ul = document.createElement('ul');
      ul.className = 'backup-list';
      for (const g of groups) {
        const li = document.createElement('li');
        li.className = 'trash-row';
        const info = document.createElement('div');
        info.className = 'trash-info';
        const title = document.createElement('div');
        title.className = 'trash-title';
        title.textContent = g.name;
        const meta = document.createElement('div');
        meta.className = 'trash-meta';
        const current = !!S.get('lib')?.categoryInfo(g.name);
        meta.textContent = `${g.count} 份 · 最近 ${ctx.fmtTime(g.latest)}`
          + (current ? ' · 当前分类' : ' · 已删除 / 改名前的旧名');
        info.append(title, meta);
        const btn = document.createElement('button');
        btn.className = 'btn ghost small';
        btn.textContent = '查看备份';
        btn.addEventListener('click', () => choose(g.name));
        li.append(info, btn);
        ul.appendChild(li);
      }
      body.appendChild(ul);
    },
  });
  if (!picked || !S.get('lib')) return;

  let list;
  try {
    list = await S.get('lib').listBackups(picked);
  } catch (e) {
    ctx.toast(`读取「${picked}」的备份清单失败:${e?.message || e}`, 'error');
    return;
  }
  if (!list.length) {
    ctx.toast(`「${picked}」的备份已被轮换掉,请刷新备份中心`, 'warn');
    return;
  }
  const file = await ctx.modal({
    type: 'custom',
    title: `「${picked}」的服务器备份(${list.length} 份)`,
    text: '恢复会新建一个分类;原备份不会被删除,可以反复恢复。',
    build(body, { choose }) {
      const ul = document.createElement('ul');
      ul.className = 'backup-list';
      for (const b of list) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.className = 'btn ghost tiny block';
        const kb = Math.max(1, Math.round((b.size || 0) / 1024));
        btn.textContent = `${ctx.fmtTime(b.uploaded)} · ${kb} KB`;
        btn.addEventListener('click', () => choose(b.file));
        li.appendChild(btn);
        ul.appendChild(li);
      }
      body.appendChild(ul);
    },
  });
  if (!file || !S.get('lib')) return;

  const current = S.get('lib')?.categoryInfo(picked);
  const target = await ctx.modal({
    type: 'prompt',
    title: '恢复为新分类',
    label: '新分类名',
    value: current ? `${picked}-恢复` : picked,
    text: '只新建分类,不覆盖现有内容。名字与现有分类重复时会拒绝。',
  });
  if (target == null || !S.get('lib')) return;
  try {
    const name = await S.get('lib').restoreCategoryFromBackup(picked, file, target);
    if (!S.get('lib')) return;
    S.get('tabs')?.send({ type: 'cats-changed' });
    renderCategoryList(ctx);
    await openCategory(ctx, name);
    if (!S.get('lib')) return;
    ctx.toast(`已从「${picked}」的备份恢复为新分类「${name}」`);
  } catch (e) {
    ctx.toast(`恢复分类失败:${e?.message || e}`, 'error');
  }
}

/* ================= 全库视图(全部 / 最近 / 收藏 + 标签) ================= */

/**
 * 跨分类浏览。刻意不改变侧栏当前分类,只弹一个可筛选的列表:
 * 直接复用 loadAllCategories 的既有缓存,不引入服务端索引;标签与收藏都
 * 存在笔记对象里(随分类密文加密),服务器看不到。
 */
export async function openAllNotes(ctx, opts = {}) {
  const S = ctx.store;
  const lib = S.get('lib');
  if (!lib) return;
  const trigger = ctx.dom.byId('btnAllNotes');
  if (trigger) { trigger.disabled = true; trigger.setAttribute('aria-busy', 'true'); }
  try {
    await lib.loadAllCategories();
  } catch (e) {
    ctx.toast(`读取全库失败:${e?.message || e}`, 'error');
    return;
  } finally {
    if (trigger) {
      trigger.disabled = false;
      if (typeof trigger.removeAttribute === 'function') trigger.removeAttribute('aria-busy');
    }
  }
  if (S.get('lib') !== lib) return; // await 期间被锁定,别再弹窗

  const catNames = [...lib.categories.keys()].sort((a, b) => a.localeCompare(b, 'zh'));
  const entries = [];
  for (const cat of catNames) {
    const info = lib.categoryInfo(cat);
    const notes = F.sortNotes(info?.data?.notes || []);
    for (const note of notes) entries.push({ cat, note });
  }
  if (!entries.length) {
    ctx.toast('还没有笔记,先在某个分类里写一篇');
    return;
  }
  const allTags = [...new Set(entries.flatMap((e) => F.parseTags(e.note.tags)))]
    .sort((a, b) => a.localeCompare(b, 'zh'));

  const state = { tab: 'all', tag: opts.tag || null };
  const picked = await ctx.modal({
    type: 'custom',
    title: `全部笔记(${entries.length} 篇)`,
    build(body, { choose }) {
      const tabs = document.createElement('div');
      tabs.className = 'all-tabs';
      tabs.setAttribute('role', 'tablist');
      const tagBar = document.createElement('div');
      tagBar.className = 'all-tagbar';
      const list = document.createElement('div');
      list.className = 'all-notes-list';
      body.append(tabs, tagBar, list);

      const tabBtn = (key, label) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'all-tab';
        b.dataset.tab = key;
        b.textContent = label;
        b.setAttribute('role', 'tab');
        b.addEventListener('click', () => { state.tab = key; render(); });
        tabs.appendChild(b);
      };
      tabBtn('all', '全部');
      tabBtn('recent', '最近');
      tabBtn('fav', '收藏');

      const tagBtn = (tag, label) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'tag-chip';
        b.textContent = label;
        b.dataset.tag = tag ?? '';
        b.addEventListener('click', () => { state.tag = tag; render(); });
        tagBar.appendChild(b);
      };
      if (allTags.length) {
        tagBtn(null, '全部标签');
        for (const tag of allTags) tagBtn(tag, `#${tag}`);
      } else {
        tagBar.hidden = true;
      }

      const visible = () => {
        let rows = entries;
        if (state.tag) rows = rows.filter((e) => F.parseTags(e.note.tags).includes(state.tag));
        if (state.tab === 'fav') rows = rows.filter((e) => e.note.fav === true);
        if (state.tab === 'recent') {
          rows = [...rows].sort((a, b) => (b.note.updatedAt || 0) - (a.note.updatedAt || 0)).slice(0, 40);
        }
        return rows;
      };

      const render = () => {
        for (const b of tabs.querySelectorAll('.all-tab')) {
          const on = b.dataset.tab === state.tab;
          b.classList.toggle('active', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        }
        for (const b of tagBar.querySelectorAll('.tag-chip')) {
          const on = state.tag ? b.dataset.tag === state.tag : !b.dataset.tag;
          b.classList.toggle('active', on);
        }
        list.textContent = '';
        const rows = visible();
        if (!rows.length) {
          const empty = document.createElement('p');
          empty.className = 'modal-text';
          empty.textContent = state.tag ? `没有带「${state.tag}」标签的笔记` : '这一栏还没有笔记';
          list.appendChild(empty);
          return;
        }
        let lastCat = null;
        for (const e of rows) {
          // 「全部」按分类分组;最近/收藏是平铺的,不插分类小标题
          if (state.tab === 'all' && e.cat !== lastCat) {
            lastCat = e.cat;
            const h = document.createElement('div');
            h.className = 'all-cat-head';
            h.textContent = e.cat;
            list.appendChild(h);
          }
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'all-note-row';
          const title = document.createElement('span');
          title.className = 'all-note-title';
          title.textContent = (e.note.fav ? '★ ' : '') + (e.note.title || '无标题');
          const meta = document.createElement('span');
          meta.className = 'all-note-meta';
          const tags = F.parseTags(e.note.tags);
          meta.textContent = `${e.cat} · ${ctx.fmtTime(e.note.updatedAt)}`
            + (tags.length ? ` · ${tags.map((t) => `#${t}`).join(' ')}` : '');
          row.append(title, meta);
          row.addEventListener('click', () => choose({ cat: e.cat, id: e.note.id }));
          list.appendChild(row);
        }
      };
      render();
    },
  });
  if (!picked || S.get('lib') !== lib) return;
  const opened = await openCategory(ctx, picked.cat);
  if (opened) ctx.openNote(picked.id);
}

/* ================= 笔记列表 ================= */

export function activeNoteData(ctx) {
  const S = ctx.store;
  const activeCat = S.get('activeCat');
  if (!activeCat) return null;
  const cat = S.get('lib')?.categoryInfo(activeCat);
  if (!cat?.data) return null;
  return cat.data.notes.find((n) => n.id === S.get('activeNoteId')) || null;
}

export function renderNoteList(ctx) {
  const S = ctx.store;
  const $ = (id) => ctx.dom.byId(id);
  const ul = $('noteList');
  const keepFocus = captureFocusKey(ul);
  ul.textContent = '';
  ul.setAttribute('role', 'listbox');
  ul.setAttribute('aria-label', '笔记列表');
  const activeCat = S.get('activeCat');
  const lib = S.get('lib');
  // 同 renderCategoryList:lib 为 null(锁屏竞态)时不要解引用,清一下标题即可
  if (!lib) { $('activeCatName').textContent = '未选择分类'; return; }
  const cat = activeCat && lib.categoryInfo(activeCat);
  if (!cat?.data) { $('activeCatName').textContent = activeCat || '未选择分类'; return; }

  /* ⚠️ 必须走 F.sortNotes,不能直接用 cat.data.notes 的存储顺序。
   *   两者只在「天然有序」时才恰好一致 —— 一旦用户点过「上移/下移」,
   *   变化的只是各项的 order 值,数组本身仍是插入序 → 界面会纹丝不动,
   *   要等下次从密文重载(顺序才按 order 重建)才看见效果。
   *   2026-09-27 反向探针实测:store 里 order 已正确互换(2000/1000),
   *   而列表渲染顺序不变 —— 就是这行漏掉排序导致的。
   *   与下方 moveNoteSelection(:334)保持同源,视觉第几行就是第几个。 */
  const notes = F.sortNotes(cat.data.notes);
  const activeNoteId = S.get('activeNoteId');
  // 侧栏标题带上篇数:规模一眼可见,不用点进去数
  $('activeCatName').textContent = `${activeCat} · ${notes.length} 篇`;
  for (const note of notes) {
    const li = document.createElement('li');
    li.className = 'note-item' + (note.id === activeNoteId ? ' active' : '');
    li.classList.toggle('pinned', note.pin === true);
    li.setAttribute('aria-selected', note.id === activeNoteId ? 'true' : 'false');
    li.dataset.focusKey = `note:${note.id}`;

    const main = document.createElement('div');
    main.className = 'note-main';

    const title = document.createElement('div');
    title.className = 'note-title';
    title.textContent = note.title || '无标题';
    // 单行清单不展开内容,悬停用原生气泡兜底给出时间与正文概要
    // (摘要走 F.notePreview:同一份「折叠空白取前 60 字符」的语义,但有界扫描 ——
    //  旧写法对每篇正文整段跑正则,100 篇 ×20KB 每次重画都要扫 2MB)
    li.title = `${ctx.fmtTime(note.updatedAt)} · ${F.notePreview(note.content) || '(空)'}`;
    main.appendChild(title);

    /* 图钉在标题之后 + 定宽槽位:多条置顶的图标落在同一条竖线上,
     * 且不侵占标题起点(与分类列左对齐) */
    const slot = document.createElement('span');
    slot.className = 'pin-slot';
    if (note.pin === true) {
      const mark = document.createElement('span');
      mark.className = 'pin-mark';
      mark.innerHTML = ctx.icons.pin;
      slot.appendChild(mark);
    }
    main.appendChild(slot);
    li.appendChild(main);

    const btns = document.createElement('div');
    btns.className = 'note-btns';
    const upBtn = document.createElement('button');
    upBtn.className = 'icon-btn';
    upBtn.title = '上移';
    upBtn.setAttribute('aria-label', '上移'); // svg 带 aria-hidden,title 不作可访问名
    upBtn.innerHTML = ctx.icons.up;
    upBtn.dataset.focusKey = `note-up:${note.id}`;
    upBtn.addEventListener('click', (e) => { e.stopPropagation(); ctx.moveNote(note.id, -1); });
    const downBtn = document.createElement('button');
    downBtn.className = 'icon-btn';
    downBtn.title = '下移';
    downBtn.setAttribute('aria-label', '下移');
    downBtn.innerHTML = ctx.icons.down;
    downBtn.dataset.focusKey = `note-down:${note.id}`;
    downBtn.addEventListener('click', (e) => { e.stopPropagation(); ctx.moveNote(note.id, 1); });
    const pinBtn = document.createElement('button');
    pinBtn.className = 'icon-btn';
    pinBtn.title = note.pin ? '取消置顶' : '置顶';
    pinBtn.setAttribute('aria-label', pinBtn.title);
    pinBtn.dataset.focusKey = `note-pin:${note.id}`;
    pinBtn.innerHTML = ctx.icons.pin;
    pinBtn.addEventListener('click', (e) => { e.stopPropagation(); ctx.toggleNotePin(note.id); });
    /* 跨分类移动:唯一会把笔记搬**出**当前列表的操作,所以排在排序类按钮之后
     * (既有三颗的位置不动,不打断肌肉记忆)。按钮数必须与分类列一致(都是 4 个),
     * 否则两列的图钉槽位会错位 —— 净空是按「两列按钮数相同」推出来的。 */
    const moveBtn = document.createElement('button');
    moveBtn.className = 'icon-btn';
    moveBtn.title = '移动到其他分类';
    moveBtn.setAttribute('aria-label', moveBtn.title);
    moveBtn.dataset.focusKey = `note-move:${note.id}`;
    moveBtn.innerHTML = ctx.icons.moveTo;
    moveBtn.addEventListener('click', (e) => { e.stopPropagation(); ctx.pickCategoryForNote(note.id); });
    btns.append(upBtn, downBtn, pinBtn, moveBtn);
    li.appendChild(btns);

    clickable(li, () => openNote(ctx, note.id));
    ul.appendChild(li);
  }
  if (!notes.length) {
    const li = document.createElement('li');
    li.className = 'note-item none';
    li.textContent = '暂无笔记';
    ul.appendChild(li);
  }
  restoreFocusKey(ul, keepFocus);
}

/** 把当前选中的笔记行滚进视野。
 *  ★ 2026-10-11:此前只有 J/K 翻篇会滚(见 moveNoteSelection),而「新建笔记 / 搜索跳转 /
 *    点侧栏」都不滚 —— 新建笔记的 order 恒为「末位 +1000」(format.js 升序),于是它落在
 *    列表最底,而侧栏停在原处:用户写完一篇,侧栏里根本看不见刚建的那条(高亮在屏幕外)。
 *    凡改变 activeNoteId 的入口都该滚一次,统一收在这里。 */
function scrollActiveNoteIntoView(ctx) {
  const ul = ctx.dom.byId('noteList');
  if (!ul || typeof ul.querySelector !== 'function') return;
  const li = ul.querySelector('.note-item.active');
  if (li && typeof li.scrollIntoView === 'function') li.scrollIntoView({ block: 'nearest' });
}

export function openNote(ctx, noteId) {
  const S = ctx.store;
  ctx.closeDrawer(); // 移动端:选完笔记收起抽屉
  /* 切走前把编辑框收进内存:正常情况下逐键收集(shell 的 input 接线)早已同步,
   * 这道是**结构护栏** —— 不变量「离开编辑态,字必须已进内存」不该依赖别处的
   * 接线细节。收集必须赶在 activeNoteId 改写之前,否则 collect 找不到那篇笔记。 */
  if (S.get('editing')) { try { ctx.collectEditChanges?.(); } catch { /* 按内存现状切换 */ } }
  S.patch({ activeNoteId: noteId, editing: false });
  renderNoteList(ctx);
  scrollActiveNoteIntoView(ctx);
  ctx.renderReadView();
}

/**
 * 按 J / K 切换上一条 / 下一条笔记。
 * @param {number} delta +1 下一条,-1 上一条
 * @returns {boolean} 是否真的移动了(没移动就返回 false,让调用方别 preventDefault)
 *
 * 几条刻意的取舍:
 *   · 顺序用 F.sortNotes —— 与侧栏渲染同源,视觉第几行就是第几个。
 *   · 不跨分类、到头即停:越界时静默返回 false。连续按住 J 到末尾不会弹一堆提示。
 *   · 只在读态生效:编辑态下 J/K 就是普通字符,必须让它们落进 textarea。
 *   · 焦点在输入类元素里一律不接管,否则搜索框里打 j 会跳笔记。
 */
export function moveNoteSelection(ctx, delta) {
  const S = ctx.store;
  const activeCat = S.get('activeCat');
  if (!activeCat || S.get('editing')) return false;
  if (!ctx.dom.byId('searchPanel').hidden) return false;
  const focus = document.activeElement;
  if (focus && (focus.isContentEditable
      || /^(INPUT|TEXTAREA|SELECT)$/.test(focus.tagName))) return false;
  const cat = S.get('lib')?.categoryInfo(activeCat);
  if (!cat?.data) return false;
  const notes = F.sortNotes(cat.data.notes);
  if (!notes.length) return false;
  const cur = notes.findIndex((n) => n.id === S.get('activeNoteId'));
  // 当前没选中(= -1)时:下一条给第一项、上一条给最后一项
  const next = cur < 0 ? (delta > 0 ? 0 : notes.length - 1) : cur + delta;
  if (next < 0 || next >= notes.length) return false;
  if (next === cur) return false;
  openNote(ctx, notes[next].id);
  // 键盘走得比眼快 —— 滚动已由 openNote 里的 scrollActiveNoteIntoView 统一负责,不再重复
  return true;
}

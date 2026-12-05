/* ============================================================
 * feature: 笔记(阅读视图 / 编辑视图 / 增删排序 / 附件)
 * ------------------------------------------------------------
 * 从 ui.js 的「阅读视图」「编辑视图」「笔记增删排序」三个区块原样迁出。
 *
 * ★ 与 sidebar.js 互为依赖,靠 ctx 解开循环:
 *   本模块用 sidebar 的 activeNoteData / renderNoteList / openNote;
 *   sidebar 用本模块的 addNote / renderReadView / moveNote / toggleNotePin。
 *   两边都**不 import 对方** —— 由 ui.js 在 ctx 里接起来。
 *
 * ★ 原地改对象的契约(store 的已知边界,改动前必读):
 *   笔记的标题/正文/附件都是**原地改** cat.data.notes[i] 的属性,不走 store.set,
 *   因此不会触发订阅通知。这是刻意的:名单里每条笔记都要整体换新对象的话,
 *   每次敲键都要重建整个数组。代价是「谁改了笔记」必须自己负责在改完后
 *   调 ctx.markDirty(cat) + 重绘,这个模块里每一处改动后都跟着这两步。
 *
 * 依赖(经 ctx 注入):
 *   - dom.byId(id) / icons / toast / modal
 *   - store                会话态(lib / activeCat / activeNoteId / editing / objectUrls)
 *   - activeNoteData()     取当前笔记对象(sidebar.js)
 *   - renderNoteList()     重绘笔记列表(sidebar.js)
 *   - openNote(id)         打开某条笔记(sidebar.js)
 *   - markDirty(name)      标记分类有未保存改动
 *   - saveAll()            「完成」时立刻上传
 *   - copyText / showEmpty / fmtTime
 *   - orderBetween / sortNotes 来自 format.js(纯函数,直接 import)
 * ============================================================ */
import * as F from '../format.js';

/* ================= 阅读视图 ================= */

/* 上一次渲染的是哪一篇 —— 只用来判断「该不该把阅读面滚回顶部」。
 * 模块级持有:阅读面全场只有一块,状态天然全局。 */
let lastReadNoteId = null;

/* ================= 触屏上下滑动翻篇 ================= */

/** 触发翻篇的最小纵向位移(px)。太小会把手指抖动当成翻篇。 */
export const SWIPE_MIN_PX = 56;

/**
 * 把一次滑动手势翻译成「翻到哪一篇」——纯函数,便于确定性单测。
 * @param {{dx:number, dy:number, atTop:boolean, atBottom:boolean}} g
 *        dx/dy = 手指位移(手指向上为负);atTop/atBottom = **手势开始时**阅读面是否已贴边。
 * @returns {number} 0 = 不翻篇;1 = 下一篇;-1 = 上一篇
 *
 * 三条刻意的取舍:
 *   · 只认「**手势开始时**就已经贴边」的回弹式滑动。中段起手向上划只是正常阅读滚动,
 *     抢过来翻篇会让长笔记读不下去 —— 手机阅读器通行做法是「划到底、再划一下才翻页」。
 *     用起始态而非结束态:滚动带惯性,结束时 scrollTop 还在变化,判定会飘。
 *   · 纵向位移必须大于横向 —— 手机上斜着划很常见,不能把普通滚动/选中误判成翻篇。
 *   · 内容短到不需要滚动时 atTop 与 atBottom 同时为真 → 两个方向都能翻篇,
 *     这正是「短笔记靠滑动切换」的预期行为。
 */
export function readSwipeIntent({ dx, dy, atTop, atBottom }) {
  if (Math.abs(dy) < SWIPE_MIN_PX) return 0;
  if (Math.abs(dx) > Math.abs(dy)) return 0;
  if (dy < 0) return atBottom ? 1 : 0;   // 上划(手指向上):已到底 → 下一篇
  return atTop ? -1 : 0;                 // 下划(手指向下):已到顶 → 上一篇
}

/**
 * 当前文本选区的字符数。无 DOM 环境(纯 Node 单测)恒为 0。
 * 手机端「长按选字 / 拖选区手柄」与「上下滑动翻篇」抬起的都是同一种触摸事件,
 * 只有它能区分两者 —— 详见 bindReadSwipe 的 touchend。
 */
function selectionLength() {
  const g = typeof window !== 'undefined' ? window : null;
  if (!g || typeof g.getSelection !== 'function') return 0;
  const sel = g.getSelection();
  return sel ? String(sel).length : 0;
}

/**
 * 在阅读面绑定触屏上下滑动翻篇。**启动时调一次**即可 ——
 * 它跟着 DOM 节点活,不跟渲染走(每次 renderReadView 都绑会叠加监听,
 * 一次滑动翻好几篇)。
 *
 * 除了翻篇,它还负责**不抢**一种同样会抬起触摸的操作:手机上长按选字 / 拖着
 * 选区手柄扩展选区。这两件事的手指位移与翻篇手势长得一模一样,只有一个判据能
 * 区分 —— 手势期间「选区的有无或长度变了没有」。
 * @param {object} ctx
 */
export function bindReadSwipe(ctx) {
  const view = ctx.dom.byId('readView');
  if (!view || typeof view.addEventListener !== 'function') return;
  /** 手势起点 + **起点时刻**的贴边状态与选区长度;null = 当前没有进行中的手势。 */
  let start = null;
  /** 本轮手势期间选区**变化过**没有 —— 由 selectionchange 直接置位,手势开始时清掉。
   *  为什么不能只在 touchend 读一次:某些移动浏览器在抬起的那一刻,系统选择控件会
   *  先清掉/重建选区(拖手柄时尤其明显),此刻读到的长度可能正好是 0 —— 于是
   *  「用户在选字」被判成「用户在翻篇」,缺陷照旧。selectionchange 是这件事的**直接
   *  信号**,发生在手势过程中,不依赖抬起瞬间的状态。两条判据都留:拿不到 document
   *  的环境(如纯 Node 单测)注册不了监听,那时快照那条仍在兜底。 */
  let selChanged = false;
  const doc = view.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (doc && typeof doc.addEventListener === 'function') {
    // 启动时绑一次、不解绑:本函数全场只调一次,监听跟着页面活
    doc.addEventListener('selectionchange', () => { if (start) selChanged = true; });
  }
  const edges = () => {
    const max = view.scrollHeight - view.clientHeight;
    // 内容短到滚不动时 max ≈ 0:此时两端同时成立,两个方向都能翻篇
    return { atTop: view.scrollTop <= 0, atBottom: max <= 1 || view.scrollTop >= max - 1 };
  };
  view.addEventListener('touchstart', (e) => {
    start = null;
    selChanged = false;
    // 多指(捏合缩放)不接管;编辑态兜底(readView 那时本就隐藏)
    if (e.touches.length !== 1 || ctx.store.get('editing')) return;
    const t = e.touches[0];
    start = { x: t.clientX, y: t.clientY, ...edges(), selLen: selectionLength() };
  }, { passive: true });
  view.addEventListener('touchend', (e) => {
    if (!start) return;
    const from = start;
    start = null;
    const t = e.changedTouches && e.changedTouches[0];
    if (!t) return;
    /* 手势期间选区的有无/长度变了 → 用户在选字(长按选词、拖手柄扩展选区),
     * 这不是翻篇手势,必须让给系统;否则会在选到一半时把用户翻到别的笔记去。
     * 判据用「**变化**」而不是「当前有选区」:后者会让页面上残留的旧选区
     * 永久挡住翻篇 —— 用户选完字没点空白取消,就再也划不动了。
     * 无 DOM 环境(纯 Node 单测)两条都不成立,不受影响。 */
    const nowSel = selectionLength();
    if (selChanged || (nowSel > 0 && nowSel !== from.selLen)) return;
    const delta = readSwipeIntent({
      dx: t.clientX - from.x, dy: t.clientY - from.y, atTop: from.atTop, atBottom: from.atBottom,
    });
    // 越界(已是本分类第一/最后一篇)静默 —— 与 J/K 的既有取舍同源,连续划不会弹一串提示
    if (delta) ctx.moveNoteSelection(delta);
  }, { passive: true });
  // 系统手势/来电打断时作废这次手势,避免把半截位移当成翻篇
  view.addEventListener('touchcancel', () => { start = null; }, { passive: true });
}

export function renderReadView(ctx) {
  const $ = (id) => ctx.dom.byId(id);
  const note = ctx.activeNoteData();
  if (!note) { ctx.showEmpty('从左侧选择一条笔记', null, 'sparkle', '点左上角的菜单按钮打开笔记列表'); lastReadNoteId = null; return; }
  $('emptyState').hidden = true;
  $('editView').hidden = true;
  const view = $('readView');
  view.hidden = false;
  /* 换笔记就把阅读面滚回顶部。滚动容器是 #readView(overflow-y:auto),而本函数
   * 只重填 #readBody,容器自身的 scrollTop 会原样留着 → 从长文中段去点分类/点笔记,
   * 会直接落在新笔记的中间(新文更短时还会被夹到底部)。
   * ★ 同一篇的重绘**保持位置**:编辑完成、冲突取云端版、多标签页同步都属于这类,
   *   那时用户正读着这一篇,拽回顶部才是打扰(与 sidebar.openCategory 的例外同源)。
   * (2026-09-28:通栏阅读上线后暴露 —— 旧流程点分类必经 showEmpty,
   *  那条路径会 hidden 掉 #readView、滚动盒重建而顺带归零。)*/
  if (lastReadNoteId !== note.id) {
    view.scrollTop = 0;
    lastReadNoteId = note.id;
  }

  $('readTitle').textContent = note.title || '无标题';
  $('readMeta').textContent = `更新于 ${ctx.fmtTime(note.updatedAt)}${note.attachments.length ? ` · ${note.attachments.length} 个附件` : ''}`;
  const fav = $('btnFav');
  if (fav) {
    fav.textContent = note.fav ? '已收藏' : '收藏';
    if (typeof fav.setAttribute === 'function') {
      fav.setAttribute('aria-pressed', note.fav ? 'true' : 'false');
    }
  }
  renderReadTags(ctx, note);

  const body = $('readBody');
  body.textContent = '';
  const md = ctx.renderMarkdown(note.content);
  for (const blk of md.querySelectorAll('.blk')) {
    const btn = document.createElement('button');
    btn.className = 'blk-copy';
    btn.innerHTML = ctx.icons.copy;
    btn.title = '复制本段';
    btn.addEventListener('click', () => ctx.copyText(blk.dataset.copy || blk.textContent, btn));
    blk.appendChild(btn);
  }
  body.appendChild(md);
  if (!note.content.trim()) {
    const hint = document.createElement('p');
    hint.className = 'read-empty';
    hint.textContent = '(空笔记,点「编辑」写点东西)';
    body.appendChild(hint);
  }

  renderReadAttachments(ctx, note);
}

function renderReadTags(ctx, note) {
  const box = ctx.dom.byId('readTags');
  if (!box) return;
  box.textContent = '';
  const tags = F.parseTags(note.tags);
  box.hidden = tags.length === 0;
  for (const tag of tags) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-chip';
    chip.textContent = `#${tag}`;
    chip.title = `在全库中筛选「${tag}」`;
    chip.addEventListener('click', () => ctx.openAllNotes({ tag }));
    box.appendChild(chip);
  }
}

/** 收藏 / 取消收藏:只改笔记对象里的一个布尔值,随分类一起加密保存。 */
export function toggleFav(ctx) {
  const note = ctx.activeNoteData();
  if (!note) return;
  note.fav = !note.fav;
  ctx.markDirty(ctx.store.get('activeCat'));
  ctx.renderReadView(ctx);
  ctx.toast(note.fav ? '已收藏' : '已取消收藏');
}

function renderReadAttachments(ctx, note) {
  const box = ctx.dom.byId('readAtts');
  box.textContent = '';
  if (!note.attachments.length) return;
  const head = document.createElement('div');
  head.className = 'atts-head';
  head.textContent = '附件';
  box.appendChild(head);
  for (const att of note.attachments) {
    const isImg = isImageName(att.name);
    const chip = document.createElement('button');
    chip.className = 'att-chip';
    chip.innerHTML = (isImg ? ctx.icons.image : ctx.icons.file) + '<span class="att-name"></span>';
    chip.querySelector('.att-name').textContent = att.name;
    chip.title = isImg ? '点击解密并显示(可放大)' : '点击解密并下载';
    chip.addEventListener('click', () => {
      if (isImg) toggleAttachmentImage(ctx, att, chip);
      else downloadAttachment(ctx, att);
    });
    box.appendChild(chip);
  }
}

/** 是否**确定**离线。
 *  只在 navigator.onLine === false 时才认:onLine 为 true、或环境里根本没有
 *  navigator(Node 单测)一律按在线处理 —— 否则会把网络抖动 / 服务异常误报成「离线」。 */
function isOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** 解密中的附件:防双击竞态重复贴图。模块级持有(只服务本模块)。 */
const attLoading = new Set();

async function toggleAttachmentImage(ctx, att, chip) {
  const S = ctx.store;
  const existing = S.get('objectUrls').get(att.file);
  const next = chip.nextElementSibling;
  if (next && next.classList.contains('att-img')) { next.remove(); return; }
  if (attLoading.has(att.file)) return;
  attLoading.add(att.file);
  try {
    let url = existing;
    if (!url) {
      const bytes = await S.get('lib').readAttachment(att.file);
      url = URL.createObjectURL(new Blob([bytes], { type: guessMime(att.name) }));
      S.get('objectUrls').set(att.file, url);
    }
    const wrap = document.createElement('div');
    wrap.className = 'att-img';
    const img = document.createElement('img');
    img.src = url;
    img.alt = att.name;
    // 点图进灯箱:原位那张被 max-height:420px 压着,放大才能看清细节
    img.title = '点击放大查看原图';
    img.addEventListener('click', () => openLightbox(ctx, att, url));
    wrap.appendChild(img);
    const dl = document.createElement('a');
    dl.href = url; dl.download = att.name; dl.textContent = '下载';
    dl.className = 'att-dl';
    wrap.appendChild(dl);
    chip.after(wrap);
  } catch (e) {
    ctx.toast(F.offlineBlobMessage(isOffline(),
      '离线状态:附件需要联网(正文可正常阅读)',
      `附件解密失败:${e.message}`), 'error');
  } finally {
    attLoading.delete(att.file);
  }
}

/** 附件图片灯箱:点图放大看原尺寸。
 *  ★ 2026-10-11:此前点 chip 只在原位插一张 max-height:420px 的图 —— 长图 / 证件 / 截图
 *    会被压成一条,细节根本看不清,也没有任何放大手段(只能缩整页)。复用全应用共用的
 *    <dialog>,大图落在 top layer 里,占满可视区。
 *  用 custom 弹窗(只带一个「关闭」按钮):不借 confirm/prompt 的语义,免得 Esc 与按钮
 *  落定值互相干扰。 */
async function openLightbox(ctx, att, url) {
  await ctx.modal({
    type: 'custom',
    title: att.name,
    build: (body) => {
      const wrap = document.createElement('div');
      wrap.className = 'lightbox';
      const img = document.createElement('img');
      img.src = url;
      img.alt = att.name;
      wrap.appendChild(img);
      const dl = document.createElement('a');
      dl.href = url; dl.download = att.name; dl.textContent = '下载原图';
      dl.className = 'att-dl';
      wrap.appendChild(dl);
      body.appendChild(wrap);
    },
  });
}

/** 附件是不是图片**只看扩展名**(零内容解析)—— 由它决定「点开是预览还是下载」与 chip 图标。
 *  ★ 2026-10-11 审计 P3:此前这里另存一份 IMAGE_EXT 集合,与 guessMime 的图片段构成
 *    「同一语义两处实现」(当时两份一致,但改一处忘另一处就会错配:判成图片却拿到
 *    octet-stream 去贴 <img>,或判成非图片却带 image/* 去下载)。现收敛为**单一来源**:
 *    以 guessMime 的 EXT→MIME 表为准,凡 MIME 以 image/ 开头即为图片。 */
function isImageName(name) {
  return guessMime(String(name)).startsWith('image/');
}

/** 非图片附件:解密后直接下载。
 *  ★ 2026-10-11 起附件不再限图片(见 index.html 的 #attInput)—— PDF / 压缩包 / 文本
 *    这类浏览器没有内建渲染的,贴出来只会是坏图,所以走下载。复用 #objectUrls 缓存,不重复解密。 */
async function downloadAttachment(ctx, att) {
  const S = ctx.store;
  const map = S.get('objectUrls');
  /* ★ 2026-10-11 审计 P2:此前无并发守卫 —— 解密大附件有延迟、下载路径又没有任何忙态
   *   反馈,用户「点了没反应再点一次」就会:两次 map.get 都是 undefined → 两次
   *   readAttachment + 两次 createObjectURL;而第二次 map.set 覆盖第一次,于是**第一个
   *   url 不在 map 里了**,releaseSession 的 revoke(遍历 map)扫不到它 → 泄漏到页面卸载。
   *   复用与 toggleAttachmentImage **同一个** attLoading 集合,把同一附件的两条路径串行化。 */
  if (attLoading.has(att.file)) return;
  attLoading.add(att.file);
  try {
    let url = map.get(att.file);
    if (!url) {
      const bytes = await S.get('lib').readAttachment(att.file);
      url = URL.createObjectURL(new Blob([bytes], { type: guessMime(att.name) }));
      map.set(att.file, url);
    }
    ctx.downloadUrl(url, att.name);
    ctx.toast(`已下载「${att.name}」`);
  } catch (e) {
    // 密文坏了 / 被外部改过 → 永久类错误,重试无用,如实说解密失败;
    // 但**断网**是另一回事:/api/blob 不在 SW 离线白名单 → 必须点明「要联网」,
    // 否则用户会以为附件本身坏了
    ctx.toast(F.offlineBlobMessage(isOffline(),
      '离线状态:附件需要联网(正文可正常阅读)',
      `附件解密失败:${e.message}`), 'error');
  } finally {
    attLoading.delete(att.file);
  }
}

function guessMime(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif', ico: 'image/x-icon',
    pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
    json: 'application/json', zip: 'application/zip',
  }[ext] || 'application/octet-stream';
}

export async function copyWholeNote(ctx) {
  const note = ctx.activeNoteData();
  if (!note) return;
  ctx.copyText(`${note.title}\n\n${note.content}`, ctx.dom.byId('btnCopyAll'));
}

/* ================= 编辑视图 ================= */

/** 编辑器实时字数:不含空白字符(中英文统一按字符数,Markdown 语法符也算在内
 * —— 用户看到的就是自己敲的每一个字符,口径最不意外)。打字热路径上只改一段
 * textContent,不做任何布局级操作。 */
function updateEditCount(ctx) {
  const ta = ctx.dom.byId('editBody');
  const el = ctx.dom.byId('editCount');
  if (!ta || !el) return;
  el.textContent = `${String(ta.value).replace(/\s/g, '').length} 字`;
}

export function enterEditMode(ctx) {
  const S = ctx.store;
  const $ = (id) => ctx.dom.byId(id);
  const note = ctx.activeNoteData();
  if (!note) return;
  S.set('editing', true);
  $('readView').hidden = true;
  $('emptyState').hidden = true;
  $('editView').hidden = false;
  $('editTitle').value = note.title;
  $('editTags').value = F.parseTags(note.tags).join(' ');
  $('editBody').value = note.content;
  updateEditCount(ctx);
  renderEditAttachments(ctx, note);
  $('editTitle').focus();
}

export function collectEditChanges(ctx) {
  const S = ctx.store;
  const $ = (id) => ctx.dom.byId(id);
  const note = ctx.activeNoteData();
  if (!note) return;
  const title = $('editTitle').value.trim() || '无标题';
  const content = $('editBody').value;
  const tags = F.parseTags($('editTags').value);
  const tagsChanged = !F.tagsEqual(tags, F.parseTags(note.tags));
  if (title !== note.title || content !== note.content || tagsChanged) {
    note.title = title;
    note.content = content;
    note.tags = tags;
    note.updatedAt = Date.now();
    ctx.markDirty(S.get('activeCat'));
  }
  updateEditCount(ctx);
  /* ⚠️ 这里**不再**重画附件区(2026-10-12 全站审计·性能):本函数挂在 input 上、
   *   每一个按键都会跑一次,而它只改标题与正文 —— 附件列表在这条路径上不会变。
   *   旧写法逐键清空并重建全部附件 chip(含重新绑监听),附件多时打字明显发涩。
   *   附件真正变化的三处各自负责重画:enterEditMode(进编辑态)、
   *   renderEditAttachments 内的删除按钮、addAttachments(入库成功)。 */
}

export function exitEditMode(ctx) {
  const S = ctx.store;
  collectEditChanges(ctx);
  ctx.saveAll(); // 「完成」即收尾:立刻上传,别让顶部挂着「有未保存更改」等 4 秒兜底
  S.set('editing', false);
  renderReadView(ctx);
  ctx.renderNoteList();
}

export function renderEditAttachments(ctx, note) {
  const S = ctx.store;
  const box = ctx.dom.byId('editAtts');
  box.textContent = '';
  if (!note.attachments.length) return;
  for (const [i, att] of note.attachments.entries()) {
    const chip = document.createElement('span');
    chip.className = 'att-chip editable';
    chip.innerHTML = (isImageName(att.name) ? ctx.icons.image : ctx.icons.file) + '<span class="att-name"></span>';
    chip.querySelector('.att-name').textContent = att.name;
    const del = document.createElement('button');
    del.className = 'att-del';
    del.textContent = '×';
    del.title = '从本笔记移除(文件保留,可稍后清理)';
    del.addEventListener('click', () => {
      note.attachments.splice(i, 1);
      note.updatedAt = Date.now();
      ctx.markDirty(S.get('activeCat'));
      renderEditAttachments(ctx, note);
    });
    chip.appendChild(del);
    box.appendChild(chip);
  }
}

export async function addAttachments(ctx, files) {
  const S = ctx.store;
  const lib = S.get('lib');
  if (!lib) return;
  const activeCat = S.get('activeCat');
  const cat = lib.categoryInfo(activeCat);
  const note = ctx.activeNoteData();
  if (!cat || !note) return;
  const added = [];
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { file: blobName } = await lib.addAttachment(bytes, file.name);
      if (S.get('lib') !== lib) return; // 锁屏/换库:已上传的 blob 留给清理,绝不再碰旧会话
      added.push({ file: blobName, name: file.name });
    } catch (e) {
      ctx.toast(F.offlineBlobMessage(isOffline(),
        '离线状态:添加附件需要联网',
        `「${file.name}」入库失败:${e.message}`), 'error');
    }
  }
  if (!added.length) return;
  if (S.get('lib') !== lib) return;
  // 上传途中可能收到另一标签页的 cat-saved → cat.data 被整体换掉(置 null 或换新
  // 对象),对旧引用直接解引用曾在这里 TypeError、已入库附件引用悬空。
  // 改为把已入库的附件合并进最新数据对象:
  if (cat.data) {
    const live = cat.data.notes.find((n) => n.id === note.id);
    if (live) {
      const have = new Set(live.attachments.map((a) => a.file));
      for (const a of added) {
        if (have.has(a.file)) continue;
        have.add(a.file);
        live.attachments.push(a);
      }
      live.updatedAt = Date.now();
      ctx.markDirty(activeCat);
      // 只在「同一分类 + 同一篇 + 仍在编辑」时重画;用户已切走时不能把旧附件
      // chip 画到当前编辑区(chip 的删除回调还指向旧 note)。
      if (S.get('activeCat') === activeCat
        && S.get('activeNoteId') === note.id
        && S.get('editing')) {
        renderEditAttachments(ctx, live);
      } else {
        ctx.toast(`附件已添加到原笔记「${note.title || '无标题'}」`, 'warn');
      }
      return;
    }
  }
  ctx.toast('附件已入库,但该分类刚被其他标签页更新;重新打开分类后再查看', 'warn');
}

/* ================= 笔记增删排序 ================= */

let addingNote = false;

export async function addNote(ctx) {
  const S = ctx.store;
  if (addingNote) return; // 双击会造出两条「无标题」:忙态守卫
  const lib = S.get('lib');
  if (!lib) return;
  const activeCat = S.get('activeCat');
  if (!activeCat) { ctx.toast('先选择一个分类', 'warn'); return; }
  addingNote = true;
  try {
    const cat = lib.categoryInfo(activeCat);
    if (!cat) return;
    await lib.loadCategory(activeCat);
    if (S.get('lib') !== lib) return;
    if (S.get('activeCat') !== activeCat) {
      // 加载期间用户切了分类:不要在旧分类里偷偷造一篇,也不要把它标到新分类上
      ctx.toast('分类已切换,未新建笔记;请在新分类里重试', 'warn');
      return;
    }
    if (!cat.data) return; // 加载失败已在下面提示,这里别再解引用
    const sorted = F.sortNotes(cat.data.notes);
    const note = {
      id: `n${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
      title: '无标题',
      content: '',
      order: F.orderBetween(sorted.length ? sorted[sorted.length - 1].order : null, null),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      attachments: [],
    };
    cat.data.notes.push(note);
    ctx.markDirty(activeCat);
    ctx.openNote(note.id);
    enterEditMode(ctx);
  } catch (e) {
    // 分类加载失败以前是无提示的 unhandled rejection
    ctx.toast(`无法新建笔记:${e.message}`, 'error');
  } finally {
    addingNote = false;
  }
}

export async function deleteNote(ctx) {
  const S = ctx.store;
  const note = ctx.activeNoteData();
  if (!note) return;
  const yes = await ctx.modal({ type: 'confirm', danger: true, title: '删除笔记', text: `「${note.title || '无标题'}」将被删除(保存后生效,云端旧版有自动备份)。` });
  if (!yes) return;
  // 用户确认删除的是「眼前这份」(含编辑框里未提交的字),不是上次收尾的旧版 ——
  // 先收集再入回收站(2026-09-29 审计;与移动分类同一处修复模式)。
  if (S.get('editing')) { try { ctx.collectEditChanges?.(); } catch { /* 按内存现状删除 */ } }
  const activeCat = S.get('activeCat');
  const cat = S.get('lib')?.categoryInfo(activeCat);
  /* 与 moveNote 同一处竞态:分类刚被别的标签页刷新成未载入态时,cat.data 为 null。
   * 删除是**写操作**,不能静默返回 —— 必须告诉用户「没删成」,否则他会以为已经删了。 */
  if (!cat?.data) {
    ctx.toast('该分类刚被其他标签页更新,未执行删除;请重新打开分类后再试', 'warn');
    return;
  }
  // 延期删除:先进本分类密文内的回收站,30 天内可恢复;真正清除由
  // normalizeNoteData 在读取时按 deletedAt 过期裁剪,与多端自然同步
  cat.data.trash = cat.data.trash || [];
  cat.data.trash.push({ ...note, deletedAt: Date.now() });
  cat.data.notes = cat.data.notes.filter((n) => n.id !== note.id);
  ctx.markDirty(activeCat);
  S.patch({ activeNoteId: null, editing: false });
  ctx.renderNoteList();
  ctx.showEmpty('笔记已移入「最近删除」,30 天内可恢复(保存后生效)', null, 'trash');
}

export function toggleNotePin(ctx, noteId) {
  const S = ctx.store;
  const activeCat = S.get('activeCat');
  const cat = S.get('lib').categoryInfo(activeCat);
  const note = cat?.data?.notes.find((n) => n.id === noteId);
  if (!note) return;
  note.pin = !note.pin;
  ctx.markDirty(activeCat); // pin 存在分类密文里,随保存多端同步
  ctx.renderNoteList();
}

export function moveNote(ctx, noteId, dir) {
  const S = ctx.store;
  const activeCat = S.get('activeCat');
  /* ★ 必须判 cat?.data(2026-10-12 全站审计):列表渲染之后,别的标签页说
   *   「这个分类刚被保存」→ 本端会把 cat.data 置 null 等待重载(onTabMessage 的
   *   cat-saved 分支),此时用户点「上移/下移」就会 TypeError —— 按钮回调没有
   *   try,表现为点了完全没反应(控制台一条红字)。同文件的 toggleNotePin 一直是
   *   这么判的,这里补齐,两处口径一致。 */
  const cat = S.get('lib')?.categoryInfo(activeCat);
  if (!cat?.data) return;
  const sorted = F.sortNotes(cat.data.notes);
  const idx = sorted.findIndex((n) => n.id === noteId);
  if (idx < 0) return;
  const target = dir < 0 ? idx - 1 : idx + 1;
  if (target < 0 || target >= sorted.length) return;
  // 不跨置顶分区移动:分区由 pin 优先排序保证,跨区交换不会有视觉反馈
  if ((sorted[target].pin === true) !== (sorted[idx].pin === true)) return;
  // 相邻交换 order 值:所见即所得,且不产生中值新数(order 永不漂移)
  const a = sorted[idx].order;
  sorted[idx].order = sorted[target].order;
  sorted[target].order = a;
  ctx.markDirty(activeCat);
  ctx.renderNoteList();
}

/* ================= 跨分类移动 ================= */

/** 忙态守卫:跨分类移动要写两个文件、网络往返期间重复点击会造出两份副本。 */
let movingNote = false;

/**
 * 把一篇笔记移到另一个分类。
 *
 * 写入顺序是刻意的 —— **先写目标、成功之后才动源**(见 Library.appendNoteToCategory):
 *   ① 先写目标分类(含这篇笔记),失败则源一动不动,零损失;
 *   ② 目标落盘成功后才从源分类删掉,并标脏交给常规保存流水线。
 *   反序(先删源再写目标)遇上中断就是**笔记丢失**;按这个顺序最坏只剩短暂重复,
 *   而且重复会被下一轮保存收敛、云端每分类还有 10 份备份兜底。
 *
 * 免费版 Workers 的请求数:目标已解密时 = 写目标 + 写源 + 1 次篇数(两处合并成一次
 *   vault 条件写)。**不额外增加任何请求**,也不新建服务端键。
 *
 * @returns {Promise<boolean>} 是否真的移动成功(失败已自行 toast)
 */
export async function moveNoteToCategory(ctx, noteId, toName) {
  const S = ctx.store;
  if (movingNote) return false;
  const fromName = S.get('activeCat');
  if (!fromName || !toName || fromName === toName) return false;
  const lib = S.get('lib');
  const src = lib?.categoryInfo(fromName);
  const note = src?.data?.notes.find((n) => n.id === noteId);
  if (!note) return false;
  const dst = lib.categoryInfo(toName);
  if (!dst) { ctx.toast(`分类「${toName}」已不存在`, 'error'); return false; }

  movingNote = true;
  try {
    // 正在编辑的就是这篇:先把编辑框里未提交的标题/正文收进内存,再拷贝出去。
    // 否则移动走的是「上次收尾时提交的旧内容」,编辑框里的字随移动静默丢失
    // (2026-09-29 审计;收集失败不阻断移动 —— 顶多退回旧行为)。
    if (S.get('editing') && S.get('activeNoteId') === noteId) {
      try { ctx.collectEditChanges?.(); } catch { /* 收集不了就按内存现状移动 */ }
    }
    // 深拷贝:这篇笔记随后要从源分类里删掉,两边不能共享同一个对象引用
    const moved = JSON.parse(JSON.stringify(note));
    delete moved.deletedAt;
    // 目标分类的末尾 —— order 必须按**目标**分类自己的号段算,源分类的 order 在这里无意义
    await lib.loadCategory(toName);
    const dstNotes = dst.data ? F.sortNotes(dst.data.notes) : [];
    moved.order = F.orderBetween(dstNotes.length ? dstNotes[dstNotes.length - 1].order : null, null);

    const res = await lib.appendNoteToCategory(toName, moved);
    if (!res?.ok) {
      ctx.toast(res?.conflict
        ? `「${toName}」刚被其他设备改过,本次移动未生效;源分类未改动,请重试`
        : `移动到「${toName}」未生效:目标分类当前不可写入;源分类未改动`, 'error');
      return false;
    }

    /* —— 目标已落盘,现在才动源 —— */
    try {
      await lib.removeNoteFromCategory(fromName, noteId);
    } catch (e) {
      /* 源删除失败:目标已经有一份副本,必须尝试撤回,否则用户看到「移动失败」
       * 却同时得到两篇。撤回失败时如实说明,不假装成功。 */
      let rolledBack = false;
      try {
        await lib.removeNoteFromCategory(toName, noteId);
        rolledBack = true;
      } catch { /* 目标也被并发改过:保留两份,下面如实报 */ }
      ctx.toast(
        rolledBack
          ? `移动到「${toName}」失败:${e.message};目标副本已撤回,源分类未变`
          : `移动未完成:源分类与目标副本都还在(${e.message});请刷新后手动确认`,
        'error',
      );
      return false;
    }
    // 两处篇数合并成**一次** vault 条件写(拆成两次就是两次网络往返)
    lib.setCatCounts({
      [fromName]: src.data ? src.data.notes.length : 0,
      [toName]: dst.data ? dst.data.notes.length : 0,
    }).then(() => ctx.renderCategoryList()).catch(() => { /* 徽章晚一拍对齐,正文不受影响 */ });
    // 目标分类的云端版本变了 → 通知其他标签页那张表失效(源分类的控制流在保存成功后自己发)
    S.get('tabs')?.send({ type: 'cat-saved', name: toName });

    if (S.get('activeNoteId') === noteId) {
      S.patch({ activeNoteId: null, editing: false });
      ctx.showEmpty(`「${moved.title || '无标题'}」已移动到「${toName}」`, null, 'list');
    }
    ctx.renderNoteList();
    ctx.toast(`已移动到「${toName}」`);
    return true;
  } catch (e) {
    ctx.toast(`移动失败:${e.message}`, 'error');
    return false;
  } finally {
    movingNote = false;
  }
}

/**
 * 弹出分类清单让用户点选目标分类。
 * 不做成「输入分类名」:名字要精确匹配,输错一次就白操作一遍(还可能误建同名分类)。
 * 分类很多时清单可滚动(样式同回收站列表)。
 */
export async function pickCategoryForNote(ctx, noteId) {
  const S = ctx.store;
  const lib = S.get('lib');
  const fromName = S.get('activeCat');
  if (!lib || !fromName) { ctx.toast('先选择一个分类', 'warn'); return; }
  const note = lib.categoryInfo(fromName)?.data?.notes.find((n) => n.id === noteId);
  if (!note) return;
  const names = lib.sortedCategories().filter((n) => n !== fromName);
  if (!names.length) { ctx.toast('只有一个分类,先新建一个分类才能移动', 'warn'); return; }

  let picked = null;
  await ctx.modal({
    type: 'custom',
    title: '移动到其他分类',
    text: `「${note.title || '无标题'}」将移动到所选分类的末尾;源分类的这篇会移除。`,
    build: (body) => {
      const list = document.createElement('div');
      list.className = 'cat-pick';
      for (const name of names) {
        const b = document.createElement('button');
        b.className = 'btn ghost block';
        b.textContent = name;
        const cnt = lib.catCount(name);
        if (cnt !== null) b.title = `${cnt} 篇笔记`;
        b.addEventListener('click', () => {
          picked = name;
          ctx.dom.byId('modal')?.close();   // 关弹窗(与弹窗自带「关闭」同一路径),再由下方执行移动
        });
        list.appendChild(b);
      }
      body.appendChild(list);
    },
  });
  if (picked) await moveNoteToCategory(ctx, noteId, picked);
}

/* ================= 版本历史(快照) ================= */

/** 恢复一条历史版本。不做二次确认弹窗:恢复动作本身可逆
 * (lib.restoreSnapshot 会先把恢复前的正文拍进历史,列表最顶上就是),
 * 与回收站「恢复」同一种交互 —— 行内按钮即执行,反馈在行内 + toast。 */
async function restoreFromHistory(ctx, catName, note, snap, row) {
  const lib = ctx.store.get('lib');
  if (!lib) return;
  try {
    const r = await lib.restoreSnapshot(catName, note.id, snap.file);
    if (!r.ok) { ctx.toast(r.reason || '恢复失败', 'error'); return; }
    ctx.markDirty(catName);
    ctx.saveAll();
    ctx.renderReadView();
    ctx.renderNoteList();
    row.querySelector('.trash-meta').textContent = '已恢复(恢复前的正文已存入历史)';
    for (const b of row.querySelectorAll('button')) b.disabled = true;
    ctx.toast('已恢复到所选版本');
  } catch (e) {
    ctx.toast(F.offlineBlobMessage(isOffline(),
      '离线状态:恢复历史版本需要联网(正文可正常阅读)',
      `恢复失败:${e?.message || '历史版本读取异常'}`), 'error');
  }
}

/** 历史版本列表:note.snaps(最新在前)逐条列出,行内「恢复」。
 * 引用与正文同存于分类密文,不新增服务端键;这里只读,不触发任何上传。 */
export async function openHistory(ctx) {
  const S = ctx.store;
  const catName = S.get('activeCat');
  const note = ctx.activeNoteData();
  if (!note || !catName) return;
  const snaps = Array.isArray(note.snaps) ? note.snaps : [];
  await ctx.modal({
    type: 'custom',
    title: `历史版本(${snaps.length} 条,保留最近 ${F.SNAP_KEEP} 版)`,
    text: snaps.length
      ? '每次保存自动留档;10 分钟内的连续保存合并为一版。恢复前会先存好当前正文,随时可反悔。'
      : '还没有历史版本:编辑并保存后,这里会自动出现留档。',
    build: (body) => {
      for (const snap of snaps) {
        const row = document.createElement('div');
        row.className = 'trash-row';
        const info = document.createElement('div');
        info.className = 'trash-info';
        const meta = document.createElement('div');
        meta.className = 'trash-meta';
        meta.textContent = `${ctx.fmtTime(snap.ts)} · ${F.relTime(snap.ts)}`;
        info.appendChild(meta);
        const ops = document.createElement('div');
        ops.className = 'trash-ops';
        const restore = document.createElement('button');
        restore.className = 'btn small primary';
        restore.textContent = '恢复此版';
        restore.addEventListener('click', () => restoreFromHistory(ctx, catName, note, snap, row));
        ops.appendChild(restore);
        row.append(info, ops);
        body.appendChild(row);
      }
    },
  });
}

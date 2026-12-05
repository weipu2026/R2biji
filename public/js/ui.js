/* ============================================================
 * JMbiji 界面控制器(仅浏览器)
 * 状态只存内存;锁屏 = 丢弃 Library 实例(密钥与明文一起释放)
 * ============================================================ */

import * as V from './vaultlib.js';
import * as F from './format.js';
import * as API from './api.js';
import { Library } from './lib.js';
import { renderMarkdown } from './render.js';
import { saveSession, loadSession, clearSession } from './session.js';
import { TabSync, planSavedCategoryAction } from './tabsync.js';
import { mergeThreeWay, finalizeMerge, conflictPreview } from './merge.js';
// ★ 会话态统一收口到 store:下方 `S` 是指向 store 的代理,读写语法与原先完全一致,
//   但状态已汇聚到单一容器(后续按 feature 拆分时可直接订阅)。见 store.js 顶部说明。
import { store, createProxy } from './store.js';
// ★ 拆出的 feature 模块(每个只依赖 ctx 注入的共享基础设施,不碰本文件私有变量)
import { initTheme, toggleTheme, setThemeMode, themeMode } from './features/theme.js';
import { openSettings } from './features/settings.js';
import {
  loadReadingPref, setReadingPref, applyReadingPref, applyReadingPrefFromStorage,
} from './features/reading.js';
import { runSearch, closeSearch } from './features/search.js';
import { scheduleClipboardWipe, refreshExportDue, openTrash, exportNoteMd, openPwGenerator } from './features/data.js';
import {
  showLock, lockNow, autoLock, doUnlock, doCreateLibrary, resumeSession,
  rememberNow, downloadVaultBackup, offerVaultBackup, importVaultFile, refreshVaultCache,
} from './features/lock.js';
import {
  clickable, renderCategoryList, openCategory, addCategory, renameCategory, deleteCategory,
  activeNoteData, renderNoteList, openNote, moveNoteSelection, openBackups, openBackupCenter,
  openAllNotes,
} from './features/sidebar.js';
import {
  renderReadView, copyWholeNote, enterEditMode, collectEditChanges, exitEditMode,
  addAttachments, addNote, deleteNote, toggleNotePin, moveNote, bindReadSwipe,
  pickCategoryForNote, openHistory, toggleFav,
} from './features/note.js';
// shell 只导出 boot 给本文件用(「从备份恢复」后要重跑启动流程);
// 它的入口 start 由 main.js 直接调用,并把手上的 ctx 传进去。
// loadVaultInfo 一并导出:锁屏上点「解锁」时若还没拿到库信息,要先补拉一次
// 再解(见 lock.js 的 doUnlock),这条路径不能反向 import(会成环)。
import { boot, loadVaultInfo, getMono, setMono, purgeLocalCredentials } from './features/shell.js';

const S = createProxy(store);

const $ = (id) => document.getElementById(id);

const IDLE_SAVE_MS = 4000;               // 改动停止 4 秒后自动保存(输入中每次按键都会重置计时)
/* 本地加密草稿的刷新间隔:有未保存改动时每 5 秒落一次 IndexedDB。
 * 锁屏/关闭页面前还会**同步补写一次**(见 lockNow),所以正常路径不靠这个间隔兜底;
 * 它只负责「进程被系统杀掉」这种来不及收尾的情况。 */
const DRAFT_WRITE_MS = 5000;
const draftTimers = new Map();

/** 单色描边图标:统一用 SVG 而非 emoji/Unicode 字符 ——
 * 彩色 emoji(📌)与 Unicode 装饰符(☰✎⧉)在 Windows/macOS/Android 上字形各异,
 * 且与底栏已有的描边图标体系不是一套质感;这里做单一来源。
 * 颜色一律 currentColor,跟随各处的文字色与主题。 */
const ICON = {
  plus: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>',
  pencil: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  moveTo: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.7.9l.7 1.1a2 2 0 0 0 1.7.9H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z"/><path d="M9 13h6"/><path d="m12.5 10.5 2.5 2.5-2.5 2.5"/></svg>',
  copy: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="13" height="13" x="9" y="9" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  up: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>',
  down: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>',
  pin: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
  moon: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  history: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>',
  menu: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h16"/></svg>',
  more: '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>',
  eye: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  image: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>',
  file: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>',
  warn: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
  blocked: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>',
  lock: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  key: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/></svg>',
  download: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="3" y2="15"/></svg>',
  upload: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/></svg>',
  broom: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>',
  trash2: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>',
  code: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/></svg>',
  list: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>',
  sparkle: '<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 14.4 9.6 22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4Z"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 3 18 18"/><path d="M10.6 10.6a3 3 0 0 0 4.2 4.2"/><path d="M9.9 5.2A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.2"/><path d="M6.2 6.2A17.6 17.6 0 0 0 2 12s3.5 7 10 7c1.2 0 2.3-.2 3.3-.6"/></svg>',
  /* 快捷键帮助面板的入口图标(侧栏底部)。键盘轮廓 + 四颗键帽,描边风格与其余 28 枚一致。 */
  keyboard: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="22" height="14" x="1" y="6" rx="2"/><path d="M6 10h.01"/><path d="M10 10h.01"/><path d="M14 10h.01"/><path d="M18 10h.01"/><path d="M7 14h10"/></svg>',
  /* 打印(B2):出纸口 + 纸。放在阅读态操作条,与「复制全文 / .md / 历史」
     同属「把这一篇交出去」的一组。 */
  printer: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2-2v5a2 2 0 0 1-2 2h-2"/><rect width="12" height="8" x="6" y="14"/></svg>',
  /* 设置(A2):三条滑杆 = 「可调节」。不用齿轮:15px 下齿轮糊成一团,
     滑杆的横线条在侧栏一排图标里辨识度更高。 */
  sliders: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="21" y1="6" x2="14" y2="6"/><line x1="10" y1="6" x2="3" y2="6"/><line x1="21" y1="12" x2="12" y2="12"/><line x1="8" y1="12" x2="3" y2="12"/><line x1="21" y1="18" x2="16" y2="18"/><line x1="12" y1="18" x2="3" y2="18"/><circle cx="12" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="14" cy="18" r="2"/></svg>',
};

/* ------------------------------------------------------------
 * feature 上下文(ctx)
 * ------------------------------------------------------------
 * 从 ui.js 拆出去的 feature 模块不直接耦合本文件的私有变量,而是通过 ctx
 * 拿到它们需要的「共享基础设施」。当前注入:
 *   - dom.byId(id)         取元素(ui.js 的 `$` 的等价物)
 *   - icons                描边图标表(ICON)
 *   - toast(msg,kind)      轻提示
 *   - modal(opts)          通用对话框
 *   - store                会话态(读/写;见 store.js)
 *   - openNote(id)         打开某条笔记(sidebar.js)
 *   - activeNoteData()     取当前笔记对象(sidebar.js)
 *   - renderNoteList()     重绘笔记列表(sidebar.js)
 *   - renderCategoryList() 重绘分类列表(sidebar.js)
 *   - fmtTime(ts)          时间格式化(工具区)
 *   - markDirty(name)      标记某分类有未保存改动
 *   - clickable(el,fn)     让元素可点(含键盘可达性)
 *   - copyText(text,btn)   复制并给按钮反馈
 *   - downloadBytes(...)   下载字节为文件
 *   - saveAll()            立刻跑一次保存流水线
 *   - resetStatusPriority() 清状态栏粘性(error 唯一粘性,见 §8.1.2)
 *   - stopIdleTimer()      停掉空闲计时(锁定时用)
 *   - enterApp()           解锁成功后进入应用
 *   - api                  { setToken, clearToken, createVaultJson }
 *   - session              { saveSession, loadSession, clearSession }
 *   - vault                { unlockVault, deriveAllKeys, createVault, dekMatchesVault }
 *   - Library              Library 构造器(建库 / 解锁时用)
 *   - addNote()            新建一条笔记(note.js)
 *   - renderReadView()     重绘阅读视图(note.js)
 *   - moveNote(id,dir)     笔记上移 / 下移(note.js)
 *   - toggleNotePin(id)    笔记置顶开关(note.js)
 *   - showEmpty(...)       空状态区(图标 + 文案 + 可选引导按钮)
 *   - closeDrawer()        移动端收起左侧抽屉
 *   - renderMarkdown(text) Markdown → DOM(render.js 的安全子集渲染器)
 * ★ 跨模块入口一律在这里**绑定 ctx 后再注入**:feature 之间的调用写成
 *   `ctx.openNote(id)` 而不是 `ctx.openNote(ctx, id)` —— 谁都不必知道「ctx 要透传」
 *   这件事,接线全部收在本文件。少一层约定就少一类「忘了传 ctx」的运行时崩溃
 *   (2026-09-27 实测:最初注入裸函数引用,note.js 调 ctx.activeNoteData() 直接
 *    TypeError: Cannot read properties of undefined (reading 'store'))。
 * 新增注入项时**只加不删**,避免已拆出的 feature 失效;
 * 每加一项都要在 tests/features.test.mjs 的 CTX_KEYS 里同步登记(那边会双向对账)。
 * ------------------------------------------------------------ */
const ctx = {
  dom: { byId: $ },
  icons: ICON,
  toast,
  modal,
  store,
  markDirty,
  copyText,
  downloadBytes,
  downloadUrl,
  saveAll,
  retrySaveNow,
  persistDraftsNow,
  resetStatusPriority,
  /* 长任务的忙态反馈(清理未引用图片等):setStatus 只负责显示与优先级,
   * refreshSaveStatus 负责把状态栏收回权威终态(与导出/恢复同一套口径)。 */
  setStatus,
  refreshSaveStatus,
  stopIdleTimer,
  enterApp,
  api: API,
  session: { saveSession, loadSession, clearSession },
  vault: V,
  Library,
  fmtTime,
  showEmpty,
  closeDrawer,
  renderMarkdown,
  /* —— 以下为本文件私有、但 shell.js 需要的基础设施 —— */
  assessPassword: F.assessPassword,      // 建库时的密码强度提示
  wrapSel,                               // 编辑器「选区包裹」快捷插入
  prefixLines,                           // 编辑器「行前缀」快捷插入
  loadSettings,                          // 启动时读自动锁屏偏好
  saveSettings,
  saveRememberPref,
  /* ── 2026-10-24 A2/B1/B2 新增入口 ── */
  openSettings: () => openSettings(ctx),          // 集中设置面板
  setThemeMode: (mode) => setThemeMode(ctx, mode), // 主题三态(面板用)
  themeMode,                                       // 当前主题模式(面板回显)
  reading: {                                       // 阅读排版偏好(reading.js)
    load: loadReadingPref,
    set: (patch) => setReadingPref(patch),
    apply: applyReadingPrefFromStorage,            // 启动时落 CSS 变量
  },
  mono: { get: getMono, set: (on) => setMono(ctx, on) }, // 等宽偏好(面板与编辑态按钮共用)
  /* 清除本机凭据(手动动作,设置面板「安全」分组那个按钮触发)。
   * 三样一起清:访问密钥 / 记住的会话(裸 DEK) / SW 缓存 —— 少清一样都会留下
   * 一条「离线也能进」的路径,理由见 shell.js purgeLocalCredentials 的注释。 */
  purgeLocalCredentials: () => purgeLocalCredentials(ctx),
  changePassword,
  exportFullBackup,
  importFromBackup,
  TabSync,                               // shell 在 start() 里 new
  onTabMessage,                          // 多标签页消息入口
  // —— 以下为 feature 之间的入口:统一绑定 ctx(见上方说明)
  // clickable 本身签名就是 (el, fn),不需要绑定 ctx,直接注入裸引用
  clickable,
  openNote: (id) => openNote(ctx, id),
  activeNoteData: () => activeNoteData(ctx),
  renderNoteList: () => renderNoteList(ctx),
  renderCategoryList: () => renderCategoryList(ctx),
  addNote: () => addNote(ctx),
  renderReadView: () => renderReadView(ctx),
  moveNote: (id, dir) => moveNote(ctx, id, dir),
  toggleNotePin: (id) => toggleNotePin(ctx, id),
  pickCategoryForNote: (id) => pickCategoryForNote(ctx, id),
  // —— 以下为 shell.js 的入口绑定(一律不带 ctx,由这里接线)——
  showLock: (mode) => showLock(ctx, mode),
  /* 库信息补拉:boot 那次取不到时,「解锁」/「建库撞 409」两个入口会先调它。
   * 走 ctx 而不是让 lock.js 直接 import shell.js —— 后者会与 shell→lock 成环。 */
  reloadVault: (opt) => loadVaultInfo(ctx, opt),
  /* ⚠️ 必须把选项**透传**下去:写成 `() => lockNow(ctx)` 时调用方传的
   *   { confirmDiscard:false } 会被静默吞掉 —— 老板键看着「生效了」,其实照样弹确认框
   *   (2026-10-11 老板键落地时踩到,靠 ui-polish 的透传用例钉住)。 */
  lockNow: (opt) => lockNow(ctx, opt),
  doUnlock: (pw) => doUnlock(ctx, pw),
  doCreateLibrary: (pw, pw2) => doCreateLibrary(ctx, pw, pw2),
  importVaultFile: (text) => importVaultFile(ctx, text),
  /* 设置面板的「恢复钥匙」入口:始终用 Library 手里最新的 vault.json,
   * 避免改密码后点到 store 里旧的那份。 */
  downloadVaultBackup: () => {
    const lib = S.lib;
    if (!lib?.vaultJson) { toast('当前没有可下载的库信息', 'error'); return; }
    downloadVaultBackup(ctx, lib.vaultJson);
    toast('恢复钥匙已开始下载;它只含钥匙,不含笔记');
  },
  resumeSession: () => resumeSession(ctx),
  addCategory: () => addCategory(ctx),
  renameCategory: () => renameCategory(ctx),
  renameLastReadCat: (from, to) => renameLastReadCat(from, to),
  deleteCategory: () => deleteCategory(ctx),
  openBackups: () => openBackups(ctx),
  openBackupCenter: () => openBackupCenter(ctx),
  openAllNotes: (opts) => openAllNotes(ctx, opts),
  openCategory: (n) => openCategory(ctx, n),
  enterEditMode: () => enterEditMode(ctx),
  exitEditMode: () => exitEditMode(ctx),
  collectEditChanges: () => collectEditChanges(ctx),
  addAttachments: (files) => addAttachments(ctx, files),
  copyWholeNote: () => copyWholeNote(ctx),
  deleteNote: () => deleteNote(ctx),
  toggleFav: () => toggleFav(ctx),
  openHistory: () => openHistory(ctx),
  moveNoteSelection: (d) => moveNoteSelection(ctx, d),
  // 触屏滑动翻篇的监听在启动时绑一次(shell.js 的 bindEvents 调),不是事件回调
  bindReadSwipe: () => bindReadSwipe(ctx),
  runSearch: () => runSearch(ctx),
  closeSearch: () => closeSearch(ctx),
  toggleTheme: () => toggleTheme(ctx),
  initTheme: () => initTheme(ctx),
  openTrash: () => openTrash(ctx),
  openPwGenerator: () => openPwGenerator(ctx),
  exportNoteMd: () => exportNoteMd(ctx),
};

const SAVE_DEBOUNCE_MS = 800;            // 状态栏防抖刷新
/* 自动锁屏默认「关闭」。它与「记住本设备」的目的正好相反:前者要「离开就得输密码」,
 * 后者要「打开即用」。默认给后者,想要前者自己去侧栏选 —— 选了之后空闲到点会
 * 锁定并**忘掉本机会话**,语义一致:锁定 = 需要重新输主密码。
 * 取值来自 store 的 defaultState(单一出处,别在这里另写字面量)。 */

/* 会话态的定义已迁到 store.js 的 defaultState()(单一出处)。
 * 原先这里的 `const S = { lib, vaultJson, ... }` 是裸对象,现改为:
 *   S = createProxy(store)  → 读写语法不变,状态汇聚进 store(可订阅)。 */

/* ================= 工具 ================= */

/**
 * 把提示宿主送进浏览器 top layer —— 导出的原因与 modal 相同:这是唯一一处
 * 「提示能不能被看见」的判据,写错了不报错、只是提示静默消失,必须可测。
 *
 * 背景:`#modal` 是原生 <dialog> + showModal(),它落在 **top layer**;
 * 那块区域的层级由「加入顺序」决定,z-index 一概不参与。而 #toasts 原本只是
 * z-index:100 的普通 fixed 容器 ⇒ 弹窗一开,这期间到达的提示全被盖住 ——
 * 而提示恰恰常在弹窗开着时到达:另一个标签页保存/删除经 BroadcastChannel 推来的
 * 通知、自动保存失败的报错,都是自己冒出来的。
 * 用 `popover="manual"` 让 #toasts 自己也进 top layer(晚于弹窗加入 ⇒ 在其上);
 * manual = 不响应 Esc / 点空白关闭,生命周期仍归 toast() 自己。
 * 不支持 popover 的浏览器上 `showPopover` 不存在,这里静默跳过 —— 行为与从前一致。
 */
export function enterTopLayer(host) {
  try {
    if (!host || typeof host.showPopover !== 'function') return false;
    if (!host.hasAttribute('popover')) host.setAttribute('popover', 'manual');
    if (host.matches && host.matches(':popover-open')) return true; // 已在里面,重复调用会抛
    host.showPopover();
    return true;
  } catch {
    return false; // 宿主没连上文档 / 平台拒绝 —— 退回普通层级,不影响提示本身
  }
}

/** 最后一条提示消失后退出 top layer,别让宿主一直占着顶层的点击面。 */
export function leaveTopLayer(host) {
  try {
    if (!host || typeof host.hidePopover !== 'function') return;
    if (host.matches && host.matches(':popover-open')) host.hidePopover();
  } catch { /* 已不在 top layer:无需处理 */ }
}

const TOAST_MS = { error: 8000 };

/** 导出仅为了可测(同 modal):「提示有没有进顶层」写错了不会报错,只会静默看不见。 */
export function toast(msg, kind = 'info') {
  const box = document.createElement('div');
  box.className = `toast toast-${kind}`;
  box.textContent = msg;
  const host = $('toasts');
  host.appendChild(box);
  enterTopLayer(host);
  // 错误提示留久一点:失败信息(尤其是「已中止」这类)通常比「已复制」更需要看清
  setTimeout(() => {
    box.remove();
    // 真实的 Element.remove() 会把它从父节点摘掉;摘空后就让宿主退出 top layer,
    // 免得它一直占着顶层的点击面。
    if (!host.childElementCount) leaveTopLayer(host);
  }, TOAST_MS[kind] ?? 3000);
}

/**
 * 通用对话框:返回 Promise。type: 'prompt' | 'confirm' | 'conflict'
 *
 * 导出仅为了可测:这是唯一一处「按钮 → 返回值」的映射,写错了不会有任何报错,
 * 只会静默失效(见下面 prompt 分支的注释)。tests/dialog.test.mjs 用极简 DOM 替身覆盖它。
 */
export function modal({ type, title, label, value = '', text = '', danger = false, password = false, build = null, okLabel = '', cancelLabel = '' }) {
  return new Promise((resolve) => {
    const dlg = $('modal');
    const body = $('modalBody');
    /* ★ 已打开的弹窗必须先关掉(2026-10-06 审计 P2):
     *   共享 <dialog> 上对已 open 的元素再 showModal() 会抛 InvalidStateError,
     *   而这个异常发生在 Promise executor 里 → Promise reject →
     *   自动锁屏那条 setTimeout 没有 .catch,于是**锁定一步都没执行**,
     *   紧跟其后的 toast 却照样报「已自动锁屏」(密钥仍在内存里)。
     *   先 close() 让旧弹窗走它自己的 close 路径落定 null(其监听已就位)。 */
    if (dlg.open) dlg.close();
    body.textContent = '';

    // ★ Esc(以及一切非按钮的关闭路径)也必须落定 Promise,否则调用方 await 永久挂起:
    //   保存冲突弹窗按 Esc 曾把 S.saving 卡成恒 true,整个保存流水线静默失效;
    //   boot 的访问密钥弹窗按 Esc 则页面永久卡在锁屏。
    //   cancel = 原生 dialog 的 Esc 关闭(先于 close 触发);close = 兜底其余关闭路径。
    //   按钮路径先落定值,close 事件晚到时 settled 保证不会改写返回值。
    let settled = false;
    // ★ close 事件是**异步(task)派发**的,而 dlg 是全应用共用的同一个 <dialog>:
    //   连续两次 modal(「修改主密码」的两问)时,第二个弹窗会在第一个弹窗排队的
    //   close 事件派发**之前**就注册好监听 —— 「确定」按钮是同步 settle,紧接着的
    //   `await` 续行是微任务,先于那个 task 跑 → 于是新弹窗收到的是**别人**那次的
    //   close、被 settle(null) 提前落定,整条流程静默失效(2026-09-28 审计 P1,真机复现)。
    //   两道防线:
    //     ① settle 时摘掉监听,不留悬挂监听;
    //     ② close 只在「弹窗真的已经关掉」时才落定 —— 排队中的旧 close 到达时,新弹窗
    //        还开着(open === true),必须忽略。⚠️ 只做①是不够的:被派发到的是新弹窗
    //        自己刚注册的监听,①摘不掉它(2026-09-28 补护栏时被这条用例抓出来)。
    const onCancel = () => settle(null);
    const onClose = () => { if (dlg.open) return; settle(null); };
    const settle = (v) => {
      if (settled) return;
      settled = true;
      dlg.removeEventListener('cancel', onCancel);
      dlg.removeEventListener('close', onClose);
      resolve(v);
    };
    dlg.addEventListener('cancel', onCancel);
    dlg.addEventListener('close', onClose);

    const h = document.createElement('h3');
    h.textContent = title;
    /* 可访问名(2026-09-29 审计 P3):把 <dialog> 与标题关联 —— 读屏器打开弹窗时
     * 先播报标题,而不是只报一句「对话框」。#modalTitle 是静态 id:全应用复用同一个
     * <dialog>,所以每次都要重设一次(标题内容会变)。 */
    h.setAttribute('id', 'modalTitle');
    body.appendChild(h);
    dlg.setAttribute('aria-labelledby', 'modalTitle');

    let input = null; let input2 = null;
    if (type === 'prompt') {
      if (text) { const p = document.createElement('p'); p.className = 'modal-text'; p.textContent = text; body.appendChild(p); }
      input = document.createElement('input');
      input.className = 'modal-input';
      input.value = value;
      if (password) input.type = 'password';
      if (label) input.placeholder = label;
      // placeholder **不算**可访问名(读屏器不播报它)—— 必须显式给一个(2026-09-29 审计 P3)
      input.setAttribute('aria-label', label || title || '输入');
      body.appendChild(input);
    } else if (type === 'confirm') {
      const p = document.createElement('p');
      p.className = 'modal-text';
      p.textContent = text;
      body.appendChild(p);
    } else if (type === 'conflict') {
      const p = document.createElement('p');
      p.className = 'modal-text';
      p.textContent = text;
      body.appendChild(p);
    }

    /* custom:调用方自建内容区(回收站列表 / 备份列表 / 生成器)。
     * 第二个参数 choose(v):关闭弹窗并落定 Promise —— 自建列表里的每一项
     * 都能像内置按钮一样返回选择,不必为「从 10 份备份里挑一份」写 10 层嵌套 confirm。 */
    if (type === 'custom' && build) {
      build(body, { choose: (v) => { dlg.close(); settle(v); } });
    }

    const row = document.createElement('div');
    row.className = 'modal-btns';

    /** 造一个按钮。val 传 undefined = 不自动 resolve,由调用方自己接管点击。 */
    const mkBtn = (labelText, cls, val) => {
      const b = document.createElement('button');
      b.className = cls;
      b.textContent = labelText;
      if (val !== undefined) b.addEventListener('click', () => { dlg.close(); settle(val); });
      row.appendChild(b);
      return b;
    };

    if (type === 'prompt') {
      // ⚠️ 必须由**这个**监听器给出 input.value,不能靠外面再补一个覆盖。
      // 曾经的写法是 mkBtn('确定', ..., null) + 再 addEventListener 覆盖 —— 但
      // mkBtn 内部那个 resolve(null) 先注册就先落地(Promise 只认第一次 resolve),
      // 于是「确定」点了等于没点:新建分类 / 重命名分类 / 修改主密码全部静默失效,
      // 只有按回车能用。离线单测测的是 Library 层,碰不到弹窗这一层。
      // 现在由 tests/dialog.test.mjs 钉住「点确定必须返回输入框的值」。
      const ok = mkBtn('确定', 'btn primary');
      ok.addEventListener('click', () => { dlg.close(); settle(input.value); });
      mkBtn('取消', 'btn ghost', null).addEventListener('click', () => settle(null));
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { dlg.close(); settle(input.value); } });
    } else if (type === 'confirm') {
      /* okLabel:确认框的语义常常不是「删除」。锁定确认框、清理确认框都曾被这颗
       * 按钮写成红色的「删除」(2026-10-18 审计 H3)—— 用户会合理怀疑「锁定会删数据」
       * 而不敢点。留空时按 danger 退回「删除 / 确定」。 */
      mkBtn(okLabel || (danger ? '删除' : '确定'), danger ? 'btn danger' : 'btn primary', true);
      mkBtn(cancelLabel || '取消', 'btn ghost', false);
    } else if (type === 'conflict') {
      mkBtn('用我的版本覆盖', 'btn danger', 'mine');
      mkBtn('以云端版本为准', 'btn primary', 'disk');
      mkBtn('稍后处理', 'btn ghost', 'cancel');
    } else if (type === 'custom') {
      mkBtn('关闭', 'btn ghost', null);
    }

    body.appendChild(row);
    dlg.showModal();
    if (input) { input.focus(); input.select(); }
  });
}

/** 是否处于「窄屏(抽屉式侧栏)」布局。与 style.css 的 @media (max-width:760px) 同档。 */
function isNarrowViewport() {
  try { return !!(window.matchMedia && window.matchMedia('(max-width: 760px)').matches); } catch { return false; }
}

function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  scheduleClipboardWipe(ctx);
  flashCopied(btn);
}

/**
 * 「已复制」反馈。按钮有两种骨架,分开处理:
 *   · 纯图标按钮(.blk-copy,26×24):把 SVG 换成对勾 —— 尺寸不变、零布局位移。
 *     原来直接 textContent = '已复制',三个汉字塞进 26px 宽的框里必然溢出。
 *   · 图标+文字按钮(如「复制全文」):只换文字段,保留前导图标。
 *     原来整体覆盖会把图标一起抹掉,按钮宽度在 1.5 秒里跳一下。
 * 判据是「按钮里有没有非空文字」,不靠类名 —— 类名以后改了这里也不会失灵。
 * 两种都上 .copied 绿色,状态不依赖文字本身传达。
 */
function flashCopied(btn) {
  if (!btn) return;
  /* ★ 原值必须存元素自身,不能存「点击那一刻的 DOM」(2026-10-17 审计 P1):
   *   1.5 秒内第二次点击时,label.textContent 已经是「  已复制」——
   *   把这个中间态当原值记下,它的定时器到点后就把按钮**永久**还原成
   *   「已复制」/对勾,此后每次点击都只会再次固化该状态。
   *   做法:首次点击时把原值写进 dataset,且全局只保留一枚恢复定时器
   *   (连点时清掉上一枚,不叠加)。 */
  if (btn._flashTimer) { clearTimeout(btn._flashTimer); btn._flashTimer = null; }
  btn.classList.add('copied');
  let label = btn.querySelector('.btn-label');
  if (!label && btn.textContent.trim().length > 0) {
    /* 有文字但还没拆过结构:拆成「前导图标 + .btn-label」,以后只动 label。
     * 只在第一次拆 —— 拆完 label 就存在,后续点击直接走上一条路。 */
    const text = btn.textContent.trim();
    const iconEl = btn.querySelector('svg');
    const tail = btn.textContent.slice(btn.textContent.indexOf(text));
    btn.textContent = '';
    if (iconEl) btn.insertAdjacentHTML('afterbegin', iconEl.outerHTML);
    label = document.createElement('span');
    label.className = 'btn-label';
    label.textContent = tail;
    btn.appendChild(label);
  }
  if (label) {
    /* 图标 + 文字(复用时按钮已拆好结构):只动文字段 */
    if (btn.dataset.origLabel === undefined) btn.dataset.origLabel = label.textContent;
    label.textContent = ' 已复制';
    btn._flashTimer = setTimeout(() => {
      label.textContent = btn.dataset.origLabel;
      btn.classList.remove('copied');
    }, 1500);
    return;
  }
  /* 纯图标按钮:换对勾,SVG 尺寸与原图标一致(都是 15px),框子不撑不缩 */
  if (btn.dataset.origHTML === undefined) btn.dataset.origHTML = btn.innerHTML;
  btn.innerHTML = ICON.check;
  btn._flashTimer = setTimeout(() => {
    btn.innerHTML = btn.dataset.origHTML;
    btn.classList.remove('copied');
  }, 1500);
}

/** 编辑器选区包裹:已包裹则剥掉(再点一次 = 取消)。导出仅为可测(tests/edtools.test.mjs) */
export function wrapSel(ta, mark) {
  const s = ta.selectionStart;
  const e = ta.selectionEnd;
  const v = ta.value;
  const sel = v.slice(s, e);
  if (v.slice(s - mark.length, s) === mark && v.slice(e, e + mark.length) === mark) {
    ta.value = v.slice(0, s - mark.length) + sel + v.slice(e + mark.length);
    ta.setSelectionRange(s - mark.length, e - mark.length);
    return;
  }
  ta.value = v.slice(0, s) + mark + sel + mark + v.slice(e);
  ta.setSelectionRange(s + mark.length, e + mark.length);
}

/** 编辑器行前缀(# / - ):作用于选区触及的整行;全部已带前缀则剥掉。导出仅为可测 */
export function prefixLines(ta, prefix) {
  const v = ta.value;
  const s = ta.selectionStart;
  const e = ta.selectionEnd;
  const ls = v.lastIndexOf('\n', s - 1) + 1;
  const nl = v.indexOf('\n', e);
  const le = nl === -1 ? v.length : nl;
  const lines = v.slice(ls, le).split('\n');
  const all = lines.every((l) => l.startsWith(prefix));
  // 开关语义:全带 → 全剥;否则只给缺前缀的行补(已带的行二次补会变成嵌套列表)
  const out = lines.map((l) => (all ? l.slice(prefix.length) : (l.startsWith(prefix) ? l : prefix + l))).join('\n');
  ta.value = v.slice(0, ls) + out + v.slice(le);
  ta.setSelectionRange(ls, ls + out.length);
}

/* ================= 保存状态 ================= */

/**
 * 状态栏优先级:error > busy > dirty > ok(判据在 F.statusAllowsOverride,可单测)。
 * ★ 为什么要优先级:refreshSaveStatus 是 800ms 防抖 —— 保存失败时先由 saveAll
 *   直接 setStatus('保存失败 ×N','error'),若此刻还有一次 markDirty 挂起的防抖回调
 *   到点(且 S.dirty 已被清空),它会用「已保存」把刚显示的错误盖掉 →
 *   用户看到「已保存」而实际有分类没存上,是**误导性的假绿**。
 *   error 因而是「粘性」的:只有同类 error 或显式 resetStatusPriority() 能改变它。
 *   ★ 但一轮全量保存成功后必须显式 reset(见 saveAll 尾部),否则重试成功了
 *     状态栏仍会停在旧的「保存失败」上(2026-12-05 修)。
 */
let statusRank = -1;

function setStatus(text, kind = 'ok', authoritative = false) {
  if (!F.statusAllowsOverride(statusRank, kind, authoritative)) return;
  statusRank = F.STATUS_RANK[kind] ?? 0;
  const el = $('saveStatus');
  el.textContent = text;
  el.dataset.kind = kind;
}

/** 显式清零优先级:用户新动作(重新编辑 / 解锁 / 回到锁屏)后允许 ok 重新覆盖 */
function resetStatusPriority() {
  statusRank = -1;
}

/* ================= 保存失败的自动重试 =================
 * 断网/超时/5xx 是可恢复的:用户停手 4 秒自动保存失败后,不该要求他再改一个字
 * 或按一次 Ctrl+S 才重试。这里只给**网络类**错误排重试;401/413 这类重试也没用,
 * 交给用户按提示处理。真正的定时器在 scheduleSaveRetry,online 事件会走
 * ctx.retrySaveNow 提前触发。 */
const SAVE_RETRY_DELAYS = [2000, 5000, 15000, 30000, 60000];
let saveRetryTimer = 0;
let saveRetryAttempt = 0;

function showRetryButton(visible) {
  const btn = $('btnRetrySave');
  if (btn) btn.hidden = !visible;
}

function cancelSaveRetryTimer() {
  if (saveRetryTimer) clearTimeout(saveRetryTimer);
  saveRetryTimer = 0;
}

function clearSaveRetry() {
  cancelSaveRetryTimer();
  saveRetryAttempt = 0;
  showRetryButton(false);
}

/** 断网/超时/限流/5xx 值得重试;401、413 等业务错误重试只会重复失败。 */
function isRetryableSaveError(e) {
  if (e instanceof API.ApiError) {
    const s = Number(e.status);
    return s === 0 || s === 408 || s === 425 || s === 429 || s >= 500;
  }
  // fetch 的网络错误通常是 TypeError;AbortController 超时是 AbortError。
  return e?.name === 'AbortError' || e?.name === 'TimeoutError' || e instanceof TypeError;
}

function scheduleSaveRetry() {
  if (saveRetryTimer || !S.lib || S.dirty.size === 0) return;
  // 浏览器明确说离线:不空转定时器,等 shell 的 online 事件叫醒。
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const delay = SAVE_RETRY_DELAYS[Math.min(saveRetryAttempt, SAVE_RETRY_DELAYS.length - 1)];
  saveRetryAttempt += 1;
  saveRetryTimer = setTimeout(() => {
    saveRetryTimer = 0;
    if (!S.lib || S.dirty.size === 0) { showRetryButton(false); return; }
    saveAll();
  }, delay);
  // Node 单测里失败的保存会留下 2s 定时器;unref 让它不拖住宿主进程。
  if (typeof saveRetryTimer?.unref === 'function') saveRetryTimer.unref();
}

/** 手动/联网恢复时立即重试:清掉退避,重新给一次干净的状态。 */
function retrySaveNow() {
  cancelSaveRetryTimer();
  saveRetryAttempt = 0;
  showRetryButton(false);
  resetStatusPriority();
  if (!S.lib || S.dirty.size === 0) {
    refreshSaveStatus();
    return Promise.resolve();
  }
  return saveAll();
}

function refreshSaveStatus() {
  clearTimeout(S.statusTimer);
  S.statusTimer = setTimeout(() => {
    // ★ 权威终态:保存流水线已跑完,这里写的才是真实结果。
    //   必须传 authoritative=true —— 否则上一句 setStatus('保存中…','busy')
    //   留下的 rank 2 会把「已保存」挡在外面,状态栏永久卡在「保存中…」。
    //   (error 依然粘住:authoritative 也盖不动 error,防假绿。)
    if (S.dirty.size > 0) setStatus('有未保存更改', 'dirty', true);
    else setStatus('已保存', 'ok', true);
  }, SAVE_DEBOUNCE_MS);
}

/* ================= 保存流水线 ================= */

/** 「登录已失效」只提示一次:他端改过主密码后,每次保存都会 401,
 *  反复弹同一条只会盖住真正该做的事(锁定后重新解锁)。解锁时清零。 */
let authLostNotified = false;
/** 「保存成功但旧版备份失败」只提示一次:备份是安全层,不阻断保存,
 *  但也不能把失败藏在响应字段里让用户永远不知道。 */
let backupWarned = false;

function markDirty(catName) {
  S.markDirty(catName);
  /* 用户又改了东西 = 进入新一轮保存周期:清掉上一轮残留的 error 粘性,
   * 也取消上一轮失败留下的重试定时器(新的一轮自己会排自动保存)。 */
  resetStatusPriority();
  clearSaveRetry();
  refreshSaveStatus();
  clearTimeout(S.autoSaveTimer);
  S.autoSaveTimer = setTimeout(() => { saveAll(); }, IDLE_SAVE_MS);
  scheduleDraftWrite(catName);
}

/** 有未保存改动时周期性把内存数据加密写进 IndexedDB(而不是防抖:
 *  连续打字十分钟也每 5 秒落一次,不会因为「一直没停手」而永远没有草稿)。 */
function scheduleDraftWrite(name) {
  if (!S.lib || draftTimers.has(name)) return;
  const t = setTimeout(async () => {
    draftTimers.delete(name);
    if (!S.lib || !S.dirty.has(name)) return;
    await S.lib.persistDraft(name);
    if (S.lib && S.dirty.has(name)) scheduleDraftWrite(name);
  }, DRAFT_WRITE_MS);
  draftTimers.set(name, t);
}

function cancelDraftTimer(name) {
  const t = draftTimers.get(name);
  if (t) clearTimeout(t);
  draftTimers.delete(name);
}

/** 锁屏 / 关闭页面前的最后一写:把当前所有脏分类的明文加密落盘。
 *  保存本身可能已经成功(此时 dirty 为空),所以这里只处理真正还脏着的。 */
async function persistDraftsNow() {
  if (!S.lib) return { written: 0, failed: 0, total: 0 };
  const names = [...S.dirty];
  const failed = [];
  let written = 0;
  for (const name of names) {
    if (!S.lib) {
      failed.push(...names.slice(written + failed.length));
      break;
    }
    cancelDraftTimer(name);
    try {
      if (await S.lib.persistDraft(name)) written += 1;
      else failed.push(name);
    } catch {
      failed.push(name);
    }
  }
  return { written, failed: failed.length, total: names.length };
}

/**
 * 保存流水线单例:所有调用方(含 lockNow)拿到的都是**同一个** promise。
 *
 * ★ 2026-10-06 审计 P1(数据丢失):此前 `if (S.saving) return;` 让「保存进行中」
 *   的调用方拿到 undefined —— lockNow `await ctx.saveAll()` 等于什么都没等,
 *   紧接着 releaseSession → lib.destroy()(keys 置 null)在途保存必然抛错,
 *   而脏标记已被清空 ⇒ 未保存改动静默丢失、还误报「保存失败」。
 *   现在把 promise 存进 S.savePromise:后来者等它,锁定流程也等它。
 */
function saveAll() {
  if (!S.lib || S.dirty.size === 0) return Promise.resolve();
  // 清理未引用图片期间冻结保存:清点面必须是一份不动的快照;这段时间的新编辑
  // 留在 dirty 里,清理结束后的补跑会统一保存。不能为了「立刻存」而让清理基于
  // 半旧明文删 blob(blob 没有备份层)。
  if (S.get('cleanupBusy')) {
    S.resavePending = true;
    setStatus('清理未引用图片中…', 'busy');
    return Promise.resolve();
  }
  if (S.saving) { S.resavePending = true; return S.savePromise || Promise.resolve(); }
  S.saving = true;
  setStatus('保存中…', 'busy');
  S.savePromise = (async () => {
    const names = [...S.dirty];
    let failed = 0;
    let retryableFailed = 0;
    let fatalFailed = 0;
    const skippedGone = [];
    const countPairs = [];
    for (const name of names) {
      // 会话可能已被结束(锁定/另一标签页退出):此时 lib 与它的 keys 都已销毁,
      // 继续写必然抛 TypeError。停下并如实把这一轮记为「没保存成」,让 dirty 留着。
      if (!S.lib) break;
      // 记下发起保存时该分类的改动代数:await 期间用户若又编辑同一分类,
      // 代数会变 → 结束时不清脏标记,新改动继续留在队列里等下一轮。
      // (2026-09-27 审计 P1:此前无条件 delete,窗口期的新编辑会被静默抹掉)
      const gen = S.dirtyGen.get(name);
      try {
        const res = await S.lib.saveCategory(name);
        if (res.skipped) {
          /* skipped 有两个成因,处置不同(2026-10-06 审计 P1):
           *   ① cat.data 为空 —— 内存里没数据,移出队列(原有语义);
           *   ② cat 不存在 —— **这个分类已被别的标签页/设备删掉**,
           *      本机对它的未保存改动既上不去云、也不再有人管,
           *      必须说一声,否则用户以为改动还在。 */
          if (!S.lib.categoryInfo(name)) {
            skippedGone.push(name);
            cancelDraftTimer(name);
            S.lib.discardDraft(name); // 分类已不存在,草稿再留着只会每次解锁弹一次
          }
          S.clearDirtyIfUnchanged(name, gen);
        } else if (res.conflict) {
          S.clearDirtyIfUnchanged(name, gen);
          await handleConflict(name);
        } else {
          S.clearDirtyIfUnchanged(name, gen);
          /* 云端已落盘 = 本地草稿完成使命。只有「确实不再脏」才删:
           * 保存期间用户又改过,草稿是那些新改动的唯一副本,不能一起删。 */
          if (S.lib && !S.dirty.has(name)) { cancelDraftTimer(name); S.lib.discardDraft(name); }
          /* 常规保存是「先 CAS 后备份」:主数据已成功,备份失败只如实提示一次,
           * 绝不像旧实现那样静默吞掉。 */
          if (S.lib && res.backup === 'failed' && !backupWarned) {
            backupWarned = true;
            toast('本次保存成功,但云端旧版本的备份写入失败;建议稍后手动导出一份全库备份', 'warn');
          }
          // 通知其他标签页:这个分类的云端版本变了,它们手里的是旧数据
          S.tabs?.send({ type: 'cat-saved', name });
          countPairs.push([name, S.lib.categoryInfo(name)?.data?.notes.length ?? null]);
        }
      } catch (e) {
        // 令牌失效(他端改过主密码)不该和断网/超时/413 混成一句「保存失败」:
        // 提示一次「登录已失效,请锁定后重新解锁」,否则用户只看到反复失败、控制台一句 401。
        if (e instanceof API.ApiError && e.status === 401 && !authLostNotified) {
          authLostNotified = true;
          toast('登录状态已失效(可能是在其他设备改过主密码),请锁定后重新解锁', 'error');
        }
        if (!S.lib) break; // 会话已销毁:不算「保存失败」,别在锁屏上弹红条
        failed += 1;
        if (isRetryableSaveError(e)) retryableFailed += 1;
        else fatalFailed += 1;
        console.error('保存失败', name, e);
      }
    }
    S.saving = false;
    S.savePromise = null;
    /* 篇数元信息**攒起来一次写**:逐个写就是每个分类一次 vault.json 条件写
     * (多分类保存时 N 次网络往返,而批量接口 setCatCounts 本来就有,2026-10-06 审计 P3) */
    syncCatCounts(countPairs);
    for (const name of skippedGone) {
      toast(`「${name}」已被其他标签页删除,本机对它的未保存改动已丢弃`, 'warn');
    }
    /* ★ resavePending 也要跑补跑(2026-10-17 审计 P3):旧写法在这里
     *   直接清掉 resavePending 就 return,于是保存期间用户按的 Ctrl+S
     *   被静默降级成 4 秒后的自动存 —— 数据不丢,但「立即保存」的语义爽约。
     *   与下面 resavePending 分支同一套逻辑(状态栏 + 300ms 补跑)。 */
    if (S.resavePending) {
      S.resavePending = false;
      // ★ 必须刷状态栏:走这条分支时主循环已把 dirty 清空,300ms 后的 saveAll
      //   会因 dirty.size===0 直接返回、谁也不碰状态栏 → 永久卡「保存中…」
      //   (2026-10-06 审计 P1:靠真实「保存中又按 Ctrl+S」复现)
      refreshSaveStatus();
      setTimeout(() => { saveAll(); }, 300);
      return;
    }
    if (failed > 0) {
      setStatus(`保存失败 ×${failed}`, 'error');
      showRetryButton(true);
      if (retryableFailed > 0 && fatalFailed === 0) {
        scheduleSaveRetry();
        toast(`${failed} 个分类保存失败(网络恢复后会自动重试,也可点顶部「重试」)`, 'error');
      } else {
        // 401/413 等错误重试也不会好,不排自动重试;按钮仍留给用户手动触发。
        cancelSaveRetryTimer();
        toast(`${failed} 个分类保存失败,详见控制台`, 'error');
      }
    } else {
      /* 一轮全量保存成功:清掉上一次失败留下的重试与 error 粘性。
       * 必须在 refreshSaveStatus 之前 reset —— error 是唯一粘性状态,
       * 否则「手动重试成功」后状态栏仍会显示上一条「保存失败」。 */
      clearSaveRetry();
      resetStatusPriority();
      refreshSaveStatus();
    }
  })();
  return S.savePromise;
}

/**
 * 把某分类的权威篇数写回 catMeta(侧栏徽章的数据源)。
 * 只在刚保存成功时调用 —— 那一刻内存里的 notes 才是与云端一致的真值。
 * 有意不 await:徽章晚一拍亮没关系,不能让元信息写的网络往返拖慢保存流水线;
 * 失败也静默 —— setCatCount 内部已挡「没变化就不写」,真失败就等下次保存再对齐。
 */
function syncCatCounts(pairs) {
  if (!S.lib || !Array.isArray(pairs) || !pairs.length) return;
  // 只把「篇数真的变了」的分类攒进这一次条件写:逐个写就是每个分类一次
  // PUT /api/vault(多分类保存时 N 次网络往返),批量接口 setCatCounts 本来就有
  // (跨分类移动在用),这里统一走它(2026-10-06 审计 P3)。
  /* 分类名可控:普通对象上 __proto__ 是 setter,赋数字会被静默忽略 → 该分类篇数
   * 永远不进这一次批量写(2026-10-17 审计 P2)。用无原型对象绕开。 */
  const todo = Object.create(null);
  for (const [name, n] of pairs) {
    const cat = S.lib.categoryInfo(name);
    if (!cat?.data || !Number.isInteger(n)) continue;
    if (S.lib.catCount(name) === n) continue;
    todo[name] = n;
  }
  if (!Object.keys(todo).length) return;
  // 有意不 await:徽章晚一拍亮没关系,不能让元信息写的往返拖慢保存流水线
  Promise.resolve(S.lib.setCatCounts(todo)).then((changed) => {
    if (changed && S.lib) renderCategoryList(ctx);
  }).catch(() => { /* 元信息失败不影响正文,下次保存会再试 */ });
}

/**
 * 保存撞 412 后的冲突处理。
 *
 * 正常路径(完整 Library):拉云端 → 解密 → 逐篇三方合并。
 *   · 无重叠:自动合并并保存,用户只看到一句「已合并」;
 *   · 有重叠:逐篇问「用我的 / 用云端」,不再整包二选一;
 *   · 选「稍后」:改动留在脏集,但**不再挂 4 秒定时器**(旧实现会立刻重弹)。
 * 降级路径(单元测试的瘦身 stub / 库未完全初始化):保留原来的三选一弹窗,
 * 但文案改为如实描述「以云端为准会丢弃本机改动」,并且同样不再自动重试。
 */
/**
 * 分类数据被异步替换(冲突合并/草稿恢复)后刷新视图。
 * ★ 若用户在这轮保存期间又编辑了同一分类(preserveEditor=true),绝不能重填
 *   编辑框:那会把刚敲的新内容盖掉;此时只刷新列表,保留编辑态与脏标记。
 */
function refreshCategoryAfterReplace(name, { preserveEditor = false } = {}) {
  if (!S.lib || S.activeCat !== name) return;
  renderNoteList(ctx);
  if (!S.editing) {
    renderReadView(ctx);
    return;
  }
  if (preserveEditor) return;
  if (activeNoteData(ctx)) {
    enterEditMode(ctx); // 用当前 note 重填编辑框,丢弃合并前那份旧文本
  } else {
    S.patch({ editing: false, activeNoteId: null });
    renderReadView(ctx);
  }
}

async function handleConflict(name, round = 0) {
  if (!S.lib) return;
  const cat = S.lib.categoryInfo(name);
  if (!cat?.data) {
    // 没有可合并的本地数据(如别处已把它置空):留在待保存队列,不谎报成功
    if (S.lib) S.markDirty(name);
    refreshSaveStatus();
    return;
  }
  // 瘦身 stub(测试)没有 keys/dek:走兼容路径
  if (!S.lib.keys?.contentKey || !S.lib.dek) {
    await legacyConflict(name);
    refreshSaveStatus();
    return;
  }
  /* 没有基线(极老草稿 / 未走过 loadCategory 的实例)时不能假装三方合并:
   * 「云端没有这篇」既可能是删除,也可能是从未存在过,猜错会把已删笔记复活。
   * 退回整包二选一,让用户明确决定。 */
  if (!(cat.base instanceof Map)) {
    await legacyConflict(name);
    refreshSaveStatus();
    return;
  }

  /* ---- 1. 拉云端当前版本并解密 ---- */
  let theirs; let theirsEtag;
  try {
    const got = await API.getCat(name);
    if (!got) {
      if (!S.lib) return;
      S.markDirty(name);
      toast(`「${name}」已在云端被删除,本机改动仍保留在待保存列表`, 'warn');
      refreshSaveStatus();
      return;
    }
    theirs = await V.decryptCategory(S.lib.keys.contentKey, got.bytes);
    theirsEtag = got.etag;
  } catch (e) {
    if (!S.lib) return;
    /* 拉不到/解不开时**绝不**退化成「用我的强制覆盖」:那等于拿本机版本
     * 去盖一个我们根本没看过的云端版本。保留改动,让用户稍后重试。 */
    S.markDirty(name);
    toast(`无法读取「${name}」的云端版本(${e?.message || '网络异常'}),冲突未解决,改动仍保留`, 'error');
    refreshSaveStatus();
    return;
  }
  if (!S.lib) return;

  /* ---- 2. 三方合并 ---- */
  const mine = cat.data;
  const merged = mergeThreeWay(cat.base || null, mine, theirs);
  const genAtStart = S.dirtyGen.get(name);
  const choices = new Map();
  for (let i = 0; i < merged.conflicts.length; i++) {
    if (!S.lib) return; // 弹窗期间被锁屏/远端锁定:直接退出,绝不碰已销毁的 lib
    const c = merged.conflicts[i];
    const title = c.mine?.title || c.theirs?.title || '无标题';
    const pick = await modal({
      type: 'confirm',
      title: `冲突 ${i + 1}/${merged.conflicts.length}:「${title}」`,
      text: `我的版本:${conflictPreview(c.mine)}`
        + `\n云端版本:${conflictPreview(c.theirs)}`
        + '\n\n选「用我的版本」保留本机这一篇;选「用云端版本」放弃本机这一篇;按 Esc 稍后处理(本机改动都还在)。',
      okLabel: '用我的版本',
      cancelLabel: '用云端版本',
    });
    if (pick === null) {
      /* ★ 修复「取消后 4 秒又弹」:这里只重新挂脏标记,**不**排自动保存定时器。
       *   下次用户编辑 / 手动 Ctrl+S 才会再次进入冲突流程。 */
      if (S.lib) S.markDirty(name);
      toast('冲突已挂起:本机改动仍保留,不会自动重试;下次编辑或手动保存会再提示', 'warn');
      refreshSaveStatus();
      return;
    }
    choices.set(c.id, pick ? 'mine' : 'theirs');
  }
  if (!S.lib) return;

  const finalData = finalizeMerge(merged, choices);
  const catNow = S.lib.categoryInfo(name);
  if (!catNow) { if (S.lib) S.markDirty(name); return; }
  /* 合并结果也要过一遍归一化:回收站并集可能超出 TRASH_MAX/TRASH_DAYS,
   * 不清会在下一次保存时把过期/超限条目永久写回云端。 */
  catNow.data = V.normalizeNoteData(finalData);
  catNow.lastSeenEtag = theirsEtag;
  /* 本轮合并的共同祖先是刚读到的云端版本。先把它记为基线:
   * 若下面的写回失败(网络/备份失败),下次再合并时「本机已含云端改动」才不会被
   * 误判成双方各改了一遍;写回成功后 saveCategory 会用最终结果覆盖它。 */
  catNow.base = new Map((theirs.notes || []).map((n) => [
    n.id, { updatedAt: n.updatedAt ?? null, hash: F.noteFingerprint(n) },
  ]));

  /* ---- 3. 写回合并结果(先备份云端那一版,失败就中止) ---- */
  try {
    const r = await S.lib.saveCategory(name, { backupRequired: true });
    if (!S.lib) return;
    if (r?.ok) {
      const clean = S.clearDirtyIfUnchanged(name, genAtStart);
      if (S.lib && !S.dirty.has(name)) {
        cancelDraftTimer(name);
        S.lib.discardDraft(name);
      }
      // 合并期间用户若又改了同一分类,clean=false:只刷新列表,保留编辑框里的新输入;
      // 否则用合并后的 note 重填编辑框,避免下一次「完成」把旧文本再盖回去。
      refreshCategoryAfterReplace(name, { preserveEditor: !clean });
      S.tabs?.send({ type: 'cat-saved', name });
      syncCatCounts([[name, catNow.data?.notes?.length ?? null]]);
      toast(merged.conflicts.length
        ? `「${name}」已按逐篇选择合并保存${clean ? '' : ';你在合并期间的新编辑已保留'}`
        : `「${name}」已自动合并双方改动${clean ? '' : ';你在合并期间的新编辑已保留'}`);
      refreshSaveStatus();
      return;
    }
    if (r?.conflict && round < 2) {
      // 合并期间云端又被写了一次:最多再合两轮,避免无限循环
      return handleConflict(name, round + 1);
    }
    if (S.lib) S.markDirty(name);
    toast(r?.conflict
      ? `「${name}」云端版本又变了,合并结果仍保留在本机;请稍后再保存`
      : `「${name}」没有可保存的数据;已放回待保存列表`, 'error');
  } catch (e) {
    if (!S.lib) return;
    S.markDirty(name);
    toast(`「${name}」合并结果保存失败:${e?.message || e};改动已保留`, 'error');
  }
  refreshSaveStatus();
}

/** 兼容路径:库未完全初始化(或单测 stub)时的整包三选一。
 *  与主路径共享两条纪律:覆盖前要求服务端先备份;选「稍后」不自动重试。 */
async function legacyConflict(name) {
  const choice = await modal({
    type: 'conflict',
    title: `「${name}」在云端已被其他设备修改`,
    text: '云端版本已被其他设备修改。选「用我的版本覆盖」会以服务器当前版本为基线覆盖'
      + '(服务器会先备份它,备份失败则中止);选「以云端版本为准」会放弃本机未保存的改动'
      + '——这份改动不会上传,也不会出现在服务器备份里。',
  });
  if (!S.lib) return; // 弹窗期间锁屏:lib 已销毁,任何后续访问都会 TypeError
  const cat = S.lib.categoryInfo(name);
  if (!cat) return;
  if (choice === 'mine') {
    try {
      const r = await S.lib.saveCategory(name, { force: true, backupRequired: true });
      if (!S.lib) return;
      if (r?.ok) {
        S.tabs?.send({ type: 'cat-saved', name });
        toast(`「${name}」已用本地版本覆盖(云端旧版已备份)`);
      } else {
        S.markDirty(name);
        toast(r?.conflict
          ? `「${name}」云端版本又变了,本次覆盖未生效;已放回待保存列表`
          : `「${name}」没有可覆盖的本地数据;已放回待保存列表`, 'error');
      }
    } catch (e) {
      if (!S.lib) return;
      S.markDirty(name);
      toast(`「${name}」覆盖保存失败:${e.message};已保留在待保存列表`, 'error');
    }
    return;
  }
  if (choice === 'disk') {
    cat.data = null; cat.lastSeenEtag = null; cat.error = null; cat.transient = null;
    S.clearDirty(name);
    const reloaded = S.activeCat === name ? await openCategory(ctx, name) : true;
    if (!S.lib) return;
    if (reloaded) toast(`「${name}」已改为云端版本,本地未保存的改动已放弃`, 'warn');
    return;
  }
  // 稍后:保留改动,但不排 4 秒自动重试(旧实现会立刻再弹)
  if (S.lib) S.markDirty(name);
}

/* ================= 多标签页同步 ================= */

/**
 * 收到别的标签页的通知。
 * ★ 只把消息当作「去重新核对一次」的提示,绝不当权威状态 ——
 *   所以 cats-changed 一律走 rescan()(重新问服务器),不照消息改内存;
 *   这样即便消息是错的(或来自同源的恶意页面),最坏也只是多拉一次数据。
 */
function onTabMessage(msg) {
  // 退出登录是共享的(localStorage 会话),别的标签页锁了,这里也得锁
  // 本标签页已经在锁屏时**不要**再走一遍 lockNow:showLock 会清空 pwInput 与
  // lockErr —— 另一个标签页锁屏时,正在这里敲主密码的人会被清掉重打(2026-10-06 审计 P3)
  if (msg.type === 'locked') {
    if (!S.lib) return;
    // 别的标签页锁了 → 本端也锁。lockNow 会先尽力保存一次,并回传确实没存上的分类数
    // (★ 2026-10-11 审计 P3:此前不看返回值 —— 本端未保存的改动被静默丢弃、用户毫不知情)
    Promise.resolve(lockNow(ctx, { broadcast: false, confirmDiscard: false }))
      .then((res) => {
        const dropped = typeof res === 'number' ? res : (Number(res?.dropped) || 0);
        if (dropped <= 0) return;
        const draftFailed = typeof res === 'object' && res ? (Number(res.draftFailed) || 0) : 0;
        toast(
          draftFailed > 0
            ? `已在别处锁定 · ${dropped} 个分类的改动没能存上,其中 ${draftFailed} 个未能保存草稿`
            : `已在别处锁定 · ${dropped} 个分类的改动没能存上,已留加密草稿`,
          'warn',
        );
      })
      .catch(() => {});
    return;
  }
  if (!S.lib) return;

  if (msg.type === 'cats-changed') { rescanFromTabs(); return; }

  if (msg.type === 'cat-saved') {
    const action = planSavedCategoryAction({
      isKnown: !!S.lib.categoryInfo(msg.name),
      isDirty: S.dirty.has(msg.name),
    });
    if (action === 'ignore') return;
    if (action === 'warn-dirty') {
      // 本地有未保存的改动 → 绝不自动刷新(会把它丢掉),只提前说明会冲突
      toast(`「${msg.name}」已在另一个标签页保存;你这里的改动在保存时会提示冲突`, 'warn');
      return;
    }
    void (async () => {
      const cat = S.lib.categoryInfo(msg.name);
      cat.data = null; cat.lastSeenEtag = null; cat.error = null; cat.transient = null;
      /* ★ 重载**真的成功**才报喜(2026-10-17 审计 P1):openCategory 失败时
       *   只 toast 红条并 return false,不看返回值就会红绿两条一起弹。
       *   旧注释写着「必须 await 重载成功后再报喜」,但 await 只等它返回、
       *   没看它返回什么 —— 与 handleConflict 的 disk 分支同款时序。 */
      const reloaded = S.activeCat === msg.name ? await openCategory(ctx, msg.name) : true;
      if (reloaded) toast(`「${msg.name}」已在另一个标签页更新,已载入最新版本`);
    })();
  }
}

/** 别的标签页增删/改名了分类 → 重新问服务器 */
async function rescanFromTabs() {
  try {
    // ★ 分类清单改了,vault.json 的元信息(置顶/篇数/手动顺序)也必须重拉 ——
    //   rescan() 只重建分类清单、不碰 vaultJson,只 rescan 会让本标签页继续按陈旧的
    //   catMeta 渲染顺序与置顶(2026-09-28 审计 P2)。
    // 两个端点、无数据依赖(一个只重建 categories,一个只整体替换 vaultJson/vaultEtag)
    // → 并行省一半往返(2026-10-06 审计 P3)。
    await Promise.all([S.lib.rescan(), S.lib.refreshVaultMeta()]);
  } catch {
    return; // 网络问题:不打扰用户,下次操作自然会重试
  }
  renderCategoryList(ctx);
  if (S.activeCat && !S.lib.categoryInfo(S.activeCat)) {
    // 本标签页正开着的分类,在别处被删了
    S.activeCat = null; S.activeNoteId = null; S.editing = false;
    $('activeCatName').textContent = '未选择分类';
    renderNoteList(ctx);
    showEmpty('该分类已在另一个标签页被删除');
  }
}

/* ================= 锁屏 ================= */
/* ================= 锁屏 / 解锁 / 建库 ================= */
/* 已迁出到 features/lock.js(依赖 ctx.store / ctx.modal / ctx.saveAll / ctx.stopIdleTimer
 * / ctx.enterApp / ctx.api / ctx.session / ctx.vault / ctx.Library;F.assessPassword 由
 * 该模块直接 import format.js)。
 * 原先的 pendingLockMsg / showLock / lockNow / rememberNow / downloadVaultBackup
 * / doUnlock / doCreateLibrary / resumeSession 定义在这里,现改为 import ——
 * ★ resumeSession 一并迁走:它与解锁同属密钥生命周期,散在两处最容易「一半清了一半没清」。 */

/* ================= 进入应用 ================= */

/* ---- 上次读到哪:解锁后把内容直接摆上来 ---- */

const LAST_READ_KEY = 'jmbiji.lastRead';

/**
 * 读上次的阅读位置。任何形态不对的值一律当成「没有」——
 * 坏数据不该把启动流程带进异常分支。
 * @returns {{cat:string,noteId:string|null}|null}
 */
export function readLastRead() {
  try {
    const raw = localStorage.getItem(LAST_READ_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || typeof v.cat !== 'string' || !v.cat) return null;
    return { cat: v.cat, noteId: typeof v.noteId === 'string' && v.noteId ? v.noteId : null };
  } catch { return null; }
}

/** 记住当前正在读的笔记。复位(null)一律跳过 —— 那不是「用户读到了哪」。
 *  必须走 store.get():状态都在 _state 里,实例上没有字段(代理与原实例都支持 get)。 */
export function rememberRead(store = S) {
  const cat = store.get('activeCat');
  const noteId = store.get('activeNoteId');
  if (!cat || !noteId) return;
  try { localStorage.setItem(LAST_READ_KEY, JSON.stringify({ cat, noteId })); } catch { /* 忽略 */ }
}

/**
 * 分类改名后,把本机那条「上次读到哪」跟着换名。
 *
 * 不跟着改的后果:记录里仍是旧分类名 → 下次进应用时在分类清单里找不到它,
 * 回落到「第一个分类」。降级不会崩,但用户会觉得「阅读位置又丢了」。
 * 只替换 cat 字段,noteId 原样 —— 笔记本身没动,只是它所在的分类换了名字。
 * 记录里不是这个分类就原样不动(不该被别的分类的改名牵连)。
 * @returns {boolean} 是否真的改写了一条记录
 */
export function renameLastReadCat(from, to) {
  if (!from || !to || from === to) return false;
  try {
    const raw = localStorage.getItem(LAST_READ_KEY);
    if (!raw) return false;
    const v = JSON.parse(raw);
    if (!v || v.cat !== from) return false;
    localStorage.setItem(LAST_READ_KEY, JSON.stringify({
      cat: to,
      noteId: typeof v.noteId === 'string' && v.noteId ? v.noteId : null,
    }));
    return true;
  } catch { return false; }
}

/**
 * 进应用该打开哪个分类 —— 纯函数,把三级降级链钉死。
 * @param {string[]} names 视觉顺序的分类名(置顶 → 手动 order → 名称兜底)
 * @param {{cat:string,noteId:string|null}|null} last
 * @returns {string|null} 要打开的分类;null = 一个分类都没有
 *
 *   ① 上次读的分类还在 → 回到它(那篇笔记还在就回到那篇,不在就落到它的顶端)
 *   ② 上次的分类没了(改名/删除/换了个库)→ 第一个分类
 *   ③ 一个分类都没有 → null,由调用方给「新建分类」引导
 */
export function pickRestoreCategory(names, last) {
  if (!names.length) return null;
  if (last && names.includes(last.cat)) return last.cat;
  return names[0];
}

/**
 * 进应用时把内容摆到阅读区:优先回到上次读的那篇,否则打开第一个分类的顶端那篇。
 * @returns {Promise<boolean>} 阅读区是否已经归属到某个分类(false = 调用方该落兜底)
 *
 * ⚠️ 不能写成「没抛错就算成功」。`openCategory` 把**加载失败吞在自己的 catch 里**
 *    (只 toast + 重画分类列表),它**不碰阅读区**;若这里无条件返回 true,调用方的
 *    兜底分支就永不触发 —— 阅读区会**永久停在「正在载入…」**,比原来那句可操作的
 *    「从左侧选择一个分类」更糟(用户既看不到内容,也没有任何东西可点)。
 *    触发场景真实存在:离线打开、网络抖动、本机 vault 缓存里的分类已被别端删掉。
 *    判据取 `activeCat`:openCategory 只在**真正打开成功**后才写它。
 * ⚠️ 判「非空」而不是「等于 cat」:加载慢时用户可能已在侧栏自己点了别的分类,
 *    那时 activeCat 是**他选的那个** —— 那是他想要的,不该被这里判成失败。
 */
export async function restoreReading(ctx) {
  const names = ctx.store.get('lib').sortedCategories();  // 视觉顺序单一来源,与侧栏首行同源
  const last = readLastRead();
  const cat = pickRestoreCategory(names, last);
  if (!cat) return false;
  /* 先把 activeNoteId 摆成记忆里那篇:openCategory 的既定行为是
   * 「列表里还有就保持不动,否则取顶端那篇」——笔记已删的降级由它兜住,
   * 这里不再重复判断一遍(判两处必然有一天会分家)。 */
  ctx.store.set('activeNoteId', last && last.cat === cat ? last.noteId : null);
  await openCategory(ctx, cat);
  return ctx.store.get('activeCat') !== null;
}

/** 记住阅读位置的订阅只注册一次(enterApp 每次解锁都会跑,重复订阅会叠加回调)。 */
let readPosSubscribed = false;

/** 解锁成功后的第一屏:复位 → 定位该读哪篇 → 兜底 → 收尾。
 *  ★ 导出**只为可测**:这条链路的每一步顺序错了界面都会对不上,而此前它一行都没被
 *    覆盖 —— 那 14 条用例只到 `restoreReading` 为止,壳子里的接线是裸的。 */
export async function enterApp() {
  $('lock').hidden = true;
  $('app').hidden = false;
  $('searchBox').value = '';
  $('searchPanel').hidden = true;
  renderCategoryList(ctx);
  /* ★ 进应用 = 锁屏态结束,必须显式复位 lockMode。
   *   store.js 的契约写的是「进应用后为 null」,但此前**只有 showLock 会写这个字段,
   *   没有任何地方清过它** —— 于是 2026-09-29 加的 P3 全局快捷键守卫
   *   (lockMode 非空就整类 return)会让解锁一次之后 Ctrl+K / Ctrl+S / Ctrl+Enter /
   *   J/K / Alt+↑↓ **全部永久失效**。真机 S0【14】的 Ctrl+K / Alt+↓ 正对照当场抓到。 */
  S.lockMode = null;
  /* 新会话开始:「登录已失效」的提示额度恢复(上一次是上一条会话的事) */
  authLostNotified = false;
  backupWarned = false;
  /* 上一条会话失败留下的重试按钮/定时器不能跨会话存在 */
  clearSaveRetry();
  /* 先复位:解锁有可能是「换了个库」,上一条会话的分类/笔记若留着,界面会显示成
   * 新库里某个同名分类的内容。复位之后再按**当前库**重新定位该读哪篇。 */
  S.activeCat = null;
  S.activeNoteId = null;
  S.editing = false;
  renderNoteList(ctx);
  if (!readPosSubscribed) {
    readPosSubscribed = true;
    /* 所有改变「正在读哪篇」的路径都会写 activeNoteId(点列表 / J / K / 滑动翻篇 /
     * 换分类 / 删除后自动选相邻),订阅这一处就全覆盖,不必在每个入口各写一遍。 */
    S.subscribe('activeNoteId', () => rememberRead());
  }
  const names = S.lib.sortedCategories();
  /* 有分类时先给一句过渡文案再异步打开 —— 否则会先闪一下「从左侧选择一个分类」,
   * 用户刚看完那句,内容又跳出来了。 */
  if (names.length) showEmpty('正在载入…');
  /* 2026-09-29 用户反馈:电脑版、手机版打开都是一片空白 +「从左侧选择一个分类」——
   * 等于每次进来都要自己重新找一遍位置。现在直接摆上:上次读的那篇 / 第一个分类的顶端。 */
  if (!await restoreReading(ctx)) {
    /* 兜底必须分两种 —— 它们对用户是**完全不同的处境**:
     *   · 一个分类都没有 → 确实没东西可打开,给「新建分类」
     *   · 有分类却没打开 → 载入失败(离线 / 网络抖动 / 该分类已在别端删掉)。
     *     少了这一支,上面那句「正在载入…」就会一直挂着:用户既看不到内容,
     *     屏幕上也没有任何东西可点 —— 比改动前那句可操作的提示更糟。 */
    if (names.length) {
      showEmpty('内容没能载入,可重试或从左侧选择其他分类', {
        label: '重试',
        fn: async () => {
          if (!await restoreReading(ctx)) ctx.toast('仍然打不开:网络不通,或该分类已不存在', 'error');
        },
      }, 'sparkle', '点左上角的菜单按钮打开分类列表');
    } else {
      showEmpty('还没有分类,先建一个', { label: '新建分类', fn: () => addCategory(ctx) });
    }
  }
  refreshSaveStatus();
  startIdleTimer();
  refreshExportDue(ctx);
  // 不 await:草稿恢复是解锁后的补救动作,不能挡住主界面渲染
  offerDraftRecovery();
}

/**
 * 解锁后检查 IndexedDB 里的本地草稿(保存失败 / 锁屏 / 杀进程留下的)。
 * 与云端逐字节相同 → 静默丢弃;不同 → 问用户「恢复 / 保留 / 丢弃」。
 * 恢复时把「草稿基于的旧 etag」一并还原:若云端已变,保存会走 412 → 三方合并,
 * 绝不用草稿的旧内容静默盖掉别端的新改动。
 */
async function offerDraftRecovery() {
  if (!S.lib) return;
  let drafts = [];
  try { drafts = await S.lib.listDrafts(); } catch { return; }
  for (const meta of drafts) {
    if (!S.lib) return;
    if (!S.lib.categoryInfo(meta.cat)) {
      await S.lib.discardDraft(meta.cat); // 分类已被删,草稿没有落点
      if (!S.lib) return;
      continue;
    }
    const draft = await S.lib.readDraft(meta.cat);
    if (!S.lib) return;
    if (!draft) continue;
    let serverData;
    try {
      serverData = await S.lib.loadCategory(meta.cat);
    } catch {
      if (!S.lib) return;
      continue; // 读不到云端就保留草稿,下次再问;别让用户拿草稿去盖一个未知版本
    }
    if (!S.lib) return;
    if (JSON.stringify(serverData) === JSON.stringify(draft.data)) {
      await S.lib.discardDraft(meta.cat); // 草稿与云端一致,没有可恢复的东西
      if (!S.lib) return;
      continue;
    }
    const when = fmtTime(draft.savedAt || Date.now());
    /* 解锁后用户可能已经先写了几行;此时直接恢复会把新输入盖掉。
     * 明确告知并让用户选择,默认文案不再是「无条件恢复」。 */
    const dirtyNow = S.get('dirty').has(meta.cat);
    const restore = await modal({
      type: 'confirm',
      danger: dirtyNow,
      title: `发现「${meta.cat}」的本地草稿`,
      text: `${when} 有 ${draft.data.notes.length} 篇未保存的改动留在这台设备上。`
        + (dirtyNow
          ? '\n\n当前分类还有未保存的新编辑;恢复草稿会覆盖这些新编辑。'
          : '')
        + '\n恢复会把草稿写回云端(服务器会先备份当前版本);若这期间其他设备也改过,会进入逐篇合并,不会静默覆盖。',
      okLabel: dirtyNow ? '覆盖并恢复' : '恢复草稿',
    });
    if (!S.lib) return;
    if (restore === null) break; // Esc = 这次先不处理;不要紧接着再弹下一个,把选择权还给用户
    if (restore) {
      const cat = S.lib.categoryInfo(meta.cat);
      if (!cat) continue;
      cat.data = draft.data;
      /* 保留草稿当时的 etag:云端没变 → 直接保存成功;云端变了 → 412 → 三方合并。
       * 没有 etag(极老草稿)时给一个不可能匹配的哨兵,同样走冲突而不是 force 覆盖。 */
      cat.lastSeenEtag = draft.etag || 'stale-local-draft';
      cat.base = Array.isArray(draft.base) ? new Map(draft.base) : null;
      markDirty(meta.cat);
      // 先把当前视图换成草稿内容(编辑态也要重填),再走保存;否则界面上还是旧正文。
      refreshCategoryAfterReplace(meta.cat);
      await saveAll();
      if (!S.lib) return;
      /* 保存可能失败/冲突/被 Esc 挂起:只有真的不脏了才报「已恢复并保存」。 */
      if (S.get('dirty').has(meta.cat)) {
        toast(`草稿已恢复到「${meta.cat}」,但尚未保存成功;改动仍留在本机`, 'warn');
      } else {
        toast(`已恢复并保存「${meta.cat}」的本地草稿`);
      }
      continue;
    }
    const drop = await modal({
      type: 'confirm', danger: true,
      title: '这份本地草稿怎么处理?',
      text: '选「丢弃草稿」会永久删除它;选「取消」则保留,下次解锁再提醒。',
      okLabel: '丢弃草稿',
    });
    if (!S.lib) return;
    if (drop) {
      await S.lib.discardDraft(meta.cat);
      if (!S.lib) return;
      toast('本地草稿已丢弃');
    }
  }
}

/**
 * 空状态文案 + 可选引导按钮:没有分类/笔记时直接把下一步递到用户手上,
 * 而不是只留一句让人自己找入口的提示。
 */
/**
 * 空状态:一个图标 + 一句说明 + (可选)一个入口按钮。
 * 图标现在由这里注入 —— 原先 CSS 的 .empty::before 里写死了一个 ❖ 字符,
 * 文案与按钮却在这里,同一个视觉组件散在两处;而 ❖ 属 Unicode 装饰符,
 * 与本项目的描边图标体系不是一套质感。现在统一走 ICON。
 * @param {string} text 说明文案
 * @param {{label:string, fn:Function}|null} [action] 引导按钮(没有就只显示文案)
 * @param {string} [iconKey] ICON 内的键名,默认 sparkle
 */
function showEmpty(text, action, iconKey = 'sparkle', mobileHint = null) {
  const box = $('emptyState');
  box.hidden = false;
  $('readView').hidden = true;
  $('editView').hidden = true;
  box.textContent = '';
  const deco = document.createElement('div');
  deco.className = 'empty-deco';
  deco.innerHTML = ICON[iconKey] || ICON.sparkle;
  box.appendChild(deco);
  const p = document.createElement('p');
  p.textContent = text;
  box.appendChild(p);
  /* ★ 窄屏补一句方位引导(2026-10-11):文案里的「从左侧选择」在手机上指向一个**不存在**
   *   的位置 —— ≤760px 时侧栏是抽屉、默认 translateX(-104%) 藏在屏幕外,用户既看不到
   *   「左侧」也找不到入口。宽屏不追加(那里「左侧」是有效指引)。
   *   判据走 matchMedia;老环境/离线测试替身没有它时静默不追加 —— 增强项不能反伤主流程。 */
  if (mobileHint && isNarrowViewport()) {
    const sub = document.createElement('p');
    sub.className = 'empty-sub';
    sub.textContent = mobileHint;
    box.appendChild(sub);
  }
  if (action) {
    const b = document.createElement('button');
    b.className = 'btn primary';
    b.textContent = action.label;
    b.addEventListener('click', action.fn);
    box.appendChild(b);
  }
}

/* ================= 左侧:分类 + 笔记列表 ================= */
/* 已迁出到 features/sidebar.js(依赖 ctx.store / ctx.icons / ctx.toast / ctx.modal
 * / ctx.showEmpty / ctx.closeDrawer / ctx.fmtTime,以及 note.js 的 ctx.addNote /
 * ctx.renderReadView / ctx.moveNote / ctx.toggleNotePin)。
 * 原先的 clickable / renderCategoryList / openCategory / addCategory / renameCategory
 * / deleteCategory / activeNoteData / renderNoteList / openNote / moveNoteSelection
 * 定义在这里,现改为 import —— 调用点名保持不变。
 * ★ 与 note.js 互为依赖,靠 ctx 解开循环:两个模块都不 import 对方,由本文件组装。 */
/* ================= 阅读 / 编辑 / 笔记增删排序 ================= */
/* 已迁出到 features/note.js(依赖 ctx.store / ctx.icons / ctx.toast / ctx.modal
 * / ctx.activeNoteData / ctx.renderNoteList / ctx.openNote / ctx.markDirty / ctx.saveAll
 * / ctx.copyText / ctx.showEmpty / ctx.fmtTime / ctx.renderMarkdown;F.sortNotes 与
 * F.orderBetween 由该模块直接 import format.js)。
 * 原先的 renderReadView / renderReadAttachments / toggleAttachmentImage / guessMime
 * / copyWholeNote / enterEditMode / collectEditChanges / exitEditMode / renderEditAttachments
 * / addAttachments / addNote / deleteNote / toggleNotePin / moveNote 定义在这里,现改为 import。
 * ★ note.js 与 sidebar.js 互为依赖,靠 ctx 解开循环(见 sidebar.js 顶部的说明)。 */
/* ================= 搜索 ================= */
/* 已迁出到 features/search.js(依赖 ctx.store / ctx.openNote / ctx.renderCategoryList
 * / ctx.clickable;findMatches 与 renderSearchResult 由该模块直接 import search.js)。
 * 原先的 searchSeq 与 runSearch 定义在这里,现改为 import —— 调用点名保持不变。 */
/* ================= 自动锁屏 ================= */

const IDLE_EVENTS = ['pointerdown', 'keydown', 'wheel'];

function resetIdleTimer() {
  if (S.settings.autoLockMinutes <= 0 || !S.lib) return;
  clearTimeout(S.idleTimer);
  /* ★ 走 autoLock(ctx) 而不是裸 lockNow(ctx)(2026-10-12 全站审计 P1):
   *   裸调用会走 lockNow 的默认 confirmDiscard:true —— 有未保存改动时弹确认框,
   *   而人不在场时那个框永远没人点 ⇒ 屏幕一直不锁、明文留在屏幕上,
   *   这里却已经报了「已自动锁屏」。autoLock 用 confirmDiscard:false 并如实报数。 */
  S.idleTimer = setTimeout(() => { autoLock(ctx); }, S.settings.autoLockMinutes * 60 * 1000);
}
function startIdleTimer() {
  stopIdleTimer();
  for (const ev of IDLE_EVENTS) document.addEventListener(ev, resetIdleTimer, { passive: true });
  resetIdleTimer();
}
function stopIdleTimer() {
  clearTimeout(S.idleTimer);
  for (const ev of IDLE_EVENTS) document.removeEventListener(ev, resetIdleTimer);
}

/* ================= 最近删除 / 密码生成器 / 导出 .md ================= */
/* 已迁出到 features/data.js(依赖 ctx.modal / ctx.markDirty / ctx.renderNoteList
 * / ctx.activeNoteData / ctx.copyText / ctx.downloadBytes;F.TRASH_DAYS 与
 * F.genPassword 由该模块直接 import format.js)。
 * 原先的 scheduleClipboardWipe / refreshExportDue / openTrash / restoreFromTrash
 * / purgeFromTrash / exportNoteMd / openPwGenerator 定义在这里,现改为 import。 */
/* ================= 设置 ================= */

function loadSettings() {
  try {
    const raw = localStorage.getItem('jmbiji.settings');
    if (raw) S.settings = { ...S.settings, ...JSON.parse(raw) };
  } catch { /* 忽略 */ }
  /* 取值必须落在 <select> 的选项里(0/5/15/30):脏值(手改 localStorage、旧版本
   * 遗留)会让界面显示空白但仍按脏值生效,更糟的是 "abc" → setTimeout(NaN)=0ms
   * → 进应用一点就锁死(2026-10-06 审计 P3) */
  const autoLockRaw = Number(S.settings.autoLockMinutes);
  const autoLockMin = [0, 5, 15, 30].includes(autoLockRaw) ? autoLockRaw : 0;
  if (autoLockMin !== autoLockRaw) S.settings = { ...S.settings, autoLockMinutes: autoLockMin };
  // ⚠️ 原来这里还有一句 $('autoLock').value = ...:侧栏那个 <select> 已在
  // 2026-10-24 移入设置面板(设置散落三处的可发现性问题),元素整个删掉。
  // 脏值收敛照旧(防 setTimeout(NaN)=0ms 一点就锁死),只是不再有 DOM 可镜像。
  $('rememberDevice').checked = S.settings.rememberDevice !== false;
}
function saveSettings(patch) {
  // 整体换新(store.js 的硬性要求:凡是有人 subscribe 的字段必须换新对象)
  S.settings = { ...S.settings, ...(patch || {}) };
  try { localStorage.setItem('jmbiji.settings', JSON.stringify(S.settings)); } catch { /* 忽略 */ }
  startIdleTimer();
}

/** 勾选/取消「记住本设备」。取消时立刻把已存的会话删掉,不给「取消了其实还留着」留余地。 */
function saveRememberPref() {
  S.settings = { ...S.settings, rememberDevice: $('rememberDevice').checked };
  try { localStorage.setItem('jmbiji.settings', JSON.stringify(S.settings)); } catch { /* 忽略 */ }
  if (!S.settings.rememberDevice) clearSession();
}

/* ================= 修改主密码 ================= */

async function changePassword() {
  if (!S.lib) return;
  const pw = await modal({ type: 'prompt', title: '修改主密码', label: `新密码(至少 ${F.PASSWORD_MIN_LEN} 位)`, password: true, text: '只重包数据钥匙,笔记文件一个字节都不会重传。完成后会提示保存新的恢复钥匙;旧 vault.json 副本仍然有效,必须销毁。' });
  if (pw == null) return;
  const policy = F.assessPassword(pw);
  if (!policy.ok) { toast(policy.msg, 'error'); return; }
  const pw2 = await modal({ type: 'prompt', title: '再输一遍新密码', password: true });
  if (pw2 == null) return;
  if (pw !== pw2) { toast('两次输入不一致', 'error'); return; }
  try {
    const json = await S.lib.changeMasterPassword(pw);
    // 改密码换了鉴权令牌(DEK 不变)。本机记住的会话必须同步更新,
    // 否则下次打开会拿旧令牌去请求 → 401 → 被迫重输主密码(等于白记了)。
    rememberNow(ctx, S.lib.dek, API.getToken());
    S.set('vaultJson', json);
    S.set('vaultEtag', S.lib.vaultEtag);
    /* SW 里的 /api/vault 还是旧版:清掉再联网取一次,否则离线重载时
     * 旧 vault + 旧密码仍能解锁缓存里的分类。 */
    await refreshVaultCache(ctx);
    // 不再静默下载:旧副本仍然有效,先讲清风险,再由用户点击决定要不要新钥匙
    await offerVaultBackup(ctx, json, 'password');
  } catch (e) {
    toast(`修改失败:${e.message}`, 'error');
  }
}

/* ================= 全库备份(导出 / 恢复) ================= */

/** 人类可读的体积 */
function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${i === 0 || v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** 用已有 URL(通常是 objectURL)触发一次下载。
 *  ★ 2026-10-11 审计 P3:这段「建锚点 → append → click → remove」此前在 note.js 里内联
 *    写着。统一到这里:部分浏览器要求锚点在文档里才认 download,所以先 append 再点;
 *    测试替身没有 body 时退化为直接 click。**URL 生命周期由调用方管**(本函数不 revoke)。 */
function downloadUrl(url, fileName) {
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  if (document.body && typeof document.body.appendChild === 'function') {
    document.body.appendChild(a);
    a.click();
    a.remove();
  } else {
    a.click();
  }
}

/** 字节流下载:委托 downloadUrl —— 它那版**把锚点 append 进文档**才 click,
 *  部分浏览器不认脱离文档的锚点(裸 click 拿到空文件或毫无反应)。
 *  这里只负责造 objectURL 与按时 revoke(大包要给足时间,提前 revoke 会是空文件)。
 *  2026-10-17 审计 P2:此前这里另写了一份不 append 的锚点逻辑,与 downloadUrl 并存,
 *  而 downloadUrl 的注释早就把那个坑记下来了。 */
function downloadBytes(bytes, fileName, mime = 'application/zip') {
  /* ★ 与 downloadUrl 走同一条「建锚点 → 进文档 → click」路径(2026-10-12 全站审计):
   *   此前本函数与 lock.js 的 vault.json 备份各写了一份内联锚点,行为还不一样
   *   (downloadUrl 会 append 到文档、这两处不会)。note.js 早已收敛到 ctx.downloadUrl,
   *   这里补齐,只剩一条实现。URL 生命周期仍由本函数管(大包必须给足读走的时间)。 */
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  downloadUrl(url, fileName);
  // 大包要给足时间让浏览器读走;提前 revoke 会得到一个空文件
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function exportFullBackup() {
  if (!S.lib) return;
  try {
    const { bytes, counts } = await S.lib.exportBackup({
      // 先把真实体积摆出来再决定 —— 个人库也可能上百 MB,手机上有内存压力
      onPlan: (plan) => modal({
        type: 'confirm',
        title: '导出全库',
        text: `${plan.cats} 个分类 · ${plan.blobs} 张图片 · 约 ${fmtBytes(plan.bytes)}\n\n`
          + '包里是 vault.json、全部分类密文与全部附件(全程不解密,仍然是密文)。\n'
          + '⚠️ 拿到这个包的人不受访问密钥门与限流保护,请放在不会外泄的位置。',
      }),
      onProgress: ({ done, total }) => {
        // 上限 99%:导出期间对象可能被别的设备删掉,分母是计划值 → 不封顶会永远差一点
        const pct = total ? Math.min(99, Math.round((done / total) * 100)) : 0;
        setStatus(total ? `导出中 ${pct}%` : '导出中…', 'busy');
      },
    });
    downloadBytes(bytes, F.backupArchiveName());
    saveSettings({ lastExportAt: Date.now() });
    $('btnExport').classList.remove('due');
    /* authoritative:true —— 上一句 onProgress 写过 rank=2 的 busy,
     * 非权威的 'ok' 会被 statusAllowsOverride 拒掉 → 状态栏永久卡「导出中 100%」
     * (与 importFromBackup 的 refreshSaveStatus 同一处置,2026-10-06 审计 P2) */
    setStatus('已导出', 'ok', true);
    toast(`全库备份已下载:${counts.cats} 个分类 / ${counts.blobs} 张图片(约 ${fmtBytes(counts.bytes)})`);
  } catch (e) {
    refreshSaveStatus();
    if (e.code === 'cancelled') return;
    toast(`导出失败:${e.message}`, 'error');
  }
}

async function importFromBackup(file) {
  if (!S.lib) return;
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch (e) {
    toast(`读取文件失败:${e.message}`, 'error');
    return;
  }
  const yes = await modal({
    type: 'confirm',
    title: '从备份恢复',
    text: `把「${file.name}」里的内容补进当前库:缺失的分类与图片会被恢复,`
      + '已存在的一律跳过、绝不覆盖。继续?',
  });
  if (!yes) return;

  setStatus('恢复中…', 'busy');
  try {
    const r = await S.lib.importBackup(bytes, ({ i, n }) => {
      setStatus(n ? `恢复中 ${i}/${n}` : '恢复中…', 'busy');
    });
    const parts = [];
    if (r.vaultCreated) parts.push('库钥匙已建立');
    parts.push(`分类 +${r.catsAdded.length}`);
    if (r.catsSkipped.length) parts.push(`跳过已存在 ${r.catsSkipped.length}`);
    parts.push(`图片 +${r.blobsAdded}(去重 ${r.blobsExisted})`);
    if (r.failed.length) parts.push(`失败 ${r.failed.length}`);

    if (r.vaultCreated) {
      // 恢复出来的库,钥匙来自备份包 —— 当前会话的令牌与它对不上,必须重新解锁。
      // 且 S.vaultJson 还是旧的,得让 boot() 重新拉一次,否则解锁会读到「已损坏」。
      S.vaultJson = null;
      S.vaultEtag = null;
      await lockNow(ctx, { broadcast: false });
      await boot(ctx);   // 重跑启动流程(见 features/shell.js 的 boot 说明)
      toast(`恢复完成(${parts.join(', ')})。请用这份备份对应的主密码解锁`, 'warn');
      return;
    }
    await S.lib.rescan();
    renderCategoryList(ctx);
    refreshSaveStatus();
    toast(`恢复完成:${parts.join(', ')}`);
  } catch (e) {
    refreshSaveStatus();
    toast(`恢复失败:${e.message}`, 'error');
  }
}

/* ================= 深浅色主题 ================= */
/* 已迁出到 features/theme.js(零 store 依赖,只依赖 ctx.dom / ctx.icons)。
 * 原先的 THEME_KEY / loadThemePref / setThemePref / applyTheme / initTheme
 * 五个定义在这里,现改为从模块 import(见文件顶部 import 区)——
 * 调用点名保持 applyTheme/initTheme 不变。 */

/** 移动端抽屉收起。桌面同样无害(没有 open 类,backdrop 本来就 hidden)。 */
function closeDrawer() {
  const sb = $('sidebar');
  if (sb) sb.classList.remove('open');
  const bd = $('sideBackdrop');
  if (bd) bd.hidden = true;
  const menu = $('btnMenu');
  if (menu) menu.setAttribute('aria-expanded', 'false');
}

/* ================= 启动与事件绑定 ================= */
/* 已迁出到 features/shell.js(启动编排 boot / 事件绑定 bindEvents / 入口 start)。
 * 新增 DOM 事件监听一律加在 shell.js;此处只保留共享基础设施与 ctx 组装。
 *
 * 入口接线(public/js/main.js):
 *     import { start } from './features/shell.js';
 *     import { ctx } from './ui.js';
 *     start(ctx);
 * 让 main.js 负责「组装 + 启动」这两步,ui.js 就不必再持有启动知识。 */

/** 组装好的注入包:交给 features/shell.js 的 start() 用。
 *  ⚠️ 导出的是**原始 store**(在 ctx.store 上),不是本文件那个 Proxy S ——
 *     外部(含所有 feature)一律用 ctx.store.get('x') 读,属性赋值写。 */
/* 导出 handleConflict 仅为了可测:它「按 saveCategory 返回值分流」的判定写错了
 * 也不会有任何报错,只会静默失效(2026-09-29 审计 P2-9:覆盖失败仍弹绿字、
 * 改动静默脱离保存队列)。tests/dialog.test.mjs 钉住这条分流。 */
/* saveAll / markDirty 仅为了可测:「锁定必须等到在途保存结束」「分类被别端删除
 * 必须提示」这两条不变量跨 ui.js ↔ features/lock.js,离线测试要能直接驱动它们
 * (与 handleConflict 同一理由:唯一验法是把真实接线跑起来)。 */
/* syncCatCounts 仅为了可测:它「把哪些分类攒进这一次批量写」的组包逻辑写错了
 * 不会报错,只会静默少写(分类名是 __proto__ 时尤其隐蔽) —— tests/save-pipeline 钉住。 */
export { ctx, handleConflict, saveAll, markDirty, syncCatCounts };

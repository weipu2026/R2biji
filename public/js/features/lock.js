/* ============================================================
 * feature: 锁屏 / 解锁 / 建库 / 「记住本设备」
 * ------------------------------------------------------------
 * 从 ui.js 的「锁屏」「『记住本设备』」「解锁 / 建库」三个区块原样迁出。
 *
 * ★ 安全不变量(改动前必读):
 *   锁定 = 丢弃 Library 实例 → 密钥与全部明文一起释放。以下三条缺一不可:
 *     ① S.lib.destroy() 且置 null(vaultlib 侧清空内存中的子密钥)
 *     ② API.clearToken()(否则刷新后还能请求)
 *     ③ clearSession()(否则「锁定」形同虚设:刷新一下又自动进去了)
 *   同时必须清掉挂起的定时器(autoSaveTimer / statusTimer / idleTimer)——
 *   会话结束后不该再有任何计时逻辑跑起来。
 *
 * 依赖(经 ctx 注入):
 *   - dom.byId(id)            取元素
 *   - toast(msg,kind)         轻提示
 *   - modal(opts)             通用对话框(未保存改动的二次确认)
 *   - store                   会话态(读写 lib/vaultJson/settings/lockMode/dirty/tabs)
 *   - saveAll()               锁定前尽力保存
 *   - resetStatusPriority()   回到锁屏要清状态栏粘性(否则下次解锁首条 ok 被拦)
 *   - stopIdleTimer()         停掉空闲计时
 *   - enterApp()              解锁成功后进入应用
 *   - onLocked()              锁定后由宿主做的事(本项目:无需额外动作)
 *   - api                     { setToken, clearToken, createVaultJson }
 *   - session                 { saveSession, clearSession }
 *   - vault                   { unlockVault, deriveAllKeys, createVault, dekMatchesVault }
 *   - format                  { assessPassword }(纯函数,也可直接 import)
 *   - Library                 建库 / 解锁时构造实例
 * ============================================================ */
import * as F from '../format.js';

/** 恢复会话失败时要在锁屏上说明的原因,由 showLock 消费一次后清空 */
let pendingLockMsg = null;

/** 用户**主动点击**触发的库信息补拉超时。比启动探测的 10s 更宽松:那 10s 是为了
 *  「断网时别让锁屏转两分钟」,而这里用户已经点了一次按钮、明确表达了「现在就试」,
 *  值得多等一会儿 —— 办公网首次 TLS 握手 / 代理预热常常正好卡在 10~20s 之间
 *  (2026-10-12 真机反馈的那次失败就是启动探测超时)。 */
const RELOAD_TIMEOUT_MS = 20_000;

export function showLock(ctx, mode) {
  const S = ctx.store;
  const $ = (id) => ctx.dom.byId(id);
  /* ★ 必须先关掉共用 <dialog>(2026-10-06 审计 P1):它被 showModal() 放进
   *   top layer,渲染层级在 #lock **之上**,而 #app 只是 hidden ——
   *   于是「最近删除」的笔记标题/分类名、随机密码生成器已生成的密码、
   *   「移动到其他分类」的分类清单会**浮在锁屏上方**直接可读。
   *   dialog.close() 会让 modal() 的 Promise 落定 null(其 close 处理器已就位),
   *   语义正确(用户没做任何选择)。 */
  const dlg = $('modal');
  if (dlg && dlg.open) dlg.close();
  $('app').hidden = true;
  $('lock').hidden = false;
  $('lockErr').hidden = true;
  // 回到锁屏 = 上一会话彻底结束,状态栏的粘性优先级一并清零,
  // 否则下次解锁后第一次「已保存」会被上一轮的 error 拦掉
  ctx.resetStatusPriority();
  if (pendingLockMsg) {
    $('lockErr').textContent = pendingLockMsg;
    $('lockErr').hidden = false;
    pendingLockMsg = null;
  }
  const loading = mode === 'loading';
  $('lockLoading').hidden = !loading;
  $('lockForm').hidden = loading;
  $('rememberDevice').checked = S.get('settings').rememberDevice !== false;
  const isSetup = mode === 'setup';
  $('pwConfirmField').hidden = !isSetup;
  $('pwBtn').textContent = isSetup ? '创建笔记库' : '解锁';
  const importBtn = $('btnImportVault');
  if (importBtn) importBtn.hidden = !isSetup; // 单把钥匙只能往「服务器还没有库」时导入
  const hint = $('pwHint');
  hint.hidden = !isSetup;
  hint.textContent = '';
  hint.className = 'pw-hint';
  if (isSetup) {
    $('pwInput').placeholder = '设定主密码';
    $('pwInput').value = '';
    $('pwConfirm').value = '';
  } else {
    $('pwInput').placeholder = '主密码';
    $('pwInput').value = '';
  }
  $('pwInput').focus();
  S.set('lockMode', mode);
}

/**
 * 会话销毁:把「锁定必毁全部明文」这条安全不变量收敛到一处。
 * ★ 抽成纯函数(只依赖 store + 两个注入点)是为了**可单测** ——
 *   真机护栏只能观测到「视图切到锁屏 / 刷新后不回应用」,
 *   而「lib 是否真的被销毁、密钥是否还留在内存」是内存状态,
 *   行为层看不见,只能靠单测断言(见 tests/lock.test.mjs)。
 *
 * 顺序有讲究:先把 lib 置 null(后续任何异步回调读到的都是 null),再清令牌与会话。
 * @returns {boolean} 是否确实销毁了一个活动会话
 */
export function releaseSession(store, { api, session }) {
  const lib = store.get('lib');
  // ★ 释放 Library 之前,把它手里**最新**的那份 vault.json(和 etag)交还给会话态。
  //   store.vaultJson 只在 boot 时拉过一次;而改主密码(换 KDF 盐与 wrap)、
  //   调序/置顶(只改 catMeta)都只更新 Library 自己那份副本 —— 不交还的话,
  //   「锁定 → **原地**解锁(不刷新页面)」会拿旧 wrap 去解新密码(报「主密码错误」,
  //   再用旧密码试则是 401),或拿旧 catMeta 渲染出过期的顺序/置顶。
  //   (2026-09-28 真机探针实测;同源的另一半在 ui.js 的 rescanFromTabs。)
  if (lib) {
    if (lib.vaultJson) store.set('vaultJson', lib.vaultJson);
    if (lib.vaultEtag) store.set('vaultEtag', lib.vaultEtag);
  }
  if (lib) { lib.destroy(); store.set('lib', null); }
  api.clearToken();
  // 锁定 = 忘掉本机记住的会话(真正的「退出登录」)。不清的话「锁定」形同虚设:
  // 刷新一下又自动进去了。想再次免密,解锁时勾着「记住本设备」即可。
  session.clearSession();
  store.patch({ activeCat: null, activeNoteId: null, editing: false });
  store.clearAllDirty(); // 走 store 的既有 API(直写容器会绕过它的维护逻辑)
  for (const url of store.get('objectUrls').values()) URL.revokeObjectURL(url);
  store.get('objectUrls').clear();
  // ★ 必须连自动保存定时器一起清。dirty.clear() 后挂起的 4 秒定时器到点仍会跑
  //   saveAll();虽然 saveAll 开头的 `if (!lib) return` 兜住了「锁屏后不写数据」,
  //   但定时器本身不该在会话结束后继续存在 —— 它会在用户已回到锁屏界面时触发
  //   一次网络/状态逻辑,属计时器泄漏。
  clearTimeout(store.get('autoSaveTimer'));
  store.set('autoSaveTimer', null);
  clearTimeout(store.get('statusTimer'));
  store.set('statusTimer', null);
  /* ★ 锁定 = 明文全部离开内存,DOM 也不例外(2026-10-06 审计 P1)。
   *   lib.destroy() 只丢密钥与解密后的数据结构;可 #readBody(当前笔记全文)、
   *   #editBody / #editTitle(未提交的编辑内容)、#searchPanel(搜索结果片段)、
   *   #noteList(分类下全部标题)这些**明文节点仍留在页面里**,
   *   而 #app 只是 hidden —— 谁都能在解锁前把它们读回来(截图、扩展、
   *   DevTools 残留脚本)。与 lock.js 开头「锁定 = 丢弃 Library 实例(密钥与明文
   *   一起释放)」的不变量对齐。 */
  for (const id of ['readBody', 'readTitle', 'readMeta', 'editBody', 'editTitle',
    'searchPanel', 'noteList', 'readAtts', 'editAtts']) {
    // document 不存在(Node 侧的会话态测试)时跳过 —— 清理明文是浏览器侧的责任
    const el = typeof document === 'undefined' ? null : document.getElementById(id);
    if (el) el.textContent = '';
  }
  // 清理进行中被锁定:旧清理会被 Library.destroyed 守卫中止,但这枚 UI 标志
  // 属于当前会话,必须一起复位,否则解锁后第一次自动保存会永远被冻结。
  store.set('cleanupBusy', false);
  return !!lib;
}

/**
 * 锁定 = 退出登录。
 * @param {{broadcast?:boolean, confirmDiscard?:boolean}} [opt]
 *   broadcast:false      = 收到别的标签页的「锁定」通知,不再回声;
 *   confirmDiscard:false = 远端锁定(另一端已结束会话)不弹确认直接锁;
 *                          老板键同样传 false —— 确认框的「取消」分支会把它废掉。
 * @returns {Promise<{dropped:number,drafted:number,draftFailed:number,draftTotal:number}|undefined>}
 *   dropped = 锁后仍未存到服务器的分类数(0 = 全都存上了);drafted/draftFailed = 本地加密草稿的
 *   真实写入结果,调用方必须按它说话,不能把「没存上服务器」误说成「已留草稿」。用户在确认框里
 *   选了「暂不锁定」时返回 undefined(什么都没发生)。
 */
export async function lockNow(ctx, { broadcast = true, confirmDiscard = true } = {}) {
  const S = ctx.store;
  if (S.get('dirty').size > 0) {
    /* ★ 必须等**在途**保存真的跑完(2026-10-06 审计 P1 数据丢失):
     *   此前这里 `await ctx.saveAll()`,而 saveAll 在 S.saving 为真时是
     *   「置 resavePending 后立即 return」—— await 等到的是 undefined。
     *   于是确认框一关就 releaseSession → lib.destroy()(keys 置 null),
     *   在途的 saveCategory 读到 null 抛 TypeError,被 saveAll 的 catch 吞成
     *   「保存失败」,而脏标记已被清空 ⇒ 未保存改动静默消失。
     *   现在 await 的是 S.savePromise(同一轮保存的 promise):等它落地,
     *   它自己会把「会话已销毁 → 不再写、不算失败」处理好。 */
    /* ★ 紧急锁定(老板键 / 远端锁定)必须先关掉共用弹窗(2026-10-17 审计 P2):
     *   saveAll 可能正阻塞在冲突弹窗上(handleConflict 在等用户选),不关的话
     *   这里 await 到的是那枚永远不落定的 promise —— 连「有人走过来」时的
     *   紧急锁定都要等用户先手工解决冲突才生效,而慢一秒都是事故。
     *   close() 会让弹窗走它自己的 close 路径落定 null,handleConflict 的
     *   else 分支随即执行(那里有 S.lib 存活判据),saveAll 收尾后这里才继续。
     *   副作用是好的:该分类因此重新进入脏集,下面的 dropped 计数也才准确。
     *   ⚠️ 走 ctx.dom.byId 而不是 document.querySelector:后者在测试 DOM 桩里
     *      不存在,而这里要被真跑一遍(见 tests/save-pipeline.test.mjs)。 */
    const dlg = ctx.dom?.byId('modal');
    if (dlg && dlg.open) dlg.close();
    try { await (S.get('savePromise') || ctx.saveAll()); } catch { /* 尽力保存 */ }
  }
  // ★ 锁定必毁全部明文,这是安全不变量;但「毁改动」必须经用户确认 ——
  //   冲突弹窗里刚选过「留待稍后」的分类,转身就在这里被静默清空,等于承诺作废。
  //   保存/冲突处理完仍有未保存改动时,让人在「放弃改动并锁定」与「暂不锁定」
  //   之间二选一。远端锁定不问:另一标签页已把会话结束掉,没有可商量的余地。
  if (confirmDiscard && S.get('dirty').size > 0) {
    const yes = await ctx.modal({
      type: 'confirm', danger: true,
      title: '还有未保存的改动',
      text: `${S.get('dirty').size} 个分类的改动尚未保存成功。锁定会退出登录;这些改动会**先尝试**写入本机加密草稿,若写入失败会明确提示(服务器上的版本不受影响)。确定锁定吗?`,
      /* ★ 主按钮不能是「删除」(2026-10-18 审计 H3):这颗按钮是 danger 样式,
       *   而 lock.js 是**唯一**用 danger:true 弹非删除确认框的地方 —— 文案沿用
       *   mkBtn 的默认值时会显示红色的「删除」,用户会以为锁定会删数据。 */
      okLabel: '锁定并尝试保留草稿',
    });
    if (!yes) return;
  }
  /* ★ 释放会话前把内存里的未保存改动加密落进 IndexedDB(2026-12-05 审计 P0-3):
   *   此前 releaseSession 直接 clearAllDirty,「已放弃」只弹一句 toast,改动真的没了。
   *   草稿写失败不阻断锁定(锁屏的安全优先级更高),但必须把真实结果回传给调用方;
   *   不能因为「dirty > 0」就默认草稿一定写成了。 */
  let draft = { written: 0, failed: 0, total: S.get('dirty').size };
  try {
    const raw = await ctx.persistDraftsNow();
    if (raw && typeof raw === 'object') {
      draft = {
        written: Number(raw.written) || 0,
        failed: Number(raw.failed) || 0,
        total: Number(raw.total) || S.get('dirty').size,
      };
    } else if (typeof raw === 'number') {
      // 兼容旧的测试/调用方替身:数字只能说明写成了几份,其余按脏分类数补齐失败数
      const total = S.get('dirty').size;
      draft = { written: raw, failed: Math.max(0, total - raw), total };
    }
  } catch { /* 草稿是增强项,不能挡住锁屏;失败数由下面的 dirty 数如实回传 */ }
  /* ★ 走到这里,还没存上的改动会被下面的 releaseSession → clearAllDirty 丢掉。
   *   把数量**回传给调用方**:没有确认框的入口(老板键 / 远端锁定)也得能如实告知,
   *   否则就是「静默丢数据」—— 恰是本项目反复修过的 P1 那一类(2026-10-11 加)。 */
  const dropped = S.get('dirty').size;
  if (draft.total === 0 && dropped > 0) {
    draft = { written: draft.written, failed: Math.max(draft.failed, dropped - draft.written), total: dropped };
  }
  /* ★ 草稿结果的「账」必须自己配平:调用方可能只回写了一半字段、或 persistDraftsNow
   *   直接抛错(total 有、failed 为 0)。不配平的话上面 dropped > 0 会走到「已留草稿」,
   *   恰好把「没写成」谎报成「留了」。 */
  if (draft.total > 0) {
    draft.failed = Math.max(draft.failed, draft.total - draft.written);
  }
  // 先通知再清:锁定会清掉共享的 localStorage 会话,不通知的话
  // 另一个标签页还开着就等于「锁定」没生效(它的内存里还留着令牌与明文)
  if (broadcast) S.get('tabs')?.send({ type: 'locked' });
  releaseSession(S, { api: ctx.api, session: ctx.session });
  ctx.stopIdleTimer();
  showLock(ctx, S.get('vaultJson') ? 'unlock' : 'setup');
  return {
    dropped,
    drafted: draft.written,
    draftFailed: draft.failed,
    draftTotal: draft.total,
  };
}

/**
 * 空闲自动锁屏(自动锁屏定时器到点触发)。
 *
 * ★ 必须 confirmDiscard:false(2026-10-12 全站审计 P1):
 *   自动锁屏的全部价值就是「人不在场时也必须锁上」。而 lockNow 默认在有未保存
 *   改动时弹确认框,那个框唯一的「取消」分支就是**不锁定** —— 人不在场 → 没人点 →
 *   屏幕永远停在已解锁状态、明文还留在屏幕上,而调用方却在定时器里无条件报了
 *   「已自动锁屏」:既没锁、又谎报锁了,是最坏的一种组合。
 *   与老板键同一条纪律:lockNow 内部会先尽力保存在途改动(await savePromise),
 *   确实没存上的在锁完之后**如实报数**,「快」但不「瞒」。
 *
 * 不抛异常:本函数是 setTimeout 回调的最后一道,抛出去只会变成
 * unhandledrejection(没有任何调用方接着)。
 * ★ 但「不抛」不等于「不响」(2026-10-12 全站审计 P1):锁定**失败**时会明确
 *   报一条 error —— 会话没释放、明文还在屏幕上,这时沉默就是最坏的结果。
 * @returns {Promise<void>}
 */
export async function autoLock(ctx) {
  let lockResult = null;
  try {
    lockResult = await ctx.lockNow({ confirmDiscard: false });
  } catch (e) {
    /* ★ 锁定**失败**时必须说出来(2026-10-12 全站审计 P1):
     *   这个函数的全部意义就是「不谎报已锁」——静默 return 的话,
     *   会话根本没释放、明文还留在屏幕上,而触发它的场景恰恰是「人已经走开了」。
     *   所以给 error 档(留 8 秒)并直接告诉用户手动锁。 */
    ctx.toast(`自动锁屏失败(${e?.message || e}),明文仍在屏幕上 —— 请手动锁定`, 'error');
    return;
  }
  const dropped = typeof lockResult === 'number'
    ? lockResult
    : (Number(lockResult?.dropped) || 0);
  const draftFailed = typeof lockResult === 'object' && lockResult
    ? (Number(lockResult.draftFailed) || 0)
    : 0;
  if (dropped > 0 && draftFailed > 0) {
    ctx.toast(
      `已自动锁屏 · ${dropped} 个分类的改动未存上,其中 ${draftFailed} 个未能保存加密草稿,改动可能丢失`
      + '(服务器上的是完整版本)',
      'warn',
    );
  } else if (dropped > 0) {
    ctx.toast(`已自动锁屏 · ${dropped} 个分类的改动未存上,已留加密草稿,解锁后可恢复(服务器上的是完整版本)`, 'warn');
  } else {
    ctx.toast('已自动锁屏', 'warn');
  }
}

/**
 * 解锁/建库成功后,按用户意愿把会话落盘(勾选了才存)。
 * 与 lockNow 里的 clearSession 是一对:存 → 免密进入,清 → 需要重新输主密码。
 * ★ 导出供 ui.js 的 changePassword 复用:改密码换了鉴权令牌(DEK 不变),
 *   本机记住的会话必须同步更新,否则下次打开拿旧令牌 → 401 → 被迫重输主密码。
 */
export function rememberNow(ctx, dek, authKeyHex) {
  if (!ctx.store.get('settings').rememberDevice) return;
  if (!ctx.session.saveSession({ dek, authKeyHex })) {
    // 隐私模式 / 存储被禁:降级为「不记住」。必须说一声 ——
    // 否则用户以为已经记住了,下次打开发现还要输密码,会以为程序坏了。
    ctx.toast('本浏览器不允许保存登录状态,下次打开仍需输入主密码', 'warn');
  }
}

/** vault.json 备份:浏览器下载一份到本地(只在用户点击「下载」时调用)。
 *  ⚠️ 走 ctx.downloadBytes,不在这里内联建锚点(2026-10-12 全站审计):
 *    此前 ui.js / 本文件 / note.js 各有一份锚点实现,行为不一致(有的 append、有的不),
 *    「部分浏览器要求锚点在文档里才认 download」这条知识只在其中一份里写着。
 *    与 note.js 收敛到 ctx.downloadUrl 是同一条纪律:一处实现,一处修。 */
export function downloadVaultBackup(ctx, json) {
  ctx.downloadBytes(
    new TextEncoder().encode(JSON.stringify(json, null, 2)),
    F.vaultBackupFileName(),
    'application/json',
  );
}

/**
 * 建库后 / 改主密码后,显式问一次要不要保存恢复钥匙。
 *
 * 不再静默自动下载:
 *  · 自动下载会直接落进浏览器默认下载目录,用户容易长期留在那里,
 *    而它是不受访问密钥门保护的离线爆破靶子;
 *  · 下载发生在 await 之后,不是用户手势,Safari/iOS 可能直接拦截;
 *  · 用户容易把「只有钥匙」误当成「全库备份」。
 *
 * 下载按钮在**点击事件本身**里触发 anchor,不经过 Promise 续体,移动端才认。
 * 弹窗自带「关闭」= 稍后,设置面板里另有入口。
 */
export async function offerVaultBackup(ctx, json, reason = 'created') {
  try {
    const isPassword = reason === 'password';
    await ctx.modal({
      type: 'custom',
      title: isPassword ? '保存新的恢复钥匙' : '保存恢复钥匙',
      build(body, { choose }) {
        const p = document.createElement('p');
        p.className = 'modal-text';
        p.textContent = isPassword
          ? '主密码已修改。旧 vault.json 副本仍然有效:同一把数据钥匙只是换了外壳,'
            + '拿到旧文件 + 旧密码仍能解开当前分类和附件。请销毁旧副本;'
            + '若这次改密码是因为泄露,当前实现无法废止旧钥匙,需要轮换数据钥匙。'
          : 'vault.json 是打开全库的钥匙,不是全库备份。它只含 KDF 参数与被包裹的数据钥匙,'
            + '不含笔记和附件;桶丢了它救不了数据。下载后请立刻从浏览器下载目录移走,'
            + '放到不会外泄的位置;真正兜底是「导出全库备份」。';
        body.appendChild(p);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn primary block';
        btn.textContent = '下载 vault.json';
        btn.addEventListener('click', () => {
          downloadVaultBackup(ctx, json); // 仍处于用户点击的调用栈
          choose('saved');
        });
        body.appendChild(btn);

        const later = document.createElement('p');
        later.className = 'set-note';
        later.textContent = '暂不下载可点下方「关闭」;之后在 设置 → 安全 → 恢复钥匙 里再下载。';
        body.appendChild(later);
      },
    });
  } catch {
    // 提示层失败不能反过来把建库/改密码判成失败
  }
}

/**
 * 改主密码后刷新 Service Worker 里的 /api/vault 缓存。
 *
 * SW 只缓存 GET;PUT 成功后它手里的旧 vault.json 还在。若用户随后离线重载,
 * boot 会读到旧 vault,旧主密码仍能解锁旧缓存里的分类 —— 改密码等于没改。
 * 先清掉旧条目,再联网 GET 一次让 SW 重新缓存;GET 失败时宁可不留旧钥匙。
 */
export async function refreshVaultCache(ctx) {
  try {
    if (typeof caches !== 'undefined') {
      for (const key of await caches.keys()) {
        const cache = await caches.open(key);
        await cache.delete('/api/vault');
      }
    }
  } catch { /* Cache Storage 不可用:不影响在线改密码 */ }
  try {
    await ctx.api.fetchVault();
  } catch { /* 网络抖动:旧缓存已清,等下次在线启动再补 */ }
}

/** 导入的 vault.json 只做结构校验;能否用主密码解开由下一步「解锁」回答。 */
function looksLikeVaultJson(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false;
  if (json.magic !== 'JMBIJI' || json.version !== 1) return false;
  const kdf = json.kdf;
  if (!kdf || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256') return false;
  if (typeof kdf.salt !== 'string' || !Number.isFinite(kdf.iterations)) return false;
  const wrap = json.wrap;
  if (!wrap || wrap.alg !== 'AES-KW' || typeof wrap.wrappedDek !== 'string') return false;
  const verifier = json.verifier;
  if (!verifier || typeof verifier.nonce !== 'string' || typeof verifier.ct !== 'string') return false;
  return !!json.auth && /^[0-9a-f]{64}$/i.test(String(json.auth.hash || ''));
}

/**
 * 在「服务器上没有库」的建库态导入本地 vault.json。
 * 只允许补空库,绝不覆盖已有库 —— 否则一把来路不明的钥匙会把正常库顶掉。
 * @returns {Promise<boolean>} 是否成功导入并切到解锁态
 */
export async function importVaultFile(ctx, text) {
  const $ = (id) => ctx.dom.byId(id);
  const err = $('lockErr');
  const say = (msg) => { err.textContent = msg; err.hidden = false; };
  const fail = (msg) => { say(msg); return false; };
  err.hidden = true;
  if (new TextEncoder().encode(String(text ?? '')).length > 16 * 1024) {
    return fail('vault.json 超过 16KB,不像是本应用的恢复钥匙');
  }
  let json;
  try {
    json = JSON.parse(String(text ?? ''));
  } catch {
    return fail('这个文件不是合法 JSON,请确认选的是 vault.json');
  }
  if (!looksLikeVaultJson(json)) {
    return fail('这个文件不是本应用的 vault.json(魔数/KDF/密钥信封不完整)');
  }
  const yes = await ctx.modal({
    type: 'confirm',
    title: '导入恢复钥匙?',
    text: '这会把 vault.json 写到服务器。只有服务器上还没有库时才会成功;'
      + '已有库绝不会被覆盖。导入后仍要输入这把钥匙对应的主密码才能解密。'
      + '注意:无法预先验证这把钥匙是否匹配桶里可能残留的分类,不确定时请改用全库备份包。',
    okLabel: '导入并解锁',
  });
  if (!yes) return false;
  try {
    const current = await ctx.api.fetchVault({ timeoutMs: RELOAD_TIMEOUT_MS });
    if (current.status !== 404) {
      return fail('服务器上已经有一个库,单把 vault.json 不能覆盖它。'
        + '请直接解锁;如果服务器上的库已损坏,请用全库备份包恢复。');
    }
    const res = await ctx.api.createVaultJson(JSON.stringify(json, null, 2));
    if (res.status === 409) {
      // 校验与写入之间被另一台设备抢先建库:拉取那一份并切解锁态,不覆盖
      try { await ctx.reloadVault({ timeoutMs: RELOAD_TIMEOUT_MS }); } catch { /* 报下面这句 */ }
      ctx.showLock('unlock');
      return fail('服务器上刚被其他设备建了库,已切到解锁;请直接解锁');
    }
    if (res.status !== 201) throw new Error(`写入失败(HTTP ${res.status})`);
    const status = await ctx.reloadVault({ timeoutMs: RELOAD_TIMEOUT_MS });
    if (status !== 'ok') throw new Error('钥匙已写入,但库信息没能取回,请刷新重试');
    ctx.showLock('unlock');
    say('恢复钥匙已导入。请输入这把钥匙对应的主密码解锁');
    return true;
  } catch (e) {
    return fail(`导入失败:${e?.message || e}`);
  }
}

export async function doUnlock(ctx, password) {
  const S = ctx.store;
  const $ = (id) => ctx.dom.byId(id);
  const err = $('lockErr');
  err.hidden = true;
  /* ★ 没有库信息就别往下解(2026-10-12 真机反馈的根因,复现记录见 AUDIT-2026-10-12.md):
   *   boot 那次拉取如果失败(办公网首包超时是最常见的触发),`store.vaultJson` 是 null,
   *   而锁屏上**已经放着可点的解锁表单**(boot 的失败分支故意放出来给重试用)。
   *   此时若直接 unlockVault(null),会走 reason='corrupt' 分支,给用户看到
   *   「vault.json 已损坏,请从备份恢复」—— 一句既吓人、药方又完全错误的话:
   *   库里什么都没坏,只是这一次没连上,而用户会真的去翻备份。
   *   点「解锁」在用户心里就是「重试」,所以这里先补拉一次,按真实结果说话。 */
  if (!S.get('vaultJson')) {
    err.textContent = '正在重新获取库信息…';
    err.hidden = false;
    let status;
    try {
      status = await ctx.reloadVault({ timeoutMs: RELOAD_TIMEOUT_MS });
    } catch (e) {
      // 仍然拿不到:如实说是连接问题,别说「已损坏」——绝不让用户去翻备份
      err.textContent = `还没能获取到库信息,无法解锁:${e.message}`;
      return;
    }
    if (status === 'missing') {
      // 服务器上确实没有库了(被清空 / 换了桶):切到建库态,并说清两条出路
      ctx.showLock('setup');
      $('lockErr').textContent = '服务器上没有找到笔记库(可能被清空或换过桶):请创建新库,或用备份恢复';
      $('lockErr').hidden = false;
      return;
    }
    err.textContent = '';
    err.hidden = true;
  }
  try {
    const res = await ctx.vault.unlockVault(S.get('vaultJson'), password);
    if (!res.ok) {
      err.textContent = res.reason === 'password' ? '主密码错误' : 'vault.json 已损坏,请从备份恢复';
      err.hidden = false;
      return;
    }
    const keys = await ctx.vault.deriveAllKeys(res.dek);
    ctx.api.setToken(res.authKeyHex);
    const lib = new ctx.Library(keys, S.get('vaultJson'), res.dek, S.get('vaultEtag'));
    S.set('lib', lib);
    await lib.rescan();
    if (res.weakKdf) ctx.toast('注意:本库的密钥派生迭代次数低于当前建议值', 'warn');
    rememberNow(ctx, res.dek, res.authKeyHex);
    await ctx.enterApp();
  } catch (e) {
    /* ★ 到这里失败(典型:rescan 时网络不通)时,上面已经把 Library 实例塞进了
     *   store —— 它手里握着三把子密钥与 DEK。视图停在锁屏,却没人再引用它,
     *   要等 GC 才释放;期间任何残留回调/DevTools 都能读到明文(2026-10-12 全站审计)。
     *   与 resumeSession 的失败分支同一条处置:销毁 + 摘掉引用 + 清令牌。
     *   (令牌这步是 2026-10-17 补上的:只清 lib 不清令牌,残留的仍是一枚可用的
     *    鉴权凭据 ——「会话已关」与「凭据还在」是两件事。) */
    const cur = S.get('lib');
    if (cur) { cur.destroy(); S.set('lib', null); }
    ctx.api.clearToken();
    err.textContent = `打开失败:${e.message}`;
    err.hidden = false;
  }
}

export async function doCreateLibrary(ctx, password, password2) {
  const S = ctx.store;
  const $ = (id) => ctx.dom.byId(id);
  const err = $('lockErr');
  err.hidden = true;
  const policy = F.assessPassword(password);
  if (!policy.ok) { err.textContent = policy.msg; err.hidden = false; return; }
  if (password !== password2) { err.textContent = '两次输入的密码不一致'; err.hidden = false; return; }
  try {
    const { json, dek, authKeyHex } = await ctx.vault.createVault(password);
    const { status, etag } = await ctx.api.createVaultJson(JSON.stringify(json, null, 2));
    if (status === 409) {
      /* 服务器上已经有库了 —— 该做的不是「继续建库」,而是把**那一份**的库信息拉下来
       * 再切到解锁态。⚠️ 旧写法只把 vaultJson 置 null 并自称「重新走 boot 拉取」,
       * 但 boot 并没有重跑:用户接着点「解锁」→ unlockVault(null) →
       * 「vault.json 已损坏,请从备份恢复」(与 2026-10-12 真机反馈同一条路径)。 */
      ctx.showLock('unlock');
      $('lockErr').textContent = '服务器上已存在笔记库,请直接解锁';
      $('lockErr').hidden = false;
      try {
        if (await ctx.reloadVault({ timeoutMs: RELOAD_TIMEOUT_MS }) === 'missing') {
          // 拉回来变成 404(这一会儿库被清空了):还是建库态,并如实说明
          ctx.showLock('setup');
          $('lockErr').textContent = '服务器上现在又没有笔记库了(可能刚被清空),请重试创建';
          $('lockErr').hidden = false;
        }
      } catch (e) {
        // 库信息没取回来 —— 说清楚「库是存在的、只是没连上」,别留成 null 让用户白试
        $('lockErr').textContent = `服务器上已存在笔记库,但库信息没能取回:${e.message}`;
        $('lockErr').hidden = false;
      }
      return;
    }
    const keys = await ctx.vault.deriveAllKeys(dek);
    ctx.api.setToken(authKeyHex);
    const lib = new ctx.Library(keys, json, dek, etag);
    S.set('lib', lib);
    S.set('vaultJson', json);
    await lib.rescan();
    rememberNow(ctx, dek, authKeyHex);
    await ctx.enterApp();
    /* 建库后不再静默下载:先问一次,用户点了才触发 anchor;顺带把
     * /api/vault 重新缓存一份,离线打开时拿到的就是刚建的库。 */
    await refreshVaultCache(ctx);
    await offerVaultBackup(ctx, json, 'created');
  } catch (e) {
    /* ★ 同 doUnlock:失败也要收干净半成品会话(2026-10-17 审计 P2)。
     *   setToken 与 S.set('lib') 都在 await lib.rescan() 之前执行,
     *   rescan 失败时它们会原样留在内存,而界面停在锁屏。 */
    const cur = S.get('lib');
    if (cur) { cur.destroy(); S.set('lib', null); }
    ctx.api.clearToken();
    err.textContent = `创建失败:${e.message}`;
    err.hidden = false;
  }
}

/**
 * 用本机记住的会话直接进入应用。
 * ★ 迁到本模块(原在 ui.js 的 boot 区块):与 unlock 同属密钥生命周期,
 *   散在两处最容易出现「一半清了、一半没清」。
 * @returns {boolean} true = 已进入;false = 回落锁屏(不可用的会话已清掉)
 *
 * 两种失败都要清掉会话并说明原因,不能静默:
 *  · 钥匙与库不匹配(桶换过 / vault.json 被别的库覆盖)→ 不清就会「进去了但每个分类都打不开」
 *  · 令牌失效(多半是别的设备改过主密码)→ 不清就会每次打开都失败一次
 */
export async function resumeSession(ctx) {
  const S = ctx.store;
  const sess = ctx.session.loadSession();
  if (!sess) return false;
  try {
    if (!(await ctx.vault.dekMatchesVault(S.get('vaultJson'), sess.dek))) {
      ctx.session.clearSession();
      pendingLockMsg = '本机记住的钥匙与这个库不匹配(可能换过桶或被别的库覆盖),已清除,请重新输入主密码';
      return false;
    }
    ctx.api.setToken(sess.authKeyHex);
    const keys = await ctx.vault.deriveAllKeys(sess.dek);
    const lib = new ctx.Library(keys, S.get('vaultJson'), sess.dek, S.get('vaultEtag'));
    S.set('lib', lib);
    await lib.rescan(); // 令牌过期 → 401 在这里抛出来
    await ctx.enterApp();
    return true;
  } catch (e) {
    const cur = S.get('lib');
    if (cur) { cur.destroy(); S.set('lib', null); }
    ctx.api.clearToken();
    ctx.session.clearSession();
    pendingLockMsg = e?.status === 401
      ? '登录令牌已失效(可能在其他设备改过主密码),请重新输入主密码'
      : `无法恢复上次的登录状态(${e.message}),请重新输入主密码`;
    return false;
  }
}

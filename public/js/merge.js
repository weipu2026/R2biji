/* ============================================================
 * 逐篇三方合并(纯函数)—— 冲突不再只能整包二选一
 *
 * base   = 本机上次成功保存/加载时每篇的指纹(不含正文)
 * mine   = 本机内存里的版本(可能改了 A、B 两篇)
 * theirs = 服务器当前版本(可能改了 C 篇)
 *
 * 规则(按笔记 id):
 *   只有一边改过 → 自动取改过的那边;
 *   两边改同一篇且内容不同 → 记一条 conflict,交给用户逐篇选;
 *   一边删、另一边没改 → 接受删除;一边删、另一边改 → 冲突。
 * 无冲突时直接得到可保存的数据;有冲突时先合并无争议部分,
 * 用户选完再 finalizeMerge,不会把整包都推回「我的/云端的」二选一。
 * ============================================================ */

import * as F from './format.js';

const noteMap = (data) => new Map((data?.notes || []).map((n) => [n.id, n]));
const trashMap = (data) => new Map((data?.trash || []).map((t) => [t.id, t]));

function mergeTrash(mineData, theirsData) {
  const out = new Map();
  for (const [id, t] of trashMap(theirsData)) out.set(id, t);
  for (const [id, t] of trashMap(mineData)) {
    const prev = out.get(id);
    if (!prev || (t.deletedAt || 0) > (prev.deletedAt || 0)) out.set(id, t);
  }
  return out;
}

/**
 * @param {Map<string,{updatedAt:number|null,hash:string}>} baseMap
 * @param {{notes:object[],trash?:object[]}} mineData
 * @param {{notes:object[],trash?:object[]}} theirsData
 * @returns {{
 *   notes: object[],
 *   trash: Map<string, object>,
 *   conflicts: Array<{id:string, mine:object|null, theirs:object|null,
 *     mineTrash:object|null, theirsTrash:object|null}>,
 * }}
 */
export function mergeThreeWay(baseMap, mineData, theirsData) {
  const base = baseMap instanceof Map ? baseMap : new Map();
  const mine = noteMap(mineData);
  const theirs = noteMap(theirsData);
  const mineTrash = trashMap(mineData);
  const theirsTrash = trashMap(theirsData);
  const ids = new Set([...base.keys(), ...mine.keys(), ...theirs.keys()]);

  const notes = [];
  const conflicts = [];
  const add = (n) => { if (n) notes.push(n); };

  for (const id of ids) {
    const b = base.get(id);
    const m = mine.get(id) || null;
    const t = theirs.get(id) || null;
    const bh = b?.hash ?? null;
    const mh = m ? F.noteFingerprint(m) : null;
    const th = t ? F.noteFingerprint(t) : null;

    if (!b) {
      // 基线里没有:两边各自新增
      if (m && t) {
        if (mh === th) add(m);
        else conflicts.push({ id, mine: m, theirs: t, mineTrash: mineTrash.get(id) || null, theirsTrash: theirsTrash.get(id) || null });
      } else {
        add(m || t);
      }
      continue;
    }

    if (m && t) {
      if (mh === th) add(m);
      else if (mh === bh) add(t);       // 只有云端改过
      else if (th === bh) add(m);       // 只有本机改过
      else conflicts.push({ id, mine: m, theirs: t, mineTrash: mineTrash.get(id) || null, theirsTrash: theirsTrash.get(id) || null });
      continue;
    }

    if (m && !t) {
      // 云端删了:本机没改就接受删除,本机改了就是「改 vs 删」
      if (mh === bh) continue;
      conflicts.push({ id, mine: m, theirs: null, mineTrash: mineTrash.get(id) || null, theirsTrash: theirsTrash.get(id) || null });
      continue;
    }

    if (!m && t) {
      // 本机删了:云端没改就接受删除,云端改了就是「删 vs 改」
      if (th === bh) continue;
      conflicts.push({ id, mine: null, theirs: t, mineTrash: mineTrash.get(id) || null, theirsTrash: theirsTrash.get(id) || null });
    }
    // 两边都没有 = 都删了,什么都不做
  }

  return { notes, trash: mergeTrash(mineData, theirsData), conflicts };
}

/**
 * 把用户的逐篇选择合入最终数据。
 * @param {ReturnType<typeof mergeThreeWay>} merged
 * @param {Map<string,'mine'|'theirs'>} choices 冲突 id → 选哪边
 * @returns {{notes:object[],trash:object[]}}
 */
export function finalizeMerge(merged, choices) {
  const byId = new Map(merged.notes.map((n) => [n.id, n]));
  const trash = new Map(merged.trash);
  for (const c of merged.conflicts) {
    const pick = choices.get(c.id);
    if (pick === 'mine') {
      if (c.mine) { byId.set(c.id, c.mine); trash.delete(c.id); }
      else if (c.mineTrash) { byId.delete(c.id); trash.set(c.id, c.mineTrash); }
    } else if (pick === 'theirs') {
      if (c.theirs) { byId.set(c.id, c.theirs); trash.delete(c.id); }
      else if (c.theirsTrash) { byId.delete(c.id); trash.set(c.id, c.theirsTrash); }
    }
    // 没选的保持「不在最终结果里」——调用方应在选完后再 finalize
  }
  // 正文里存在的 id 不能同时躺在回收站
  for (const id of byId.keys()) trash.delete(id);
  return {
    notes: F.sortNotes([...byId.values()]),
    trash: [...trash.values()].sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0)),
  };
}

/** 冲突预览:标题 + 正文前 60 字,给逐篇选择弹窗用 */
export function conflictPreview(note) {
  if (!note) return '(这一侧已删除)';
  const title = note.title || '无标题';
  const body = String(note.content || '').replace(/\s+/g, ' ').slice(0, 60);
  return body ? `「${title}」${body}` : `「${title}」`;
}

/* ============================================================
 * JMbiji Worker —— 静态资源由 [assets] 自动提供,本文件只处理 /api/*
 *
 * 架构:纯函数核心 handleApi(method, url, headers, body, env)
 *   → 不依赖 Request/Response,Node 离线单测可全覆盖;
 *     default fetch 只做薄适配(Request → 参数,返回值 → Response)。
 *
 * 零依赖(CF Workers 运行时 + Web Crypto)。
 * 备份轮换规则复用前端 format.js 的纯函数(单一出处)。
 *
 * 接口一览(分类/附件名一律走 ?key= 查询参数,避开 URL 路径对
 * %2F 与 .. 的归一化差异):
 *   GET    /api/vault            免鉴权(解锁前置):vault.json + ETag
 *   PUT    /api/vault            建库(免鉴权,If-None-Match:* 仅一次)
 *                               或改主密码(需 Bearer,If-Match CAS)
 *   GET    /api/cats             鉴权:分类清单 [{name,size,uploaded}]
 *   GET    /api/cat?key=名        鉴权:分类密文 + ETag
 *   PUT    /api/cat?key=名        鉴权:If-Match CAS 覆盖(常规保存按 10 分钟窗口采样备份;
 *                                X-Backup-Required:1 时先备份后覆盖,备份失败 503);
 *                                If-None-Match:* 仅新建
 *   DELETE /api/cat?key=名        鉴权:先备份后删除,备份失败 503
 *   GET    /api/backups?key=名    鉴权:该分类的备份清单(新→旧)
 *   GET    /api/backup-groups     鉴权:所有备份分组(含已删除/改名前的旧目录)
 *   GET    /api/backup?key=名&file=备份文件名  鉴权:下载一份备份密文(客户端解密)
 *   GET    /api/blobs            鉴权:附件清单
 *   GET    /api/blob?key=名       鉴权:附件密文
 *   PUT    /api/blob?key=名       鉴权:内容寻址入库(已存在即 200 去重)
 *   DELETE /api/blob?key=名       鉴权:清理未引用附件
 *
 * 鉴权:Authorization: Bearer <hex64> = HKDF(主密码派生的 KEK)。
 * 服务端只存 SHA-256(令牌)(vault.json 的 auth.hash)。
 *
 * env.ACCESS_KEY:所有 /api/* 共用的访问密钥门(值须为 ASCII,≥16 字符)。
 * 它挡住的是最现实的一条路 —— 「拿到网址的人拉走 vault.json 离线爆破主密码」,
 * 因此**未设置或过弱时 fail closed(503)**,不做静默降级。
 * 显式放弃这层门:设环境变量 ALLOW_NO_ACCESS_KEY=1(强烈不推荐)。
 *
 * 跨请求状态一律放模块级:env 是请求级对象,挂在它上面的数据随请求一起丢弃。
 * (限流计数器曾因挂在 env 上而完全失效,回归用例见 tests/worker.test.mjs)
 * ============================================================ */

import {
  planBackupRotation, backupFileName, parseBackupFileName, KEEP_BACKUPS_PER_CATEGORY,
} from '../public/js/format.js';

const VAULT_KEY = 'vault.json';
const CAT_PREFIX = 'cats/';
/* 分类对象的后缀。抽成常量是为了「列表/重名检查」不再用 slice(..., -4) 盲切:
 * 盲切会把 cats/readme.txt 切成分类「readme」(幻影分类),见 GET /api/cats。 */
const CAT_SUFFIX = '.enc';
const BLOB_PREFIX = 'blobs/';
const BACKUP_PREFIX = 'backup/';

const MAX_VAULT_BYTES = 16 * 1024;
const MAX_CAT_BYTES = 30 * 1024 * 1024;
const MAX_BLOB_BYTES = 50 * 1024 * 1024;

/** 常规保存的备份节流窗口:同一分类 10 分钟内最多留一份「自动备份」。
 *  ★ 每次保存都备份会把 10 份窗口挤成最近 40 秒(4s 自动保存 × 10),
 *    用户真正需要回滚时旧版早就被挤掉了。常规保存改为按时间窗采样;
 *    删除 / 强制覆盖 / 改主密码这类**不可逆**动作无视窗口,必须当场备份。
 *    备份失败也不再静默:常规保存如实回 backup:'failed',不可逆动作直接中止。 */
const BACKUP_WINDOW_MS = 10 * 60 * 1000;
/** 客户端要求「这次覆盖必须先备份,失败就别写」时带的自定义头 */
const BACKUP_REQUIRED_HEADER = 'x-backup-required';

const AUTH_FAIL_LIMIT = 15;
const AUTH_BLOCK_MS = 10 * 60 * 1000;
const RATE_HEADERS = { 'retry-after': String(Math.ceil(AUTH_BLOCK_MS / 1000)) };

/** 访问密钥最短长度:短于它等于没门(在线可爆破),一律 fail closed */
const MIN_ACCESS_KEY_LEN = 16;
/** 限流表最多跟踪多少个来源 IP,防「海量 IP 撑爆内存」 */
const MAX_TRACKED_IPS = 4096;
/** 适配层读 body 前的预检上限(缓存区之外的宽松余量),超出直接 413 */
export const MAX_REQUEST_BYTES = MAX_BLOB_BYTES + 1024 * 1024;

/* ---------------- 基础工具(返回纯对象,不碰 Response) ---------------- */

/** 所有 API 响应共用的硬化头。CSP 只在「把这个响应当文档直接打开」时生效,
 *  对 fetch 读响应体毫无影响;不设 CORS 头,跨站读不到任何东西。 */
const SEC_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
};

function json(data, status = 200, headers = {}) {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8', ...SEC_HEADERS, ...headers }, body: JSON.stringify(data) };
}

function fail(status, code, message, headers = {}) {
  return json({ error: code, message }, status, headers);
}

/** 二进制响应(密文),同样带全套硬化头 */
function binary(body, headers = {}) {
  return { status: 200, headers: { 'content-type': 'application/octet-stream', ...SEC_HEADERS, ...headers }, body };
}

/** 空响应(删除成功等) */
const empty = () => ({ status: 204, headers: { ...SEC_HEADERS }, body: null });

const bytes = (s) => new TextEncoder().encode(s);

async function sha256Hex(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let s = '';
  for (const b of d) s += b.toString(16).padStart(2, '0');
  return s;
}

function bytesFromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** etag 进出 HTTP 头时带引号,内部统一裸值 */
/** etag 归一:剥引号与弱验证器前缀。CF 边缘会对压缩过的 JSON 响应把强 etag 改写成
 * W/"..."(cache 压缩规则),客户端原样带回会让 vault 的 CAS 永远对不上 —— 一律先归一再比。 */
const normEtag = (s) => (s || '').replace(/"/g, '').replace(/^W\//i, '').trim();
const quote = (s) => `"${s}"`;

/** 「仅新建」条件:对象不存在才写入(If-None-Match: * 语义),失败 put() 返回 null。
 * 用纯对象而非 Headers:workerd 对 etagDoesNotMatch='*' 特判为通配符(与
 * If-None-Match: * 等价,见 workerd r2-bucket.c++ buildSingleEtagArray),
 * 且纯函数核心不构造全局对象,Node 单测零环境噪音。 */
function onlyIfNoneMatchStar() {
  return { etagDoesNotMatch: '*' };
}

/* ---------------- vault.json 读取 ---------------- */

/** vault.json 解析失败(永久损坏)的专用错误。
 *  为什么要单列:顶层若统一返 500 internal,客户端会把 5xx 归成**瞬时**错误
 *  (网络抖动,下次照常重试),于是「库真的坏了」永远只显示「请稍后重试」——
 *  用户等不到「该从备份恢复了」这句唯一能救他的话(2026-10-17 审计 P2)。 */
export class VaultCorruptError extends Error {}

/** 读取 vault.json。刻意**不做任何缓存**:
 *  - 挂 `env` 上会重犯「跨请求状态放 env」的错(S1 就是这么栽的);
 *  - 挂模块级则会跨请求变脏 —— 改密码后同一 isolate 还会读到旧哈希,表现为「莫名 401」。
 *  代价是每请求至多多读一次 R2,换来的是「不存在缓存失效这一类 bug」。 */
async function loadVault(env) {
  const raw = await env.VAULT.get(VAULT_KEY);
  if (!raw) return null;
  const buf = raw instanceof Uint8Array ? raw : new Uint8Array(await raw.arrayBuffer());
  try {
    return { json: JSON.parse(new TextDecoder().decode(buf)), etag: normEtag(raw.etag) };
  } catch (e) {
    throw new VaultCorruptError(`vault.json 已损坏(JSON 解析失败):${e.message}`);
  }
}

/** 列全前缀下的对象。真机 R2 单次最多返回 1000 个键并给游标,
 *  不分页会让第 1001 个之后的对象在界面上「凭空消失」。 */
const MAX_LIST_PAGES = 50;

async function listAll(bucket, prefix) {
  const objects = [];
  let cursor;
  /* ★ 截断判据必须用**本轮返回值**(2026-10-12 全站审计):
   *   旧写法循环结束后拿 `cursor` 是否残留来判断,而 cursor 只在 truncated 时被赋值、
   *   正常翻完最后一页时**不会被清掉** —— 于是任何超过一页(>1000 个对象)的列表
   *   都会打出一句「达到 50 页上限,其余被截断」的假警报,把排查方向直接带偏
   *   (备份明明全在,日志却在喊被截断)。改成每轮用 res.truncated 覆盖一个独立标志。 */
  let truncated = false;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await bucket.list(cursor ? { prefix, cursor } : { prefix });
    objects.push(...res.objects);
    truncated = !!res.truncated;
    if (!truncated) break;
    cursor = res.cursor;
  }
  if (truncated) {
    // 循环跑满 50 页仍有游标 = 后面还有对象被截断。个人库到不了 5 万个对象,
    // 但真到了必须出声 —— 静默截断会让「备份明明存在却看不到」无从诊断。
    console.warn(`listAll: ${prefix} 达到 ${MAX_LIST_PAGES} 页上限,仅返回前 ${objects.length} 个对象,其余被截断`);
  }
  return { objects, truncated };
}

/** 超长清单的 fail-closed 错误:调用方绝不能把前 50 页当全量。 */
class ListTruncatedError extends Error {
  constructor(prefix, count) {
    super(`对象清单超过安全上限(前缀 ${prefix},已读取 ${count} 个);为避免误删/漏导出,本次操作已中止`);
    this.code = 'list-truncated';
    this.status = 507;
  }
}

/** 必须拿到完整清单的路径(导出、清理、重名检查)用这个,不要直接解构 objects。 */
function requireCompleteList(prefix, result) {
  if (result.truncated) throw new ListTruncatedError(prefix, result.objects.length);
  return result.objects;
}

/* ---------------- 访问控制 ---------------- */

/** 限流表必须放模块级:env 是请求级对象(CF 文档:绑定按 per-request 应用),
 *  挂在 env 上等于每个请求都从零开始 —— 计数永远到不了阈值,限流形同虚设。
 *  放模块级后,同一 isolate 内的多个请求共享它(冷启动/多机房重置,属尽力而为)。 */
const authFails = new Map(); // ip → { n, until }

function isRateBlocked(ip) {
  const rec = authFails.get(ip);
  return !!(rec && rec.until > Date.now());
}

/**
 * 记一次失败。只统计「带着凭据来试」的失败:
 * 跨站页面能发起的只有不带自定义头的简单请求(带 Authorization / X-Access-Key
 * 会触发 CORS 预检,而本服务不返回任何 CORS 头 → 预检必败、真实请求发不出去),
 * 因此该判据同时挡住了「借受害者 IP 刷满失败预算」这条跨站锁死路径。
 */
function recordAuthFail(ip, attempted) {
  if (!attempted) return;
  const rec = authFails.get(ip) || { n: 0, until: 0 };
  rec.n += 1;
  if (rec.n >= AUTH_FAIL_LIMIT) { rec.until = Date.now() + AUTH_BLOCK_MS; rec.n = 0; }
  authFails.delete(ip); // 重新插入到尾部 = 最近使用,便于按序淘汰
  authFails.set(ip, rec);

  if (authFails.size > MAX_TRACKED_IPS) {
    const now = Date.now();
    for (const [k, v] of authFails) {
      if (authFails.size <= MAX_TRACKED_IPS) break;
      if (v.until <= now) authFails.delete(k); // 优先淘汰封锁已结束的
    }
    while (authFails.size > MAX_TRACKED_IPS) authFails.delete(authFails.keys().next().value);
  }
}

function clearAuthFail(ip) { authFails.delete(ip); }

/** 访问密钥门的配置状态。未配置 / 过短 → fail closed(不静默放行)。 */
function accessKeyGate(env) {
  if (env.ALLOW_NO_ACCESS_KEY === '1') return { open: true };
  const k = typeof env.ACCESS_KEY === 'string' ? env.ACCESS_KEY : '';
  if (!k) return { open: false, reason: 'unset' };
  if (k.length < MIN_ACCESS_KEY_LEN) return { open: false, reason: 'weak' };
  return { open: false, key: k };
}

/** 定长比较:长度不等直接 false;等长则逐字节异或累加,不提前返回。 */
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 访问密钥比较:两侧各取 SHA-256 再比定长摘要 —— 既不泄露密钥长度,也不短路比较。 */
async function accessKeyMatches(given, expected) {
  return timingSafeEqual(await sha256Hex(bytes(given)), await sha256Hex(bytes(expected)));
}

/** Bearer 令牌校验:sha256(令牌原始字节) === vault.auth.hash */
async function authOk(headers, env) {
  const m = /^Bearer\s+([0-9a-f]{64})$/i.exec(headers.authorization || '');
  if (!m) return false;
  const v = await loadVault(env);
  if (!v || !v.json.auth || !/^[0-9a-f]{64}$/.test(v.json.auth.hash)) return false;
  return timingSafeEqual(await sha256Hex(bytesFromHex(m[1])), v.json.auth.hash);
}

/* ---------------- 名称校验 ---------------- */

/** 分类名:非空、无路径分隔符、≤100 字符。
 *  ★ 返回**归一后**的名字(NFC),调用方必须用返回值而非入参:
 *    macOS 上传的文件名常是 NFD(「café」= e + 组合重音),Windows/Linux 是 NFC。
 *    不归一 → 同一逻辑名在列表里并存两份,删一份另一份还在,用户以为「删不掉」。
 *  ★ 拒绝 HTML 元字符:分类名会经前端渲染进 DOM,服务端这道校验是纵深防御
 *    (前端已有转义,但服务端不该把「可注入的串」存进索引,否则任何新渲染点都是洞)。
 *  ★ 拒绝控制字符与不可见格式字符(含零宽字符):它们会造成「看起来同名却不同」的诡异重名。 */
function validCatName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.normalize('NFC');
  if (!name || name === '.' || name === '..' || name.length > 100) return null;
  if (/[/\\]/.test(name)) return null;
  // 控制字符 C0/C1 + 零宽/双向控制这类不可见格式字符
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/.test(name)) return null;
  // ★ U+FFFD(替换字符)一律拒绝:它只有两个来源,都不是合法分类名。
  //   ①查询串里是非法的 UTF-8 字节(如 %FF),URLSearchParams 解码时**不可逆地**
  //     塌成 U+FFFD —— 于是「%FF」和「真 U+FFFD」归一到同一个键,后者建库时撞 409
  //     「已存在」,而列表里只显示一条,用户完全无从理解;
  //   ②用户真的粘了 U+FFFD。两种都不该落盘。
  if (name.includes('\ufffd')) return null;
  // HTML 元字符:本应用不需要它们出现在名字里,一律拒绝
  if (/[<>"'`&]/.test(name)) return null;
  // 首尾空白会导致「看不见的空格」重名,一律拒绝(而不是静默 trim,静默改用户输入更糟)
  if (name !== name.trim()) return null;
  return name;
}

/** 分类名的「大小写/兼容等价」折叠键。用于在**同一个库内**拒绝仅大小写不同的重名
 *  (「API」与「api」)。R2 的键名区分大小写,不折叠就会并存两份;
 *  折叠只用于**冲突检测**,不改变实际存储键(保留用户原始大小写)。 */
const catNameFold = (name) => name.normalize('NFC').toLowerCase();

/** 附件名:HMAC(32B) 的 base64url(43 字符)+ 可选扩展名(≤12 字符) */
const BLOB_NAME_RE = /^[A-Za-z0-9_-]{43}(\.[A-Za-z0-9]{1,12})?$/;

/* ---------------- 备份(保留最近 KEEP_BACKUPS_PER_CATEGORY 份) ---------------- */

/** 6 位十六进制随机后缀:同一毫秒内的多次备份不会互相覆盖 */
function shortRand() {
  let s = '';
  for (const b of crypto.getRandomValues(new Uint8Array(3))) s += b.toString(16).padStart(2, '0');
  return s;
}

/** 写入一份备份;轮换由调用方在**主数据确认提交之后**调用 rotateBackups。
 *  ★ 不能在这里顺手轮换:改密码/删除/强制覆盖都是「先备份后 CAS」,若 CAS 412,
 *    discardBackup 只能撤回刚写的新备份,无法恢复已经被轮换删掉的旧备份 ——
 *    一次失败的重试会永久少一份真正有用的历史版本。 */
async function writeBackup(env, backupBase, oldBytes) {
  try {
    if (!oldBytes || oldBytes.length === 0) return { ok: true, key: null, basePrefix: null };
    const basePrefix = `${BACKUP_PREFIX}${backupBase}/`;
    const key = `${basePrefix}${backupFileName(backupBase, Date.now(), shortRand())}`;
    await env.VAULT.put(key, oldBytes);
    return { ok: true, key, basePrefix };
  } catch (e) {
    console.error(`[jmbiji] 写备份失败(${backupBase}):`, e);
    return { ok: false, key: null, basePrefix: null, message: String(e?.message || e) };
  }
}

/** 主数据已经提交成功后,把该分类的备份滚动到保留份数。
 *  失败只记日志,不影响已经成功的主数据;清单不完整时整次跳过,绝不删。 */
async function rotateBackups(env, written) {
  if (!written?.ok || !written.basePrefix) return;
  try {
    const listed = await listAll(env.VAULT, written.basePrefix);
    if (listed.truncated) {
      console.warn(`[jmbiji] 备份轮换跳过:${written.basePrefix} 清单超过安全上限`);
      return;
    }
    const names = listed.objects.map((o) => o.key.slice(written.basePrefix.length));
    for (const fname of planBackupRotation(names, KEEP_BACKUPS_PER_CATEGORY)) {
      try { await env.VAULT.delete(written.basePrefix + fname); } catch { /* 轮换失败可容忍 */ }
    }
  } catch (e) {
    console.warn(`[jmbiji] 备份轮换失败(${written.basePrefix}):`, e);
  }
}

/** 条件写被拒(412)/删除被拒时,把「为这次操作刚写下的备份」撤回:
 *  被拒绝的写入没有替换任何版本,不该在备份里混进一份没被替换的副本。
 *  ★ 因为轮换移到提交成功之后,这里不需要、也不会动任何旧备份。 */
async function discardBackup(env, written) {
  if (!written?.ok || !written.key) return;
  try { await env.VAULT.delete(written.key); } catch { /* 撤回失败只多一份冗余,可容忍 */ }
}

/** 该分类最近一份备份的时间(毫秒);没有备份或读不到时返回 0(= 该备份)。 */
async function latestBackupAt(env, base) {
  try {
    const prefix = `${BACKUP_PREFIX}${base}/`;
    const listed = await listAll(env.VAULT, prefix);
    if (listed.truncated) return 0; // 清单不完整就保守地当作「该备份」,宁可多写一份
    let latest = 0;
    for (const o of listed.objects) {
      const t = o.uploaded instanceof Date ? o.uploaded.getTime() : Number(o.uploaded);
      if (Number.isFinite(t) && t > latest) latest = t;
    }
    return latest;
  } catch {
    return 0; // 列不出备份就保守地当作「该备份」,宁可多写一份也不留空窗
  }
}

/* ---------------- 路由处理 ---------------- */

/** body 可能是「惰性取体」函数(见 handleApiRequest):在鉴权门之前绝不物化,
 *  未认证的大请求体不再进 isolate 内存。纯字节入参(测试/dev 直连)原样返回。 */
async function bodyBytes(body) {
  return typeof body === 'function' ? body() : body;
}

/** 从 If-Match 头取裸 etag。
 *  ★ `*` 走不通:按 RFC 7232,`If-Match: *` 的语义是「只要资源存在就放行」——
 *    它**不提供任何版本约束**,拿它做条件写等于无条件覆盖(CAS 形同虚设)。
 *    客户端从来只用真实 etag,出现 `*` 一定是调用方搞错了,必须显式拒绝而非当作通配。
 *  返回 { ok, etag, wildcard }:wildcard=true 表示调用方传了 `*`,须由调用点拒绝。 */
function readIfMatch(headers) {
  const raw = (headers['if-match'] || '').trim();
  if (raw === '*') return { ok: false, wildcard: true, etag: '' };
  const etag = normEtag(raw);
  if (!etag) return { ok: false, wildcard: false, etag: '' };
  return { ok: true, wildcard: false, etag };
}

async function putCategory(method, headers, body, env, name) {
  if (method !== 'PUT') return fail(405, 'method', '不支持的请求方法');
  const raw = await bodyBytes(body);
  /* ★ `!raw` 拦不住空 body(2026-10-17 审计 P1):bodyBytes 返回 Uint8Array,
   *   而**空数组是真值**,`!raw` 恒为假 —— 于是 Content-Length: 0 的 PUT 会写出
   *   0 字节分类,接口照回 {ok:true},客户端下次读才 FormatError「无法解密」。
   *   空体不可能是合法密文(至少含 magic + 版本头),一律 400。 */
  if (!raw || raw.length === 0) return fail(400, 'empty-body', '请求体为空');
  if (raw.length > MAX_CAT_BYTES) return fail(413, 'too-large', `分类文件上限 ${MAX_CAT_BYTES / 1024 / 1024}MB`);
  const r2key = `${CAT_PREFIX}${name}.enc`;

  const createOnly = (headers['if-none-match'] || '').trim() === '*';
  const im = readIfMatch(headers);

  if (createOnly) {
    // 「仅新建」用官方条件写:R2PutOptions.onlyIf 支持 Headers,按 RFC 7232
    // 语义处理 If-None-Match: *(对象不存在才写入);条件失败 put() 返回 null。
    // ⚠️ 只能走 onlyIf —— 传不存在的选项名会被静默忽略(等于无条件写)。
    // ★ 先做同库重名(大小写/Unicode 兼容等价)检查:仅大小写不同的名字在 R2 里是两个键,
    //   不拦就会并存「API」与「api」,用户在界面上分不清哪个是哪个。
    const dup = await findCatNameConflict(env, name);
    if (dup) return fail(409, 'exists', `已存在仅大小写不同的分类「${dup}」`);
    const res = await env.VAULT.put(r2key, raw, { onlyIf: onlyIfNoneMatchStar() });
    if (!res) return fail(409, 'exists', '分类已存在');
    return json({ ok: true, etag: res.etag }, 201);
  }

  if (im.wildcard) {
    // If-Match: * 不做通配(见 readIfMatch 注释):它等于放弃版本约束,不能当条件写用
    return fail(428, 'need-if-match', 'If-Match: * 不是有效的条件写,请带上真实 etag');
  }
  if (!im.ok) return fail(428, 'need-if-match', '缺少 If-Match(条件写,防多端互相覆盖)');
  /* ★ 常规保存只需要知道「对象还在」和它的当前大小,不必把旧密文读进 isolate:
   *   30MB 分类时 get 旧包 + put 新包 = 两份同时在内存里,两并发就逼近 128MB 上限。
   *   只有确实要写备份(窗口到期 / 强制备份)时才 get 旧包。 */
  const head = await env.VAULT.head(r2key);
  if (!head) return fail(404, 'missing', '分类已被其他设备删除');
  const backupRequired = (headers[BACKUP_REQUIRED_HEADER] || '').trim() === '1';
  let needBackup = backupRequired;
  if (!needBackup) {
    const latest = await latestBackupAt(env, name);
    needBackup = !latest || Date.now() - latest >= BACKUP_WINDOW_MS;
  }
  let oldBytes = null;
  let preBackup = null;
  if (needBackup) {
    const current = await env.VAULT.get(r2key);
    if (!current) return fail(404, 'missing', '分类已被其他设备删除');
    oldBytes = current instanceof Uint8Array ? current : new Uint8Array(await current.arrayBuffer());
    /* 不可逆动作:先把旧版落盘,成功才允许覆盖。失败 → 503,主数据一个字节都不动。 */
    if (backupRequired) {
      preBackup = await writeBackup(env, name, oldBytes);
      if (!preBackup.ok) {
        return fail(503, 'backup-failed', `旧版备份失败，已取消覆盖：${preBackup.message}`);
      }
    }
  }
  const res = await env.VAULT.put(r2key, raw, { onlyIf: { etagMatches: im.etag } });
  if (!res) {
    await discardBackup(env, preBackup); // 没替换任何版本 → 撤回这份「备份」
    return fail(412, 'conflict', '服务器上的版本已变化(其他设备刚保存),请刷新后重试');
  }
  let backup = 'skipped';
  if (needBackup) {
    if (backupRequired) {
      backup = 'ok';
    } else {
      // 常规保存:主数据已成功,备份失败只能如实上报,不能回滚
      const b = await writeBackup(env, name, oldBytes);
      backup = b.ok ? 'ok' : 'failed';
      if (b.ok) await rotateBackups(env, b);
    }
  }
  // 先备份后 CAS 的路径:现在才确认主数据已提交,可以安全轮换旧备份
  if (preBackup?.ok) await rotateBackups(env, preBackup);
  return json({ ok: true, etag: res.etag, backup });
}

/** 在同一库内找「与 name 仅大小写/Unicode 兼容等价、但键名不同」的既有分类。
 *  找到返回那个既有名字(供报错提示),否则返回 null。
 *  清单超过安全上限时必须报错,不能只查前 50 页就放行重名。 */
async function findCatNameConflict(env, name) {
  const fold = catNameFold(name);
  const objects = requireCompleteList(CAT_PREFIX, await listAll(env.VAULT, CAT_PREFIX));
  for (const o of objects) {
    /* ★ 只认本应用的键(2026-10-17 审计 P2):桶里若有 cats/readme.txt 这类外来
     *   对象,盲切 slice(..., -4) 会得到一个根本不存在的「分类名」,它还会参与
     *   大小写折叠比对,制造假 409。 */
    if (!o.key.endsWith(CAT_SUFFIX)) continue;
    const other = o.key.slice(CAT_PREFIX.length, -CAT_SUFFIX.length);
    if (other !== name && catNameFold(other) === fold) return other;
  }
  return null;
}

async function deleteCategory(headers, env, name) {
  const r2key = `${CAT_PREFIX}${name}.enc`;
  const existing = await env.VAULT.head(r2key);
  if (!existing) return fail(404, 'missing', '分类不存在');
  // ★ 条件删除:**一律要求 If-Match**,与 PUT 对齐。
  //   此前 delete 缺头时直接跳过全部校验无条件删 —— 与 PUT 的 428 守卫不对称:
  //   「设备 A 删除」或「改名的删除半程」会把设备 B 刚保存的新版一并删掉,
  //   且客户端拿不到任何提示,属静默数据丢失。
  //   R2 的 delete 不支持条件参数,head 比对是纯函数核心能做的最强校验。
  const im = readIfMatch(headers);
  if (im.wildcard) {
    return fail(428, 'need-if-match', 'If-Match: * 不是有效的条件删除,请带上真实 etag');
  }
  if (!im.ok) return fail(428, 'need-if-match', '缺少 If-Match(条件删除,防误删其他设备刚存的新版)');
  if (normEtag(existing.etag) !== im.etag) {
    return fail(412, 'conflict', '分类刚被其他设备修改,请重新打开后再删除');
  }
  const old = await env.VAULT.get(r2key);
  if (!old) return fail(404, 'missing', '分类不存在');
  const oldBytes = old instanceof Uint8Array ? old : new Uint8Array(await old.arrayBuffer());
  /* ★ 删除是**不可逆**动作:先备份,备份失败就中止(503),绝不先删再报告没备份。
   *   旧实现吞掉备份失败继续 delete,客户端还照常提示「旧版本已自动备份」。 */
  const preBackup = await writeBackup(env, name, oldBytes);
  if (!preBackup.ok) {
    return fail(503, 'backup-failed', `旧版备份失败，已取消删除：${preBackup.message}`);
  }
  // delete 前最后核对一次版本:上面 head→get→backup 之间仍可能被并发写插空,
  // 这次比对把竞态窗口压缩到最后一步(R2 的 delete 不支持条件参数,这是极限)
  const latest = await env.VAULT.head(r2key);
  if (latest && normEtag(latest.etag) !== im.etag) {
    await discardBackup(env, preBackup);
    return fail(412, 'conflict', '分类刚被其他设备修改,请重新打开后再删除');
  }
  await env.VAULT.delete(r2key);
  await rotateBackups(env, preBackup); // 只有删除成功后才轮换旧备份
  return empty();
}

/* ---------------- 纯函数核心 ---------------- */

/**
 * @param {string} method
 * @param {string} url 完整 URL(用 URL 解析查询参数)
 * @param {Record<string,string>} headers 全小写键名
 * @param {Uint8Array|null|(() => Promise<Uint8Array|null>)} body 字节,或惰性取体函数(鉴权通过后才物化)
 * @param {object} env { VAULT: R2 绑定, ACCESS_KEY?: string }
 * @returns {{status:number, headers:object, body:Uint8Array|string|null}}
 */
export async function handleApi(method, url, headers, body, env) {
  const u = new URL(url);
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api') return fail(404, 'not-found', '未知路径');

  // 跨站预检一律不认:本服务不提供任何 CORS 能力,凡带自定义头(Authorization /
  // X-Access-Key)的跨站请求都过不了预检,也就发不出真实请求。
  if (method === 'OPTIONS') return fail(405, 'method', '不支持的请求方法');

  const resource = parts[1];
  const ip = headers['cf-connecting-ip'] || 'unknown';

  if (isRateBlocked(ip)) return fail(429, 'rate-limited', '失败次数过多,请稍后再试', RATE_HEADERS);

  /* ---- 访问密钥门:所有 /api/* 共用;未配置/过弱一律拒绝服务 ---- */
  const gate = accessKeyGate(env);
  if (!gate.open) {
    if (gate.reason === 'unset' || gate.reason === 'weak') {
      const why = gate.reason === 'unset'
        ? '服务端尚未设置 ACCESS_KEY'
        : `ACCESS_KEY 过短(至少 ${MIN_ACCESS_KEY_LEN} 个字符)`;
      // fail closed:vault.json 是离线爆破的唯一入口,门没装好就什么都别给
      return fail(503, 'setup-required',
        `${why},已拒绝全部请求以保护 vault.json。请在部署目录执行:npx wrangler secret put ACCESS_KEY`);
    }
    if (!(await accessKeyMatches(headers['x-access-key'] || '', gate.key))) {
      recordAuthFail(ip, !!headers['x-access-key']); // 只对「带着密钥来试」计数
      return fail(401, 'access-key', '需要访问密钥(X-Access-Key)');
    }
  }

  /* ---- 免鉴权:vault.json 的读与首次创建 / 改密码 ---- */
  if (resource === 'vault' && parts.length === 2) {
    if (method === 'GET') {
      const v = await loadVault(env);
      if (!v) return fail(404, 'no-vault', '库尚未创建');
      return {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', ...SEC_HEADERS, etag: quote(v.etag) },
        body: JSON.stringify(v.json),
      };
    }
    if (method === 'PUT') {
      const raw = await bodyBytes(body);
      if (!raw || raw.length === 0) return fail(400, 'empty-body', '请求体为空');
      if (raw.length > MAX_VAULT_BYTES) return fail(413, 'too-large', 'vault.json 过大');
      let parsed;
      try {
        parsed = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return fail(400, 'bad-json', 'vault.json 不是合法 JSON');
      }
      if (parsed?.magic !== 'JMBIJI' || !parsed?.kdf || !parsed?.wrap
        || !parsed?.auth?.hash || !/^[0-9a-f]{64}$/.test(parsed.auth.hash)) {
        return fail(400, 'bad-vault', 'vault.json 结构不合法');
      }
      if (await authOk(headers, env)) {
        // 改主密码:If-Match CAS 覆盖。
        // 这里不再额外读一次 vault.json 做存在性判断:能通过 authOk 就说明它存在,
        // 真正的不存在/被改由 R2 的条件写兜底(返回 null → 412)。
        const ifMatch = normEtag(headers['if-match']);
        if (!ifMatch) return fail(428, 'need-if-match', '缺少 If-Match');
        // ⚠️ 不能用**客户端带回来的** etag 做 onlyIf:它经 CF 边缘往返时,压缩后的
        //    JSON 会被改写成弱验证器(W/"..."),与对象真实 etag 永远对不上 ——
        //    表现为「恒 412、重新解锁也没用」。所以先 head 取服务端此刻的真实 etag:
        //    既做业务层比对(你的认知是否还是当前版本 → 可给出可读的 412 文案),
        //    又把它当作下面原子条件写的基线。
        const cur = await env.VAULT.head(VAULT_KEY);
        if (!cur || normEtag(cur.etag) !== ifMatch) {
          return fail(412, 'conflict', 'vault.json 已被其他会话修改,请重新解锁');
        }
        // ★ head 与 put 之间还有一次网络往返,窗口天然存在 —— 所以 put 必须带条件。
        //   此前这里是**无条件 put**:两个会话各自读到同一个 etag 后交错写会双双 200,
        //   catMeta(置顶/顺序/篇数)与刚改的新主密码被静默覆盖。
        //   (2026-09-29 审计 P2-8:离线给 put 注入延迟即复现 200/200。)
        //   分类路径自始就是原子的(见上方 putCategory 的 onlyIf.etagMatches),
        //   本次把 vault 路径补成同一语义 —— 两条路径不再一个有条件、一个没有。
        /* ★ 改主密码是**不可逆**操作:旧 wrap 一旦被覆盖,新 vault 若解不开 DEK,
         *   全库就永久不可解。所以必须**先备份、备份成功才覆盖**;备份失败回 503,
         *   vault.json 保持原样(旧实现先覆盖后备份,备份失败只剩一句日志)。
         *   落在 backup/vault/vault.<ts>.enc,与分类备份前缀互不交叉。 */
        const before = await env.VAULT.get(VAULT_KEY);
        if (!before) return fail(412, 'conflict', 'vault.json 已被其他会话修改,请重新解锁');
        const beforeBytes = before instanceof Uint8Array ? before : new Uint8Array(await before.arrayBuffer());
        const preBackup = await writeBackup(env, 'vault', beforeBytes);
        if (!preBackup.ok) {
          return fail(503, 'backup-failed', `旧版 vault 备份失败，已取消改密码：${preBackup.message}`);
        }
        const res = await env.VAULT.put(VAULT_KEY, raw, { onlyIf: { etagMatches: normEtag(cur.etag) } });
        if (!res) {
          await discardBackup(env, preBackup); // 没替换任何版本 → 撤回这份「备份」
          return fail(412, 'conflict', 'vault.json 已被其他会话修改,请重新解锁');
        }
        await rotateBackups(env, preBackup); // 只有 vault.json 确认写入后才轮换
        return json({ ok: true, etag: res.etag, backup: 'ok' });
      }
      // 建库:只允许创建一次
      const created = await env.VAULT.put(VAULT_KEY, raw, { onlyIf: onlyIfNoneMatchStar() });
      if (!created) return fail(409, 'exists', '库已存在,请直接解锁');
      return json({ ok: true, etag: created.etag }, 201);
    }
    return fail(405, 'method', '不支持的请求方法');
  }

  /* ---- 其余全部需要 Bearer 鉴权 ---- */
  if (!(await authOk(headers, env))) {
    recordAuthFail(ip, !!headers.authorization); // 只对「带着令牌来试」计数
    return fail(401, 'bad-token', '鉴权失败(令牌缺失或不正确)');
  }
  clearAuthFail(ip);

  if (resource === 'cats' && parts.length === 2 && method === 'GET') {
    const objects = requireCompleteList(CAT_PREFIX, await listAll(env.VAULT, CAT_PREFIX));
    /* ★ 先按后缀过滤再切(2026-10-17 审计 P2):盲切会把 cats/readme.txt 变成
     *   分类「readme」—— 点开 404、删也 404、刷新又回来,永远清不掉的幻影分类。 */
    const cats = objects.filter((o) => o.key.endsWith(CAT_SUFFIX)).map((o) => ({
      name: o.key.slice(CAT_PREFIX.length, -CAT_SUFFIX.length),
      size: o.size,
      uploaded: o.uploaded instanceof Date ? o.uploaded.getTime() : o.uploaded,
    }));
    return json({ cats });
  }

  if (resource === 'cat' && parts.length === 2) {
    const name = validCatName(u.searchParams.get('key') ?? '');
    if (!name) return fail(400, 'bad-name', '分类名不合法');
    if (method === 'GET') {
      const obj = await env.VAULT.get(`${CAT_PREFIX}${name}.enc`);
      if (!obj) return fail(404, 'missing', '分类不存在');
      const buf = obj instanceof Uint8Array ? obj : new Uint8Array(await obj.arrayBuffer());
      return binary(buf, { etag: quote(obj.etag) });
    }
    if (method === 'PUT') return putCategory(method, headers, body, env, name);
    if (method === 'DELETE') return deleteCategory(headers, env, name);
    return fail(405, 'method', '不支持的请求方法');
  }

  /* ---- 备份读取(只读,鉴权后) ----
   * 此前 backup/ 只有写没有读,「服务器上留了 10 份」对用户是不可见的:
   * 误覆盖后应用内没有任何恢复入口。这里补三条只读接口:
   *   GET /api/backup-groups → 所有备份分组(含已删除/改名前的旧目录)
   *   GET /api/backups?key=分类   → 该分类的备份清单(新→旧)
   *   GET /api/backup?key=分类&file=文件名 → 下载一份备份密文(客户端解密)
   * 文件名必须能解析回**同一个分类**,否则拒绝 —— 防止拿 A 分类的 key 读 B 分类的备份。 */
  /* ---- 备份分组(只读,鉴权后) ----
   * 侧栏「备份中心」要能在分类已被删除/改名后仍看到它的旧备份:
   * 只靠 GET /api/backups?key=名 不够 —— 分类名已经从清单里消失,前端根本不知道
   * 该拿哪个名字来问。这里一次性列出 backup/ 下所有合法分类目录,只回元信息。 */
  if (resource === 'backup-groups' && parts.length === 2 && method === 'GET') {
    const objects = requireCompleteList(BACKUP_PREFIX, await listAll(env.VAULT, BACKUP_PREFIX));
    const groups = new Map();
    for (const o of objects) {
      const rest = o.key.slice(BACKUP_PREFIX.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) continue;
      const name = rest.slice(0, slash);
      const file = rest.slice(slash + 1);
      if (!validCatName(name)) continue;
      const parsed = parseBackupFileName(file);
      if (!parsed || parsed.base !== name) continue;
      const uploaded = o.uploaded instanceof Date ? o.uploaded.getTime() : Number(o.uploaded) || 0;
      const g = groups.get(name) || { name, count: 0, latest: 0, latestFile: '' };
      g.count += 1;
      if (uploaded >= g.latest) { g.latest = uploaded; g.latestFile = file; }
      groups.set(name, g);
    }
    const list = [...groups.values()].sort((a, b) => b.latest - a.latest);
    return json({ groups: list });
  }

  if (resource === 'backups' && parts.length === 2 && method === 'GET') {
    const name = validCatName(u.searchParams.get('key') ?? '');
    if (!name) return fail(400, 'bad-name', '分类名不合法');
    const prefix = `${BACKUP_PREFIX}${name}/`;
    const objects = requireCompleteList(prefix, await listAll(env.VAULT, prefix));
    const backups = objects
      .map((o) => ({ file: o.key.slice(prefix.length), size: o.size, uploaded: o.uploaded instanceof Date ? o.uploaded.getTime() : o.uploaded }))
      .filter((b) => {
        const parsed = parseBackupFileName(b.file);
        return parsed && parsed.base === name;
      })
      .sort((a, b) => b.uploaded - a.uploaded);
    return json({ backups });
  }

  if (resource === 'backup' && parts.length === 2 && method === 'GET') {
    const name = validCatName(u.searchParams.get('key') ?? '');
    const file = u.searchParams.get('file') ?? '';
    if (!name) return fail(400, 'bad-name', '分类名不合法');
    const parsed = parseBackupFileName(file);
    // 只允许「本分类目录下的合法备份名」;file 里带 / 也解析不出来,天然挡掉路径穿越
    if (!parsed || parsed.base !== name || parsed.name !== file) {
      return fail(400, 'bad-name', '备份文件名不合法');
    }
    const obj = await env.VAULT.get(`${BACKUP_PREFIX}${name}/${file}`);
    if (!obj) return fail(404, 'missing', '备份不存在或已按保留策略轮换掉');
    const buf = obj instanceof Uint8Array ? obj : new Uint8Array(await obj.arrayBuffer());
    return binary(buf, { etag: quote(obj.etag) });
  }

  if (resource === 'blobs' && parts.length === 2 && method === 'GET') {
    const objects = requireCompleteList(BLOB_PREFIX, await listAll(env.VAULT, BLOB_PREFIX));
    const blobs = objects.map((o) => ({
      name: o.key.slice(BLOB_PREFIX.length),
      size: o.size,
      uploaded: o.uploaded instanceof Date ? o.uploaded.getTime() : o.uploaded,
    }));
    // names 保留给既有调用方;blobs 是给「全库导出」用的(要先知道总量才能提示大小)
    return json({ names: blobs.map((b) => b.name), blobs });
  }

  if (resource === 'blob' && parts.length === 2) {
    const name = u.searchParams.get('key') ?? '';
    if (!BLOB_NAME_RE.test(name)) return fail(400, 'bad-name', '附件名不合法');
    const key = `${BLOB_PREFIX}${name}`;
    if (method === 'GET') {
      const obj = await env.VAULT.get(key);
      if (!obj) return fail(404, 'missing', '附件不存在');
      const buf = obj instanceof Uint8Array ? obj : new Uint8Array(await obj.arrayBuffer());
      return binary(buf);
    }
    if (method === 'PUT') {
      const raw = await bodyBytes(body);
      /* 同 putCategory:`!raw` 对空 Uint8Array 恒为假,空附件会写成 0 字节(2026-10-17 审计 P1)。 */
      if (!raw || raw.length === 0) return fail(400, 'empty-body', '请求体为空');
      if (raw.length > MAX_BLOB_BYTES) return fail(413, 'too-large', `附件上限 ${MAX_BLOB_BYTES / 1024 / 1024}MB`);
      const res = await env.VAULT.put(key, raw, { onlyIf: onlyIfNoneMatchStar() });
      return json({ ok: true, existed: !res }, res ? 201 : 200);
    }
    if (method === 'DELETE') {
      await env.VAULT.delete(key);
      return empty();
    }
    return fail(405, 'method', '不支持的请求方法');
  }

  return fail(404, 'not-found', '未知接口');
}

/* ---------------- CF Workers 适配层 ---------------- */

/** 读 body 之前的预检判据。抽成纯函数是刻意的:适配层要构造真 Request/Response,
 *  而受限沙箱里 undici 的惰性 WASM 必然实例化失败,端到端那一步无法离线断言;
 *  这条判据本身(防 100MB body 打爆 128MB isolate)必须被测到。 */
export function declaredTooLarge(contentLength) {
  const n = Number(contentLength || 0);
  return Number.isFinite(n) && n > MAX_REQUEST_BYTES;
}

/** PUT/POST 必须声明长度:chunked(无 Content-Length)会绕过长度预检,
 *  让未认证流量把超大请求体灌进 isolate 内存 → 一律 411 拒收。
 *  抽成纯函数:受限环境构造不了真 Request,单测直接钉这条判据。 */
export function missingDeclaredLength(method, contentLength) {
  if (method !== 'PUT' && method !== 'POST') return false;
  return !/^\d+$/.test(String(contentLength ?? '').trim());
}

const errorResponse = (status, code, message) => new Response(
  JSON.stringify({ error: code, message }),
  { status, headers: { 'content-type': 'application/json; charset=utf-8', ...SEC_HEADERS } },
);

/** Request → 纯函数核心(测试与本地 dev-server 也用这个入口) */
export async function handleApiRequest(request, env) {
  try {
    // 先看声明长度再决定要不要读:不预检的话,平台不会替你拦住大 body
    if (missingDeclaredLength(request.method, request.headers.get('content-length'))) {
      return errorResponse(411, 'length-required', '缺少 Content-Length');
    }
    if (declaredTooLarge(request.headers.get('content-length'))) {
      return errorResponse(413, 'too-large', '请求体过大');
    }
    const headers = {};
    for (const [k, v] of request.headers.entries()) headers[k] = v;
    let body = null;
    if (request.method === 'PUT' || request.method === 'POST') {
      // ★ 惰性取体:handleApi 内部先过访问密钥门与 Bearer 鉴权,通过后才真正读。
      //   以前是进门之前先 arrayBuffer() 全量读入 —— 未认证请求也能打满 isolate 内存。
      body = () => request.arrayBuffer().then((b) => new Uint8Array(b));
    }
    const out = await handleApi(request.method, request.url, headers, body, env);
    return new Response(out.body, { status: out.status, headers: out.headers });
  } catch (e) {
    // 顶层兜底:任何未捕获异常都必须返回结构化错误,而不是让平台吐出无法诊断的裸 1101 错误页
    /* ★ 库损坏必须与普通 5xx 分开报(2026-10-17 审计 P2):客户端把 5xx 一律归为
     *   瞬时错误(网络抖动,下次照常重试),一份真坏掉的库只会让用户反复看到
     *   「请稍后重试」—— 等不到「该从备份恢复了」这句唯一有用的信息。 */
    /* 超长清单必须明确失败,不能把前 50 页当全量交给导出/清理/重名检查。 */
    if (e instanceof ListTruncatedError) {
      console.error('[jmbiji] 清单截断:', e.message);
      return errorResponse(507, 'list-truncated', e.message);
    }
    if (e instanceof VaultCorruptError) {
      console.error('[jmbiji] vault.json 损坏:', e.message);
      return errorResponse(500, 'vault-corrupt', 'vault.json 已损坏,无法解锁。请从 R2 的 backup/ 目录恢复,或导入此前导出的备份');
    }
    console.error('[jmbiji] 请求处理未捕获异常:', e);
    return errorResponse(500, 'internal', '服务器内部错误,请稍后重试');
  }
}

export default {
  async fetch(request, env) {
    return handleApiRequest(request, env);
  },
};

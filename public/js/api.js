/* ============================================================
 * JMbiji 云端 API 客户端(仅浏览器)—— 与同源 Worker 通信
 *
 * 令牌:解锁/建库时由主密码派生,仅存内存;锁屏即清除。
 * 每个写请求都带 etag 条件(CAS),多端同时保存不会静默覆盖。
 * 无第三方代码、无 innerHTML,令牌的暴露面只有本应用自身。
 * ============================================================ */

let token = null;          // hex64;null = 未解锁
let accessKey = null;      // 可选访问密钥门(localStorage 持久,便于下次使用)

export class ApiError extends Error {
  /** @param {number} status @param {string} code */
  constructor(message, status, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function setToken(hex) { token = hex; }
export function clearToken() { token = null; }
/** 取当前令牌。改主密码会换掉它,「记住本设备」需要在换完后重新落盘。 */
export function getToken() { return token; }

const AK_STORE = 'jmbiji.accessKey';

export function loadAccessKey() {
  try { accessKey = localStorage.getItem(AK_STORE) || null; } catch { accessKey = null; }
  return accessKey;
}

export function saveAccessKey(key) {
  accessKey = key || null;
  try {
    if (accessKey) localStorage.setItem(AK_STORE, accessKey);
    else localStorage.removeItem(AK_STORE);
  } catch { /* 隐私模式下不可持久,忽略 */ }
}

/* ---------------- 请求原语 ---------------- */

/** 响应头里的 etag → 内部统一使用的**裸值**(去引号 + 去弱验证器前缀)。
 *
 * ★ 必须同时剥 `W/`(2026-10-12 全站审计):CF 边缘会把压缩过的响应里的强 etag
 *   改写成弱验证器 `W/"…"`,原样存下来再拼进 `If-Match` 会让服务端归一对不上,
 *   表现是「恒 412,重新打开、重新解锁都没用」。
 *   此前这条知识只写在 fetchVault 一处注释里、也只有那一处剥了 —— 分类那条(读
 *   二进制响应)漏着一半:现在只有这一个实现,盖不到的地方也看得见。 */
function normEtag(raw) {
  return String(raw || '').replace(/"/g, '').replace(/^W\//i, '');
}

/** 请求超时。取值要容得下最慢一档(50MB 附件上传在慢网络下可能要几十秒)。 */
const REQUEST_TIMEOUT_MS = 120_000;

/** @param {{timeoutMs?:number}} [opt] 单次覆盖超时:启动探测用短超时(10s),
 *  50MB 附件上传仍走默认 120s —— 断网时锁屏不该转两分钟圈(2026-10-06 审计 P3) */
async function req(path, { method = 'GET', body = null, headers = {}, timeoutMs = 0 } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (accessKey) h['X-Access-Key'] = accessKey;
  let res;
  try {
    res = await fetch(path, { method, headers: h, body, signal: AbortSignal.timeout(timeoutMs || REQUEST_TIMEOUT_MS) });
  } catch (e) {
    throw new ApiError(`无法连接服务器:${e.message}`, 0, 'network');
  }
  if (res.status === 429) {
    // 服务端限流响应带 retry-after;以前被丢弃,用户只看到干巴巴的失败
    const after = Number(res.headers.get('retry-after') || 0);
    throw new ApiError(after > 0 ? `请求过于频繁,请 ${after} 秒后再试` : '请求过于频繁,请稍后再试', 429, 'rate-limited');
  }
  if (res.status === 401) {
    /* ★ 必须在这里读完响应体并当场构造错误(2026-09-29 审计 P3):
     *   旧写法只读了 .error 就 return res,调用方随后走 errFrom(res) → 第二次 res.json()
     *   抛「Body is unusable」(响应体只能读一次)被 catch 吞掉 ⇒ 服务端那句可读的 message
     *   永远取不到,用户只看到千篇一律的「服务器错误(401)」。
     *   code 与 status 语义保持不变:调用方靠 code=access-key 触发重输密钥、
     *   靠 status=401 判定「令牌失效 → 回锁屏」。 */
    let code = ''; let message = '';
    try { const j = await res.json(); code = j.error || ''; message = j.message || ''; } catch { /* 非 JSON */ }
    if (code === 'access-key') throw new ApiError(message || '需要访问密钥', 401, 'access-key');
    throw new ApiError(message || '鉴权失败(令牌缺失或不正确)', 401, code || 'bad-token');
  }
  if (res.status === 503) {
    // 服务端 fail closed(未配置/过弱的 ACCESS_KEY):把服务端那句可操作的
    // 提示原样带上来,别让用户看到一句「无法连接服务器」去猜。
    let code = ''; let message = '';
    try { const j = await res.json(); code = j.error || ''; message = j.message || ''; } catch { /* 非 JSON */ }
    throw new ApiError(message || '服务端未就绪(HTTP 503)', 503, code || 'setup-required');
  }
  return res;
}

async function errFrom(res) {
  let code = 'unknown'; let message = `服务器错误(${res.status})`;
  try {
    const j = await res.json();
    if (j.error) code = j.error;
    if (j.message) message = j.message;
  } catch { /* 非 JSON 响应体 */ }
  return new ApiError(message, res.status, code);
}

/* ---------------- 具体接口 ---------------- */

/** 拉取 vault.json(免鉴权)。@returns {{status, json?, etag?}} */
/** @param {{timeoutMs?:number}} [opt] 单次覆盖请求超时:启动探测用短超时,
 *  50MB 附件上传仍走默认的 120s(2026-10-06 审计 P3) */
export async function fetchVault(opt = {}) {
  const res = await req('/api/vault', { timeoutMs: opt.timeoutMs || 10_000 });
  if (res.status === 404) return { status: 404 };
  if (!res.ok) throw await errFrom(res);
  // W/ 前缀 = CF 边缘把压缩响应的强 etag 改写成了弱验证器,必须剥掉,否则 CAS 恒 412
  return { status: 200, json: await res.json(), etag: normEtag(res.headers.get('etag')) };
}

/** 建库(只允许创建)。返回 { status, etag };etag 供建库后的改密码 CAS 使用。 */
export async function createVaultJson(jsonText) {
  const res = await req('/api/vault', { method: 'PUT', body: jsonText, headers: { 'if-none-match': '*', 'content-type': 'application/json' } });
  if (!res.ok && res.status !== 409) throw await errFrom(res);
  let etag = null;
  if (res.ok) {
    try { etag = (await res.json()).etag; } catch { /* 非 JSON */ }
  }
  return { status: res.status, etag }; // 201(含 etag) | 409
}

/** 改主密码:覆盖 vault.json,带 CAS */
export async function putVaultJson(jsonText, etag) {
  if (!etag) {
    // 空 etag 会拼出 If-Match: "" → 服务端恒 428/412,报错误导;提前拦下并说人话
    throw new ApiError('vault 版本信息缺失,请刷新页面重新解锁后再试', 0, 'need-refresh');
  }
  const res = await req('/api/vault', { method: 'PUT', body: jsonText, headers: { 'if-match': `"${etag}"`, 'content-type': 'application/json' } });
  if (res.status === 412) throw new ApiError('vault.json 已被其他会话修改,请重新解锁', 412, 'conflict');
  if (!res.ok) throw await errFrom(res);
  const j = await res.json();
  return j.etag;
}

export async function listCats() {
  const res = await req('/api/cats');
  if (!res.ok) throw await errFrom(res);
  return (await res.json()).cats; // [{name,size,uploaded}]
}

export async function getCat(name) {
  const res = await req(`/api/cat?key=${encodeURIComponent(name)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw await errFrom(res);
  return { bytes: new Uint8Array(await res.arrayBuffer()), etag: normEtag(res.headers.get('etag')) };
}

/**
 * 写分类。etag = 上次见到的版本(null 配 createOnly = 新建)。
 * @param {{etag?:string|null, createOnly?:boolean, backupRequired?:boolean}} [opt]
 *   backupRequired=true:要求服务端**先备份旧版、备份成功才覆盖**(删除/强制覆盖用);
 *   备份失败服务端回 503 backup-failed,本函数按 ApiError 抛出,调用方不得当成保存成功。
 * @returns {{status:number, etag?:string, backup?:'ok'|'failed'|'skipped'}} 200/201 成功;409 已存在;412 冲突
 */
export async function putCat(name, bytes, { etag = null, createOnly = false, backupRequired = false } = {}) {
  const headers = { 'content-type': 'application/octet-stream' };
  if (createOnly) headers['if-none-match'] = '*';
  else headers['if-match'] = `"${etag}"`;
  if (backupRequired) headers['x-backup-required'] = '1';
  const res = await req(`/api/cat?key=${encodeURIComponent(name)}`, { method: 'PUT', body: bytes, headers });
  if (!res.ok && res.status !== 409 && res.status !== 412) throw await errFrom(res);
  const out = { status: res.status };
  if (res.ok) {
    try {
      const j = await res.json();
      out.etag = j.etag || null;
      out.backup = j.backup || 'skipped';
    } catch { out.etag = null; out.backup = 'skipped'; }
  }
  return out;
}

/** 删除分类。etag = 本地见过的版本 → If-Match 条件删除(412 = 刚被其他设备改过) */
export async function deleteCat(name, etag = null) {
  const headers = {};
  if (etag) headers['if-match'] = `"${etag}"`;
  const res = await req(`/api/cat?key=${encodeURIComponent(name)}`, { method: 'DELETE', headers });
  if (!res.ok && res.status !== 404) throw await errFrom(res);
}

/** 分类的服务器备份清单(新→旧)。服务端只回文件名/大小/时间,内容需再 getBackup 取。 */
export async function listBackups(name) {
  const res = await req(`/api/backups?key=${encodeURIComponent(name)}`);
  if (!res.ok) throw await errFrom(res);
  return (await res.json()).backups;
}

/** 所有分类的备份分组(含已删除/改名前的旧目录)。只回元信息,不读密文。 */
export async function listBackupGroups() {
  const res = await req('/api/backup-groups');
  if (!res.ok) throw await errFrom(res);
  return (await res.json()).groups;
}

/** 取一份分类备份密文。file 必须是 listBackups 返回的原始文件名。 */
export async function getBackup(name, file) {
  const res = await req(`/api/backup?key=${encodeURIComponent(name)}&file=${encodeURIComponent(file)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw await errFrom(res);
  return new Uint8Array(await res.arrayBuffer());
}

export async function listBlobs() {
  const res = await req('/api/blobs');
  if (!res.ok) throw await errFrom(res);
  return (await res.json()).names;
}

/** 同 listBlobs,但带 size —— 「全库导出」要先知道总量才能提示大小。
 *  老版本 Worker 只回 names 时退化成 size=0(仍可用,只是提示不出总量)。 */
export async function listBlobInfo() {
  const res = await req('/api/blobs');
  if (!res.ok) throw await errFrom(res);
  const j = await res.json();
  return Array.isArray(j.blobs) ? j.blobs : (j.names || []).map((name) => ({ name, size: 0 }));
}

export async function getBlob(name) {
  const res = await req(`/api/blob?key=${encodeURIComponent(name)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw await errFrom(res);
  return new Uint8Array(await res.arrayBuffer());
}

/** 入库附件。返回 201(新写入)或 200(已存在,内容相同去重) */
export async function putBlob(name, bytes) {
  const res = await req(`/api/blob?key=${encodeURIComponent(name)}`, { method: 'PUT', body: bytes });
  if (!res.ok) throw await errFrom(res);
  return res.status;
}

export async function deleteBlob(name) {
  const res = await req(`/api/blob?key=${encodeURIComponent(name)}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) throw await errFrom(res);
}

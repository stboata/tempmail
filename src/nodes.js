import { HttpError, invalid } from "./errors.js";
import { ensureDatabase } from "./database.js";
import { localDomains, normalizeDomain } from "./mail.js";

export const HOP_HEADER = "X-Mail-Hop";
export const MAX_UPSTREAM_NODES = 20;
export const NODE_ACTIVE_TTL_MS = 2 * 60 * 60 * 1000;
export const NODE_PRUNE_TTL_MS = 24 * 60 * 60 * 1000;

const REGISTER_TIMEOUT_MS = 4000;
const LIST_TIMEOUT_MS = 3000;
const DETAIL_TIMEOUT_MS = 7000;
const CIRCUIT_FAIL_THRESHOLD = 2;
const CIRCUIT_COOLDOWN_MS = 60 * 1000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const AUTO_REGISTER_INTERVAL_MS = 10 * 60 * 1000;
const MANUAL_CONNECT_THROTTLE_MS = 5000;
const MAX_DOMAINS_PER_NODE = 50;

const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PREFIXED_ID_RE =
  /^([a-z0-9][a-z0-9_-]{0,23})~([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

let lastRegistration = { fingerprint: "", at: 0, error: "" };
let lastConnectAttempt = 0;
const circuitState = new Map(); // nodeId -> { failures, openUntil }

export function resetNodeCaches() {
  lastRegistration = { fingerprint: "", at: 0, error: "" };
  lastConnectAttempt = 0;
  circuitState.clear();
}

export function getHubRegistrationState() {
  return {
    connected: Boolean(lastRegistration.at && !lastRegistration.error),
    lastRegisteredAt: lastRegistration.at,
    lastError: lastRegistration.error,
  };
}

export function isCircuitOpen(nodeId, now = Date.now()) {
  const entry = circuitState.get(nodeId);
  if (!entry) return false;
  if (entry.openUntil > now) return true;
  if (entry.openUntil > 0) {
    // 冷却期结束后只放行 1 次探测（5 秒租约），避免并发请求同时击穿
    entry.openUntil = now + 5000;
  }
  return false;
}

export function recordNodeSuccess(nodeId) {
  circuitState.delete(nodeId);
}

export function recordNodeFailure(nodeId, now = Date.now()) {
  const prev = circuitState.get(nodeId) || { failures: 0, openUntil: 0 };
  const failures = prev.failures + 1;
  circuitState.set(nodeId, {
    failures,
    openUntil: failures >= CIRCUIT_FAIL_THRESHOLD ? now + CIRCUIT_COOLDOWN_MS : 0,
  });
}

export function hubModeEnabled(env) {
  const raw = String(env.HUB_MODE || "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function clusterKey(env) {
  if (
    typeof env.CLUSTER_KEY !== "string" ||
    !/^[\x21-\x7e]+$/.test(env.CLUSTER_KEY)
  )
    return "";
  return env.CLUSTER_KEY;
}

export function encodeMessageId(nodeId, rawId) {
  return !nodeId || nodeId === "local" ? rawId : `${nodeId}~${rawId}`;
}

export function decodeMessageId(value) {
  const id = String(value || "");
  if (UUID_RE.test(id)) return { nodeId: "local", rawId: id };
  const match = PREFIXED_ID_RE.exec(id);
  if (match && match[1] !== "local")
    return { nodeId: match[1], rawId: match[2] };
  return null;
}

function isLocalHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

function isBlockedHostname(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  )
    return true;
  if (host.includes(":") || host.startsWith("[") || /^[\d.]+$/.test(host))
    return true;
  if (!host.includes(".")) return true;
  return !/^[a-z0-9.-]+$/.test(host);
}

export function validateNodeUrl(rawUrl, requestUrl, { allowLocal = false } = {}) {
  let input = String(rawUrl || "")
    .trim()
    .replace(/\/+$/, "");
  if (!input || input.length > 256)
    invalid("节点网址无效，请填写节点域名或完整的 https:// 网址。");
  // 允许直接填写纯域名（如 node2.example.org，无协议头与路径），自动补全 https://
  if (!input.includes("://") && /^[a-z0-9.-]+$/i.test(input)) {
    input = `https://${input}`;
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    invalid("节点网址格式不正确，请填写节点域名或完整的 https:// 网址。");
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname && parsed.pathname !== "/")
  ) {
    invalid("节点网址只需填写域名根地址，例如 https://node2.example.com。");
  }
  const reqOrigin = requestUrl ? new URL(requestUrl) : null;
  const localDevAllowed = allowLocal || (reqOrigin && isLocalHost(reqOrigin.hostname));
  if (parsed.protocol === "http:") {
    if (!localDevAllowed || !isLocalHost(parsed.hostname))
      invalid("生产环境的节点网址必须使用 https:// 协议。");
  } else if (parsed.protocol === "https:") {
    if (isBlockedHostname(parsed.hostname)) {
      if (!(localDevAllowed && isLocalHost(parsed.hostname)))
        invalid("不允许使用内网、本地或纯 IP 节点地址，请使用公网域名。");
    }
  } else {
    invalid("节点网址仅支持 https:// 协议。");
  }
  if (reqOrigin && parsed.origin === reqOrigin.origin)
    invalid("不能将当前站点自身注册为子节点。");
  return parsed.origin;
}

export function validateNodeId(rawId) {
  const id = String(rawId || "")
    .trim()
    .toLowerCase();
  if (!id || id === "local" || !NODE_ID_RE.test(id))
    invalid("节点编号格式无效。");
  return id;
}

export function validateNodeKey(rawKey) {
  const key = String(rawKey || "").trim();
  if (!key || key.length > 256 || !/^[\x21-\x7e]+$/.test(key))
    invalid("节点密钥格式无效。");
  return key;
}

export function sanitizeDomains(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const d = normalizeDomain(item);
    if (d && !seen.has(d)) {
      seen.add(d);
      out.push(d);
      if (out.length >= MAX_DOMAINS_PER_NODE) break;
    }
  }
  return out;
}

function parseJsonDomains(raw) {
  try {
    return sanitizeDomains(JSON.parse(raw || "[]"));
  } catch {
    return [];
  }
}

async function stableNodeId(nodeUrl, explicitId) {
  if (explicitId) return validateNodeId(explicitId);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(nodeUrl),
  );
  const hex = [...new Uint8Array(digest)]
    .slice(0, 4)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `n_${hex}`;
}

function getFetcher(env) {
  return typeof env.__fetch === "function" ? env.__fetch : fetch;
}

async function readBoundedBytes(response, maxBytes) {
  const declared = Number(response.headers.get("Content-Length") || 0);
  if (declared > maxBytes) throw new Error("RESPONSE_TOO_LARGE");
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// ── 子节点主动向总控注册（Push Self-Registration） ─────────────
export function isChildConfigured(env) {
  return Boolean(
    String(env.HUB_URL || "").trim() &&
      String(env.NODE_URL || "").trim() &&
      clusterKey(env),
  );
}

export async function buildSelfPeerRecord(env, requestUrl = null) {
  let rawNodeUrl = String(env.NODE_URL || "").trim();
  if (!rawNodeUrl && requestUrl) {
    try {
      rawNodeUrl = new URL(requestUrl).origin;
    } catch {
      rawNodeUrl = "";
    }
  }
  if (!rawNodeUrl || typeof env.ACCESS_KEY !== "string" || !/^[\x21-\x7e]+$/.test(env.ACCESS_KEY))
    return null;
  const domains = localDomains(env);
  if (!domains.length) return null;
  try {
    const allowLocal =
      Boolean(requestUrl && isLocalHost(new URL(requestUrl).hostname)) ||
      rawNodeUrl.startsWith("http://localhost") ||
      rawNodeUrl.startsWith("http://127.0.0.1");
    const nodeUrl = validateNodeUrl(rawNodeUrl, null, { allowLocal });
    const id = await stableNodeId(nodeUrl, env.NODE_ID);
    return { id, url: nodeUrl, apiKey: env.ACCESS_KEY, domains };
  } catch {
    return null;
  }
}

async function syncReceivedPeers(env, peers, selfId, selfUrl, requestUrl, now) {
  if (!Array.isArray(peers) || !peers.length || !env.DB) return;
  await ensureDatabase(env.DB);
  const allowLocal =
    Boolean(requestUrl && isLocalHost(new URL(requestUrl).hostname)) ||
    String(selfUrl || "").startsWith("http://localhost") ||
    String(selfUrl || "").startsWith("http://127.0.0.1");
  let synced = 0;
  for (const peer of peers) {
    if (!peer || typeof peer !== "object") continue;
    try {
      const id = validateNodeId(peer.id);
      const url = validateNodeUrl(peer.url, selfUrl, { allowLocal });
      if (id === selfId || url === selfUrl) continue;
      const apiKey = validateNodeKey(peer.apiKey ?? peer.key);
      const domains = sanitizeDomains(peer.domains);
      if (!domains.length) continue;
      const seenAt =
        Number.isFinite(Number(peer.lastSeenAt)) && Number(peer.lastSeenAt) > 0
          ? Math.min(now, Number(peer.lastSeenAt))
          : now;
      await upsertClusterNode(env, { id, url, apiKey, domains, now: seenAt });
      synced++;
    } catch {
      /* 忽略无效节点记录 */
    }
  }
  return synced;
}

async function postRegistrationTo(targetUrl, payload, cKey, env) {
  const fetcher = getFetcher(env);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTER_TIMEOUT_MS);
  try {
    const response = await fetcher(`${targetUrl}/api/cluster/register`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cKey}`,
        "Content-Type": "application/json",
        [HOP_HEADER]: "1",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400)
      throw new Error("HUB_REDIRECT_BLOCKED");
    if (!response.ok) {
      let msg = `HTTP ${response.status}`;
      try {
        const err = await response.json();
        if (err?.error?.message) msg = err.error.message;
      } catch {
        /* ignore */
      }
      throw new Error(msg);
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("HUB_INVALID_RESPONSE");
    }
    if (!data || data.ok !== true) {
      throw new Error(data?.error?.message || "HUB_INVALID_RESPONSE");
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export async function registerWithHub(
  env,
  { force = false, requestUrl = null, manual = false } = {},
) {
  if (!isChildConfigured(env)) return { configured: false, ok: false };
  const now = Date.now();
  if (manual && now - lastConnectAttempt < MANUAL_CONNECT_THROTTLE_MS) {
    const ok = Boolean(lastRegistration.at && !lastRegistration.error);
    return { configured: true, ok, throttled: true, error: lastRegistration.error || "" };
  }
  if (manual) lastConnectAttempt = now;

  let hubUrl, nodeUrl, key, cKey, domains, id;
  try {
    const allowLocal =
      Boolean(requestUrl && isLocalHost(new URL(requestUrl).hostname)) ||
      String(env.HUB_URL || "").startsWith("http://localhost") ||
      String(env.HUB_URL || "").startsWith("http://127.0.0.1");

    hubUrl = validateNodeUrl(env.HUB_URL, null, { allowLocal });
    nodeUrl = validateNodeUrl(env.NODE_URL, hubUrl, { allowLocal });
    key = validateNodeKey(env.ACCESS_KEY);
    cKey = clusterKey(env);
    domains = localDomains(env);
    id = await stableNodeId(nodeUrl, env.NODE_ID);
  } catch (error) {
    const msg = String(error?.message || "子节点配置无效");
    console.error("hub_register_config_invalid", msg);
    lastRegistration = { ...lastRegistration, error: msg };
    return { configured: true, ok: false, error: msg };
  }

  const fingerprint = `${hubUrl}|${nodeUrl}|${key}|${domains.join(",")}|${id}`;
  if (
    !force &&
    lastRegistration.fingerprint === fingerprint &&
    now - lastRegistration.at < AUTO_REGISTER_INTERVAL_MS
  ) {
    return { configured: true, ok: true, skipped: true, id, domains };
  }

  const payload = { id, url: nodeUrl, apiKey: key, domains };
  try {
    const data = await postRegistrationTo(hubUrl, payload, cKey, env);
    let peersSynced = 0;
    if (Array.isArray(data?.peers) && data.peers.length) {
      peersSynced =
        (await syncReceivedPeers(env, data.peers, id, nodeUrl, requestUrl, Date.now())) || 0;
    }
    lastRegistration = { fingerprint, at: Date.now(), error: "" };
    return {
      configured: true,
      ok: true,
      id,
      domains,
      peersSynced,
      registeredAt: lastRegistration.at,
    };
  } catch (primaryError) {
    // 种子总控暂时不可达时，自动尝试向本地已知的其他节点续命心跳，保持集群其余节点互控不掉线
    let fallbackOk = false;
    if (env.DB) {
      try {
        const peers = await loadActiveNodes(env, nodeUrl, now);
        const candidates = peers
          .filter((p) => p.url !== hubUrl && p.url !== nodeUrl)
          .slice(0, 2);
        for (const peer of candidates) {
          try {
            const data = await postRegistrationTo(peer.url, payload, cKey, env);
            if (Array.isArray(data?.peers) && data.peers.length) {
              await syncReceivedPeers(env, data.peers, id, nodeUrl, requestUrl, Date.now());
            }
            fallbackOk = true;
          } catch {
            /* 尝试下一个备用节点 */
          }
        }
      } catch {
        /* 忽略备用表读取错误 */
      }
    }
    const msg = String(primaryError?.message || "连接总控失败");
    console.error("hub_register_failed", msg);
    lastRegistration = { ...lastRegistration, error: fallbackOk ? "" : msg };
    if (fallbackOk) {
      lastRegistration.at = Date.now();
      return {
        configured: true,
        ok: true,
        fallback: true,
        id,
        domains,
        registeredAt: lastRegistration.at,
      };
    }
    return {
      configured: true,
      ok: false,
      error: msg,
    };
  }
}

// ── 总控节点表读取与自动清理 ──────────────────────────────────
export function parseEnvNodes(env, requestUrl) {
  const raw = String(env.UPSTREAM_NODES || "").trim();
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("invalid_upstream_nodes_env");
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const nodes = [];
  const seenIds = new Set();
  const seenUrls = new Set();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    try {
      const id = validateNodeId(item.id);
      const url = validateNodeUrl(item.url, requestUrl);
      const apiKey = validateNodeKey(item.key ?? item.apiKey);
      const domains = sanitizeDomains(item.domains);
      if (!domains.length || seenIds.has(id) || seenUrls.has(url)) continue;
      seenIds.add(id);
      seenUrls.add(url);
      nodes.push({ id, url, apiKey, domains, source: "env" });
    } catch {
      console.error("skipped_invalid_env_node", item?.id || "unknown");
    }
    if (nodes.length >= MAX_UPSTREAM_NODES) break;
  }
  return nodes;
}

export async function loadActiveNodes(env, requestUrl, now = Date.now()) {
  const envNodes = parseEnvNodes(env, requestUrl);
  const seenIds = new Set(envNodes.map((n) => n.id));
  const seenUrls = new Set(envNodes.map((n) => n.url));
  const minSeen = now - NODE_ACTIVE_TTL_MS;
  // 按最新心跳倒序排列，节点迁移域名或更换网址后立刻优先路由到最新节点
  const result = await env.DB.prepare(
    "SELECT id,url,api_key AS apiKey,domains,last_seen_at AS lastSeenAt FROM nodes WHERE last_seen_at = 0 OR last_seen_at >= ? ORDER BY last_seen_at DESC, updated_at DESC, id ASC",
  )
    .bind(minSeen)
    .all();
  const dbNodes = [];
  for (const row of result.results || []) {
    if (seenIds.has(row.id) || seenUrls.has(row.url)) continue;
    const domains = parseJsonDomains(row.domains);
    if (!domains.length) continue;
    dbNodes.push({
      id: row.id,
      url: row.url,
      apiKey: row.apiKey,
      domains,
      lastSeenAt: Number(row.lastSeenAt) || 0,
      source: "cluster",
    });
    if (envNodes.length + dbNodes.length >= MAX_UPSTREAM_NODES) break;
  }
  return [...envNodes, ...dbNodes];
}

export async function upsertClusterNode(env, { id, url, apiKey, domains, now }) {
  if (!domains.length) {
    await env.DB.prepare("DELETE FROM nodes WHERE id = ? OR url = ?")
      .bind(id, url)
      .run();
    return { removed: true };
  }
  const existing = await env.DB.prepare(
    "SELECT id FROM nodes WHERE id = ? OR url = ?",
  )
    .bind(id, url)
    .first();
  if (!existing) {
    const countRow = await env.DB.prepare("SELECT count(*) AS c FROM nodes").first();
    if ((countRow?.c || 0) >= MAX_UPSTREAM_NODES) {
      throw new HttpError(
        400,
        "NODE_LIMIT_REACHED",
        `总控最多支持接入 ${MAX_UPSTREAM_NODES} 个子节点。`,
      );
    }
  }
  await env.DB.prepare("DELETE FROM nodes WHERE url = ? AND id != ?")
    .bind(url, id)
    .run();
  await env.DB.prepare(
    `INSERT INTO nodes (id,url,api_key,domains,last_seen_at,updated_at)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       url = excluded.url,
       api_key = excluded.api_key,
       domains = excluded.domains,
       last_seen_at = excluded.last_seen_at,
       updated_at = excluded.updated_at`,
  )
    .bind(id, url, apiKey, JSON.stringify(domains), now, now)
    .run();
  // 子节点主动心跳恢复后，立刻解除该节点的熔断状态
  recordNodeSuccess(id);
  return { removed: false };
}

export async function pruneStaleNodes(db, now = Date.now()) {
  const cutoff = now - NODE_PRUNE_TTL_MS;
  await db
    .prepare("DELETE FROM nodes WHERE last_seen_at > 0 AND last_seen_at < ?")
    .bind(cutoff)
    .run();
}

export function buildDomainRouting(localDomainList, nodes) {
  const domainToNode = new Map();
  const localOut = [];
  const remoteOut = [];
  for (const domain of localDomainList) {
    if (!domainToNode.has(domain)) {
      domainToNode.set(domain, { id: "local", local: true });
      localOut.push(domain);
    }
  }
  // nodes 已按最新心跳倒序排列，冲突时最新节点胜出；展示顺序按字母排序保持下拉框稳定不跳动
  for (const node of nodes) {
    for (const domain of node.domains) {
      if (domainToNode.has(domain)) continue;
      domainToNode.set(domain, node);
      remoteOut.push(domain);
    }
  }
  remoteOut.sort();
  return { domains: [...localOut, ...remoteOut], domainToNode };
}

// ── 总控向子节点转发请求 ──────────────────────────────────────
export async function fetchNodeJson(
  node,
  path,
  { method = "GET", timeoutMs = LIST_TIMEOUT_MS, env = {} } = {},
) {
  const fetcher = getFetcher(env);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetcher(`${node.url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${node.apiKey}`,
        [HOP_HEADER]: "1",
        Accept: "application/json",
      },
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === "AbortError")
      throw new HttpError(504, "UPSTREAM_TIMEOUT", "部分邮箱节点响应超时。");
    console.error("upstream_fetch_failed", node.id, String(error?.message || error));
    throw new HttpError(503, "UPSTREAM_UNAVAILABLE", "部分邮箱节点暂时无法连接。");
  } finally {
    clearTimeout(timer);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new HttpError(
      502,
      "UPSTREAM_BAD_RESPONSE",
      "子节点返回重定向，已出于安全原因拦截。",
    );
  }
  if (response.status === 204) return null;
  let bytes;
  try {
    bytes = await readBoundedBytes(response, MAX_JSON_BYTES);
  } catch {
    throw new HttpError(502, "UPSTREAM_BAD_RESPONSE", "子节点返回数据过大。");
  }
  let data = null;
  if (bytes.byteLength > 0) {
    try {
      data = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    if (response.status === 401)
      throw new HttpError(502, "UPSTREAM_UNAUTHORIZED", "子节点密钥校验未通过。");
    if (response.status === 404)
      throw new HttpError(
        404,
        data?.error?.code || "NOT_FOUND",
        data?.error?.message || "邮件已删除、到期或不存在。",
      );
    if (response.status === 400)
      throw new HttpError(
        400,
        data?.error?.code || "INVALID_QUERY",
        data?.error?.message || "查询参数无效。",
      );
    throw new HttpError(
      503,
      "UPSTREAM_UNAVAILABLE",
      data?.error?.message || "邮箱节点暂时不可用，请稍后重试。",
    );
  }
  if (!data || typeof data !== "object")
    throw new HttpError(502, "UPSTREAM_BAD_RESPONSE", "子节点返回数据格式异常。");
  return data;
}

export async function fetchNodeImage(node, rawId, imageId, env = {}) {
  const fetcher = getFetcher(env);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DETAIL_TIMEOUT_MS);
  let response;
  try {
    response = await fetcher(
      `${node.url}/api/messages/${encodeURIComponent(rawId)}/images/${encodeURIComponent(imageId)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${node.apiKey}`,
          [HOP_HEADER]: "1",
        },
        redirect: "manual",
        signal: controller.signal,
      },
    );
  } catch (error) {
    if (error?.name === "AbortError")
      throw new HttpError(504, "UPSTREAM_TIMEOUT", "图片读取超时。");
    console.error("upstream_image_failed", node.id, String(error?.message || error));
    throw new HttpError(503, "UPSTREAM_UNAVAILABLE", "图片暂时无法读取。");
  } finally {
    clearTimeout(timer);
  }
  if (response.status >= 300 && response.status < 400)
    throw new HttpError(502, "UPSTREAM_BAD_RESPONSE", "图片响应异常。");
  if (response.status === 404)
    throw new HttpError(404, "NOT_FOUND", "图片已删除、到期或不存在。");
  if (!response.ok)
    throw new HttpError(503, "UPSTREAM_UNAVAILABLE", "图片暂时不可用。");
  const contentType = (response.headers.get("Content-Type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(contentType))
    throw new HttpError(502, "UPSTREAM_BAD_RESPONSE", "不支持的图片格式。");
  let bytes;
  try {
    bytes = await readBoundedBytes(response, MAX_IMAGE_BYTES);
  } catch {
    throw new HttpError(502, "UPSTREAM_BAD_RESPONSE", "图片超过大小限制。");
  }
  return { contentType, data: bytes };
}

// ── 跨节点并发拉取 + 精确多路归并分页 ─────────────────────────
function toBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(encoded) {
  const padded = encoded
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(encoded.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodeCompositeCursor(state) {
  return `m:${toBase64Url(JSON.stringify(state))}`;
}

export function decodeCompositeCursor(raw) {
  if (!raw || !raw.startsWith("m:")) return null;
  try {
    const parsed = JSON.parse(fromBase64Url(raw.slice(2)));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.c !== "object" ||
      typeof parsed.d !== "object"
    )
      return null;
    return { c: parsed.c, d: parsed.d };
  } catch {
    return null;
  }
}

export function compareMessagesDesc(a, b) {
  const diff = Number(b.receivedAt) - Number(a.receivedAt);
  if (diff !== 0) return diff;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

export async function queryFederatedMessages({
  env,
  sources,
  localQueryFn,
  params,
  limit,
  cursor,
  now,
}) {
  let cursorState = { c: {}, d: {} };
  if (cursor) {
    const decoded = decodeCompositeCursor(cursor);
    if (!decoded) invalid("分页位置无效，请重新查询。");
    cursorState = decoded;
  }

  const activeSources = [];
  const skippedDegraded = [];
  for (const src of sources) {
    if (cursorState.d[src.id]) continue;
    if (!src.local && isCircuitOpen(src.id, now)) {
      if (Array.isArray(src.domains)) skippedDegraded.push(...src.domains);
      continue;
    }
    activeSources.push(src);
  }
  const settled = await Promise.allSettled(
    activeSources.map(async (src) => {
      const nodeCursor =
        typeof cursorState.c[src.id] === "string" ? cursorState.c[src.id] : null;
      if (src.local) {
        const res = await localQueryFn({
          since: params.since,
          words: params.words,
          cursor: nodeCursor,
          limit,
          now,
        });
        return {
          src,
          items: res.messages.map((m) => ({
            ...m,
            _sourceId: "local",
            _rawId: m.id,
            _rawReceivedAt: Number(m.receivedAt),
          })),
          nextCursor: res.nextCursor,
        };
      }
      const query = new URLSearchParams({ limit: String(limit) });
      if (params.since !== null) query.set("since", String(params.since));
      if (params.q) query.set("q", params.q);
      if (nodeCursor) query.set("cursor", nodeCursor);
      try {
        const data = await fetchNodeJson(src, `/api/messages?${query}`, {
          timeoutMs: LIST_TIMEOUT_MS,
          env,
        });
        recordNodeSuccess(src.id);
        const list = Array.isArray(data.messages) ? data.messages : [];
        return {
          src,
          items: list.map((m) => ({
            ...m,
            id: encodeMessageId(src.id, m.id),
            _sourceId: src.id,
            _rawId: m.id,
            _rawReceivedAt: Number(m.receivedAt),
          })),
          nextCursor: data.nextCursor || null,
        };
      } catch (error) {
        recordNodeFailure(src.id, now);
        throw error;
      }
    }),
  );

  const merged = [];
  const degradedDomains = [...skippedDegraded];
  const perSource = new Map();

  for (let i = 0; i < settled.length; i++) {
    const src = activeSources[i];
    const outcome = settled[i];
    if (outcome.status === "fulfilled") {
      perSource.set(src.id, outcome.value);
      merged.push(...outcome.value.items);
    } else if (Array.isArray(src.domains)) {
      degradedDomains.push(...src.domains);
    }
  }

  if (sources.filter((s) => !cursorState.d[s.id]).length > 0 && perSource.size === 0) {
    throw new HttpError(
      503,
      "SERVICE_UNAVAILABLE",
      "邮箱服务暂时不可用，请稍后重试。",
    );
  }

  merged.sort(compareMessagesDesc);
  const pageItems = merged.slice(0, limit);

  const usedCount = new Map();
  const lastUsedBySource = new Map();
  for (const item of pageItems) {
    const sid = item._sourceId;
    usedCount.set(sid, (usedCount.get(sid) || 0) + 1);
    lastUsedBySource.set(sid, item);
  }

  const nextC = {};
  const nextD = { ...cursorState.d };
  let hasMore = false;

  for (const src of sources) {
    if (nextD[src.id]) continue;
    const fetched = perSource.get(src.id);
    if (!fetched) {
      if (cursorState.c[src.id]) nextC[src.id] = cursorState.c[src.id];
      continue;
    }
    const used = usedCount.get(src.id) || 0;
    const totalFetched = fetched.items.length;
    if (used > 0) {
      const last = lastUsedBySource.get(src.id);
      if (used === totalFetched && !fetched.nextCursor) {
        nextD[src.id] = 1;
      } else {
        nextC[src.id] = `${last._rawReceivedAt}:${last._rawId}`;
        hasMore = true;
      }
    } else {
      if (totalFetched === 0 && !fetched.nextCursor) {
        nextD[src.id] = 1;
      } else {
        if (cursorState.c[src.id]) nextC[src.id] = cursorState.c[src.id];
        hasMore = true;
      }
    }
  }

  const messages = pageItems.map(
    ({ _sourceId, _rawId, _rawReceivedAt, ...pub }) => pub,
  );
  const result = {
    messages,
    nextCursor: hasMore ? encodeCompositeCursor({ c: nextC, d: nextD }) : null,
    serverTime: now,
  };
  if (degradedDomains.length) result.degradedDomains = degradedDomains;
  return result;
}

import {
  receive,
  cleanup,
  localDomains,
  normalizeDomain,
  normalizeAddress,
  addressDomain,
  RETENTION_MS,
  LIMITS,
  extractLinks,
  saveImagesEnabled,
  maxMessagesLimit,
} from "./mail.js";
import { ensureDatabase } from "./database.js";
import { HttpError, invalid } from "./errors.js";
import {
  HOP_HEADER,
  hubModeEnabled,
  clusterKey,
  encodeMessageId,
  decodeMessageId,
  validateNodeUrl,
  validateNodeId,
  validateNodeKey,
  sanitizeDomains,
  isChildConfigured,
  getHubRegistrationState,
  buildSelfPeerRecord,
  registerWithHub,
  loadActiveNodes,
  upsertClusterNode,
  pruneStaleNodes,
  buildDomainRouting,
  fetchNodeJson,
  fetchNodeImage,
  recordNodeSuccess,
  recordNodeFailure,
  queryFederatedMessages,
} from "./nodes.js";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const nodePrefix = "[a-z0-9][a-z0-9_-]{0,23}";
const messagePath = new RegExp(
  `^/api/messages/((?:${nodePrefix}~)?${uuid})(?:/images/(${uuid}))?$`,
);
const columns =
  'id,domain,address,from_address AS "from",from_name AS fromName,subject,code,preview,status,received_at AS receivedAt,expires_at AS expiresAt';
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const MAX_BODY_BYTES = 16 * 1024;

function json(data, status = 200, extra = {}) {
  return Response.json(data, { status, headers: { ...headers, ...extra } });
}

function methodNotAllowed(allow) {
  return json(
    {
      error: {
        code: "METHOD_NOT_ALLOWED",
        message: "此接口不支持该请求方法。",
      },
    },
    405,
    { Allow: allow },
  );
}

function accessKey(env) {
  if (
    typeof env.ACCESS_KEY !== "string" ||
    !/^[\x21-\x7e]+$/.test(env.ACCESS_KEY)
  )
    throw new HttpError(
      503,
      "NOT_CONFIGURED",
      "请配置访问密钥，使用不含空格的英文字母、数字或符号。",
    );
  return env.ACCESS_KEY;
}

async function verifySecret(request, expectedKey) {
  if (typeof expectedKey !== "string" || !/^[\x21-\x7e]+$/.test(expectedKey))
    return false;
  const supplied =
    /^Bearer +([^\s]+)$/i.exec(
      request.headers.get("Authorization") || "",
    )?.[1] || "";
  if (!supplied) return false;
  const hash = (value) =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [expected, actual] = await Promise.all([
    hash(expectedKey),
    hash(supplied),
  ]);
  const a = new Uint8Array(expected);
  const b = new Uint8Array(actual);
  if (typeof crypto.subtle.timingSafeEqual === "function")
    return crypto.subtle.timingSafeEqual(a, b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function rateLimitFailure(request, env, message) {
  if (env.AUTH_LIMITER) {
    const { success } = await env.AUTH_LIMITER.limit({
      key: request.headers.get("CF-Connecting-IP") || "local",
    });
    if (!success)
      return json(
        {
          error: {
            code: "RATE_LIMITED",
            message: "密钥尝试过于频繁，请稍后重试。",
          },
        },
        429,
        { "Retry-After": "60" },
      );
  }
  return json(
    { error: { code: "UNAUTHORIZED", message } },
    401,
    { "WWW-Authenticate": "Bearer" },
  );
}

async function readJsonBody(request) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > MAX_BODY_BYTES)
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "请求体过大。");
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES)
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "请求体过大。");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    invalid("请求体必须是合法 JSON。");
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    invalid("请求体必须是 JSON 对象。");
  return data;
}

function parseListFilters(url) {
  const params = url.searchParams;
  let since = null;
  if (params.has("since")) {
    const raw = params.get("since");
    const num = Number(raw);
    if (!raw || !Number.isSafeInteger(num) || num < 0)
      invalid("since 必须是毫秒时间戳。");
    since = num;
  }
  const query = (params.get("q") || "").trim();
  if (query.length > 200) invalid("搜索词请控制在 200 字以内。");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length > 6) invalid("每次最多搜索 6 个关键词。");
  const limit = params.has("limit") ? Number(params.get("limit")) : 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    invalid("limit 必须在 1 到 100 之间。");
  const cursor = params.get("cursor") || null;
  const address = params.get("address");
  const domain = params.get("domain");
  return { address, domain, since, q: query, words, limit, cursor };
}

async function queryLocalMessages(
  env,
  { address = null, domain = null, since = null, words = [], cursor = null, limit = 30, now },
) {
  const cutoff = now - RETENTION_MS;
  const clauses = ["received_at > ?", "expires_at > ?"];
  const values = [cutoff, now];
  if (address) {
    clauses.push("address = ?");
    values.push(address);
  } else if (domain) {
    clauses.push("domain = ?");
    values.push(domain);
  }
  if (since !== null) {
    clauses.push("received_at >= ?");
    values.push(since);
  }
  for (const word of words) {
    clauses.push(
      "instr(lower(address || ' ' || from_address || ' ' || from_name || ' ' || subject || ' ' || code || ' ' || text), ?) > 0",
    );
    values.push(word);
  }
  if (cursor) {
    const match = new RegExp(`^(\\d{1,16}):(${uuid})$`).exec(cursor);
    if (!match || !Number.isSafeInteger(Number(match[1])))
      invalid("分页位置无效，请重新查询。");
    clauses.push("(received_at < ? OR (received_at = ? AND id < ?))");
    values.push(Number(match[1]), Number(match[1]), match[2]);
  }
  const result = await env.DB.prepare(
    `SELECT ${columns} FROM messages WHERE ${clauses.join(" AND ")} ORDER BY received_at DESC,id DESC LIMIT ?`,
  )
    .bind(...values, limit + 1)
    .all();
  const rows = result.results || [];
  const messages = rows.slice(0, limit).map((row) => ({
    ...row,
    domain: row.domain || addressDomain(row.address),
  }));
  const last = messages.at(-1);
  return {
    messages,
    nextCursor: rows.length > limit ? `${last.receivedAt}:${last.id}` : null,
    serverTime: now,
  };
}

async function proxySingleNodeList(node, filters, env, now) {
  const query = new URLSearchParams({ limit: String(filters.limit) });
  if (filters.address) query.set("address", filters.address);
  else if (filters.domain) query.set("domain", filters.domain);
  if (filters.since !== null) query.set("since", String(filters.since));
  if (filters.q) query.set("q", filters.q);
  if (filters.cursor) query.set("cursor", filters.cursor);
  let data;
  try {
    data = await fetchNodeJson(node, `/api/messages?${query}`, { env });
    recordNodeSuccess(node.id);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500)
      recordNodeFailure(node.id, now);
    throw error;
  }
  const list = Array.isArray(data.messages) ? data.messages : [];
  return {
    messages: list.map((m) => ({
      ...m,
      id: encodeMessageId(node.id, m.id),
      domain: m.domain || addressDomain(m.address),
    })),
    nextCursor: data.nextCursor || null,
    serverTime: now,
  };
}

async function listMessages(url, env, now, isHop, routing, nodes, localDomainList) {
  const filters = parseListFilters(url);
  const allowedDomains = routing.domains;

  let targetDomain = null;
  let normalizedAddress = null;
  if (filters.address !== null) {
    normalizedAddress = normalizeAddress(filters.address, allowedDomains);
    if (!normalizedAddress) invalid("请使用可用域名下的完整邮箱地址。");
    targetDomain = addressDomain(normalizedAddress);
  }
  if (filters.domain !== null && filters.domain.trim() !== "") {
    const normalizedDomain = normalizeDomain(filters.domain);
    if (!normalizedDomain || !routing.domainToNode.has(normalizedDomain))
      invalid("所选域名不在当前可用列表中。");
    if (targetDomain && targetDomain !== normalizedDomain)
      invalid("address 与 domain 参数不匹配。");
    targetDomain = normalizedDomain;
  }

  // 1) 指定邮箱或域名：精准直达归属节点
  if (targetDomain) {
    const owner = routing.domainToNode.get(targetDomain);
    if (!owner || owner.local || isHop) {
      return json(
        await queryLocalMessages(env, {
          address: normalizedAddress,
          domain: normalizedAddress ? null : targetDomain,
          since: filters.since,
          words: filters.words,
          cursor: filters.cursor,
          limit: filters.limit,
          now,
        }),
      );
    }
    return json(
      await proxySingleNodeList(
        owner,
        {
          ...filters,
          address: normalizedAddress,
          domain: normalizedAddress ? null : targetDomain,
        },
        env,
        now,
      ),
    );
  }

  // 2) 全域名汇总视图
  const remoteNodes = isHop ? [] : nodes;
  if (!remoteNodes.length) {
    return json(
      await queryLocalMessages(env, {
        since: filters.since,
        words: filters.words,
        cursor: filters.cursor,
        limit: filters.limit,
        now,
      }),
    );
  }

  const sources = [];
  if (localDomainList.length > 0)
    sources.push({ id: "local", local: true, domains: localDomainList });
  sources.push(...remoteNodes);

  if (sources.length === 1 && !sources[0].local) {
    return json(await proxySingleNodeList(sources[0], filters, env, now));
  }

  return json(
    await queryFederatedMessages({
      env,
      sources,
      localQueryFn: (opts) => queryLocalMessages(env, opts),
      params: filters,
      limit: filters.limit,
      cursor: filters.cursor,
      now,
    }),
  );
}

async function handleClusterRegister(request, env, now) {
  const cKey = clusterKey(env);
  if (!cKey) throw new HttpError(404, "NOT_FOUND", "接口不存在。");
  if (request.method !== "POST") return methodNotAllowed("POST");
  if (!(await verifySecret(request, cKey))) {
    return rateLimitFailure(request, env, "集群接入密钥不正确。");
  }
  await ensureDatabase(env.DB);
  const body = await readJsonBody(request);
  const id = validateNodeId(body.id);
  const nodeUrl = validateNodeUrl(body.url, request.url);
  const apiKey = validateNodeKey(body.apiKey ?? body.key);
  const domains = sanitizeDomains(body.domains);
  const result = await upsertClusterNode(env, {
    id,
    url: nodeUrl,
    apiKey,
    domains,
    now,
  });
  // 种子节点自动扩散：把集群内其他活跃节点（含本机自身）同步返回给报到的子节点，实现单 HUB_URL 即可全员互控
  const activePeers = await loadActiveNodes(env, request.url, now);
  const peers = [];
  const selfPeer = await buildSelfPeerRecord(env, request.url);
  if (selfPeer && selfPeer.id !== id && selfPeer.url !== nodeUrl) {
    peers.push({ ...selfPeer, lastSeenAt: now });
  }
  for (const p of activePeers) {
    if (p.id === id || p.url === nodeUrl) continue;
    peers.push({
      id: p.id,
      url: p.url,
      apiKey: p.apiKey,
      domains: p.domains,
      lastSeenAt: p.lastSeenAt || now,
    });
  }
  return json({
    ok: true,
    id,
    domains,
    removed: result.removed,
    registeredAt: now,
    peers,
  });
}

async function handleChildConnect(request, env) {
  if (!isChildConfigured(env))
    throw new HttpError(404, "NOT_FOUND", "当前节点未配置总控接入地址。");
  if (request.method !== "GET" && request.method !== "POST")
    return methodNotAllowed("GET, POST");
  const authed =
    (typeof env.ACCESS_KEY === "string" &&
      (await verifySecret(request, env.ACCESS_KEY))) ||
    (clusterKey(env) && (await verifySecret(request, clusterKey(env))));
  const result = await registerWithHub(env, {
    force: true,
    requestUrl: request.url,
    manual: !authed,
  });
  if (!result.ok) {
    return json(
      {
        ok: false,
        ...(authed ? { error: result.error } : {}),
      },
      503,
    );
  }
  return json(
    authed
      ? {
          ok: true,
          id: result.id,
          domains: result.domains,
          peersSynced: result.peersSynced ?? 0,
          registeredAt: result.registeredAt,
        }
      : { ok: true },
  );
}

async function api(request, env, ctx) {
  const url = new URL(request.url),
    now = Date.now();

  // 子节点主动注册到总控的集群通道（使用独立 CLUSTER_KEY 鉴权）
  if (url.pathname === "/api/cluster/register") {
    return handleClusterRegister(request, env, now);
  }
  // 子节点手动立即上报触发点（方便刚改完 HUB_URL 后秒级生效）
  if (url.pathname === "/api/connect") {
    return handleChildConnect(request, env);
  }

  // 用户/Agent 主鉴权
  const key = accessKey(env);
  if (!(await verifySecret(request, key))) {
    return rateLimitFailure(request, env, "密钥不正确，请重新输入。");
  }

  const isHop = request.headers.has(HOP_HEADER);
  const localDomainList = localDomains(env);
  await ensureDatabase(env.DB);

  // 若本实例同时配置了 HUB_URL（子节点模式），后台顺手保活上报
  if (!isHop && isChildConfigured(env)) {
    const task = registerWithHub(env, { requestUrl: request.url }).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
  }

  const nodes = isHop ? [] : await loadActiveNodes(env, request.url, now);
  const routing = buildDomainRouting(localDomainList, nodes);

  if (url.pathname === "/api/status") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    if (!routing.domains.length && !hubModeEnabled(env)) {
      throw new Error("MAIL_DOMAIN_NOT_CONFIGURED");
    }
    await env.DB.prepare("SELECT id FROM messages LIMIT 1").all();
    const payload = {
      domain: routing.domains[0] || "",
      domains: routing.domains,
      serverTime: now,
      retentionMs: RETENTION_MS,
      limits: {
        ...LIMITS,
        maxMessages: maxMessagesLimit(env),
        saveImages: saveImagesEnabled(env),
      },
    };
    if (!isHop && isChildConfigured(env)) {
      payload.hubStatus = getHubRegistrationState();
    }
    return json(payload);
  }

  if (url.pathname === "/api/messages") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    if (!routing.domains.length && !hubModeEnabled(env))
      throw new Error("MAIL_DOMAIN_NOT_CONFIGURED");
    return listMessages(url, env, now, isHop, routing, nodes, localDomainList);
  }

  const path = messagePath.exec(url.pathname);
  if (path) {
    const [, compositeId, imageId] = path;
    const decoded = decodeMessageId(compositeId);
    if (!decoded)
      throw new HttpError(404, "NOT_FOUND", "邮件已删除、到期或不存在。");
    const { nodeId, rawId } = decoded;
    const targetNode =
      nodeId === "local"
        ? null
        : isHop
          ? null
          : nodes.find((n) => n.id === nodeId);
    if (nodeId !== "local" && !targetNode)
      throw new HttpError(404, "NOT_FOUND", "邮件已删除、到期或不存在。");

    if (imageId && request.method === "GET") {
      if (targetNode) {
        const image = await fetchNodeImage(targetNode, rawId, imageId, env);
        return new Response(image.data, {
          headers: {
            ...headers,
            "Content-Type": image.contentType,
            "Content-Disposition": "inline",
            "Content-Security-Policy": "default-src 'none'; sandbox",
          },
        });
      }
      const image = await env.DB.prepare(
        "SELECT images.content_type,images.data FROM images JOIN messages ON messages.id = images.message_id WHERE images.id = ? AND messages.id = ? AND messages.expires_at > ?",
      )
        .bind(imageId, rawId, now)
        .first();
      if (!image)
        throw new HttpError(404, "NOT_FOUND", "图片已删除、到期或不存在。");
      return new Response(new Uint8Array(image.data), {
        headers: {
          ...headers,
          "Content-Type": image.content_type,
          "Content-Disposition": "inline",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        },
      });
    }

    if (!imageId && request.method === "GET") {
      if (targetNode) {
        const remote = await fetchNodeJson(
          targetNode,
          `/api/messages/${encodeURIComponent(rawId)}`,
          { env },
        );
        const encodedId = encodeMessageId(targetNode.id, rawId);
        remote.id = encodedId;
        remote.domain = remote.domain || addressDomain(remote.address);
        if (Array.isArray(remote.images)) {
          remote.images = remote.images.map((img) => ({
            ...img,
            url: `/api/messages/${encodedId}/images/${img.id}`,
          }));
        }
        return json(remote);
      }
      const message = await env.DB.prepare(
        `SELECT ${columns},text,html,omitted_images AS omittedImages FROM messages WHERE id = ? AND expires_at > ?`,
      )
        .bind(rawId, now)
        .first();
      if (!message)
        throw new HttpError(404, "NOT_FOUND", "邮件已删除、到期或不存在。");
      message.domain = message.domain || addressDomain(message.address);
      const images = await env.DB.prepare(
        "SELECT id,content_id AS contentId,content_type AS contentType,length(data) AS size FROM images WHERE message_id = ?",
      )
        .bind(rawId)
        .all();
      message.images = (images.results || []).map((image) => ({
        ...image,
        url: `/api/messages/${rawId}/images/${image.id}`,
      }));
      message.links = await extractLinks(message.html, message.text);
      return json(message);
    }

    if (!imageId && request.method === "DELETE") {
      if (targetNode) {
        await fetchNodeJson(
          targetNode,
          `/api/messages/${encodeURIComponent(rawId)}`,
          { method: "DELETE", env },
        );
        return new Response(null, { status: 204, headers });
      }
      await env.DB.prepare("DELETE FROM messages WHERE id = ?")
        .bind(rawId)
        .run();
      return new Response(null, { status: 204, headers });
    }
    return methodNotAllowed(imageId ? "GET" : "GET, DELETE");
  }
  throw new HttpError(404, "NOT_FOUND", "接口不存在。");
}

export function renderLlmsTxt(origin, env = {}) {
  const base = String(origin || "<BASE_URL>").replace(/\/+$/, "");
  const retentionHours = Math.max(1, Math.round(RETENTION_MS / (60 * 60 * 1000)));
  const maxMessages = maxMessagesLimit(env);
  const saveImages = saveImagesEnabled(env);
  const rawBytes = LIMITS.rawBytes;

  return `# 临时邮箱 API（Agent & 程序调用手册）

本接口支持单站点多域名与多账号分布式集群。集群内任意节点的网址均可作为统一入口访问全部可用域名；若当前入口不可达，切换至任意备用节点的网址与对应密钥即可。

- 当前服务入口：${base}
- 无需预先创建邮箱：先调 \`GET ${base}/api/status\` 读取实时 \`domains\`，再任选可用域名拼接随机前缀（如 \`<prefix>@<domain>\`）即可收信。
- 所有时间戳均为 **13 位 Unix 毫秒**（切勿传 10 位秒级时间戳）；邮件保留约 ${retentionHours} 小时，仅收不发。
- 当前节点运行参数：\`maxMessages=${maxMessages}\`，\`saveImages=${saveImages}\`，\`rawBytes=${rawBytes}\` 字节（以 \`/api/status\` 实时返回为准）。

---

## 1. 认证方式

所有业务接口必须携带以下请求头（**切勿把密钥放进 URL**）：

\`\`\`http
Authorization: Bearer <ACCESS_KEY>
\`\`\`

> 安全限流：同一 IP 连续 5 次认证失败会触发 60 秒 \`429 RATE_LIMITED\` 锁定期。遇到 \`401\` 切勿循环重试！

---

## 2. 接口总览

| 方法与路径 | 说明 |
| --- | --- |
| \`GET /api/status\` | 验证密钥并返回实时全集群可用 \`domains\`、首选 \`domain\`、服务端毫秒时间 \`serverTime\`、\`retentionMs\` 与 \`limits\` |
| \`GET /api/messages\` | 邮件列表（按 \`receivedAt\` 倒序）；传 \`address\` 或 \`domain\` **直达归属节点**，不传则并发汇总全部节点（离线节点列在 \`degradedDomains\`） |
| \`GET /api/messages/{id}\` | 单封详情（含 \`text\`、\`html\`、自动提取的 \`links\`、\`images\`、\`omittedImages\`）；跨节点 \`id\`（如 \`n_xxxx~uuid\`）**必须保留前缀原样 URL 编码传入** |
| \`GET /api/messages/{id}/images/{imageId}\` | 带相同 \`Authorization\` 头读取内嵌图片二进制（需开启 \`SAVE_IMAGES=1\`） |
| \`DELETE /api/messages/{id}\` | 删除邮件与关联图片，成功返回 \`204 No Content\`；跨节点邮件自动转发至归属节点删除 |
| \`GET /api/connect\` | 运维接口：仅用于子节点修改变量后手动触发上报，**Agent 收信流程不要调用** |

---

## 3. 列表查询参数（GET /api/messages）

| 参数 | 必填 | 含义与防踩坑提示 |
| --- | --- | --- |
| \`address\` | Agent 强烈建议 | 完整收件地址（忽略大小写，域名必须来自 \`/api/status\` 的 \`domains\`），自动直达单节点最快最省额度 |
| \`domain\` | 否 | 按单个可用域名筛选，直达归属节点（不可与不同域名的 \`address\` 同时传） |
| \`since\` | 建议 | 13 位 Unix 毫秒时间戳，建议设为 \`serverTime - 5000\`（留 5 秒时钟容差，切勿用本机时间或秒级时间戳） |
| \`q\` | 否 | 关键词搜索（收件人/发件人/主题/验证码/正文），最长 200 字、最多 6 个空格分词 |
| \`limit\` | 否 | 每页条数，\`1\`～\`100\`，默认 \`30\` |
| \`cursor\` | 否 | 原样传回上次响应的 \`nextCursor\` 读取更早一页 |

---

## 4. Agent 标准取验证码与信息流（防卡死 / 防误判）

1. **拿实时域名与时间**：先调 \`GET ${base}/api/status\`，读取 \`domains\` 与 \`serverTime\`（**绝不写死域名**）。
2. **选健康域名生成地址**：从 \`domains\` 选一个域名拼 8～12 位随机小写字母数字前缀（如 \`ag8k2m9p@<domain>\`），记录 \`since = serverTime - 5000\`。
3. **触发发信并精准轮询**：调 \`GET ${base}/api/messages?address=<url编码完整地址>&since=<since>&limit=5\`，按 \`3s → 5s → 10s\` 退避轮询，总超时 \`120s\`。
   - 返回 \`200\` 且 \`messages: []\` 是正常“邮件尚未送达”，继续退避轮询，**不要当成报错**。
4. **按顺序解析内容（避免空等）**：
   - 先核对 \`messages[0]\` 的 \`from\` / \`subject\` 是否来自目标网站。
   - 若 \`messages[0].code\` 非空 → 直接使用验证码，无需再查详情。
   - 若 \`messages[0].code\` 为空（例如验证邮件只有点击链接或非标准格式）→ **不要继续傻等**，立即调 \`GET ${base}/api/messages/<encodeURIComponent(id)>\`，优先从 \`links\` 找验证链接，或从 \`text\` / \`html\` 解析。
   - 若 \`messages[0].status === "too_large"\` → 原邮件超过 \`rawBytes\` 限制未保存正文，应告知用户或触发重发。
5. **用完清理**：确认验证成功后调 \`DELETE ${base}/api/messages/<encodeURIComponent(id)>\` 删除邮件（返回 \`204\`）。

---

## 5. 错误码自纠与容错决策表（Agent 必读）

所有错误均返回 \`{"error": {"code": "...", "message": "..."}}\`：

| HTTP 状态码 | \`error.code\` | Agent 必须执行的自纠动作 |
| --- | --- | --- |
| \`400\` | \`INVALID_REQUEST\` | **参数/域名纠偏**：重新调 \`/api/status\` 核对 \`domains\`；确认 \`address\` 含 \`@\` 且已 URL 编码；确认 \`since\` 为 13 位毫秒整数；清除旧 \`cursor\` 后重查 |
| \`401\` | \`UNAUTHORIZED\` | **立刻停止重试！**（反复重试会触发 429 锁定）直接反馈密钥错误或已变更，请用户核对 \`ACCESS_KEY\` |
| \`404\` | \`NOT_FOUND\` | 邮件已删除或超过 ${retentionHours} 小时过期，停止读取该 \`id\`；若还在等新信请重新查列表 |
| \`429\` | \`RATE_LIMITED\` | 读取响应头 \`Retry-After\`（秒），休眠对应秒数后再试；若是因密钥错误触发则先核对密钥 |
| \`502 / 503 / 504\` | \`UPSTREAM_BAD_RESPONSE\` / \`UPSTREAM_UNAVAILABLE\` / \`UPSTREAM_TIMEOUT\` | **跨节点容灾切换**：对同一域名最多退避重试 2 次（间隔 3s）；若仍失败，说明该域名所属节点暂时离线，**立即从 \`domains\` 换用另一个非离线域名（避开 \`degradedDomains\`）生成新邮箱重发验证信** |
| \`503\` | \`DOMAIN_NOT_CONFIGURED\` / \`DATABASE_NOT_BOUND\` | 服务端配置缺失，停止重试并将 \`error.message\` 原样报告给用户 |
| 网络中断 / 超时 | 本地请求异常 | 重试 2 次；若当前入口 \`${base}\` 持续不可达且有备用节点网址，直接切换 \`BASE\` 到备用节点重试 |

---

## 6. 开箱即用示例（已自动填入当前入口地址）

### cURL

\`\`\`sh
BASE="${base}"
KEY="<ACCESS_KEY>"

# 1. 获取实时可用域名与服务端时间（13 位毫秒）
curl -sS -H "Authorization: Bearer $KEY" "$BASE/api/status"

# 2. 按完整邮箱轮询（将 <PREFIX>、<DOMAIN>、<SINCE_MS> 替换为第 1 步实际值，since 建议 serverTime-5000）
curl -sS -H "Authorization: Bearer $KEY" \\
  "$BASE/api/messages?address=<PREFIX>%40<DOMAIN>&since=<SINCE_MS>&limit=5"

# 3. code 为空或需要验证链接时读取详情（跨节点 id 如 n_xxx~uuid 原样保留前缀传入）
curl -sS -H "Authorization: Bearer $KEY" "$BASE/api/messages/<MESSAGE_ID>"

# 4. 验证完成后删除（返回 204）
curl -sS -X DELETE -H "Authorization: Bearer $KEY" "$BASE/api/messages/<MESSAGE_ID>"
\`\`\`

### Node.js（含错误自纠、空 code 读详情、节点故障自动换域名）

\`\`\`js
const BASE = (process.env.MAIL_URL || "${base}").replace(/\\/+$/, "");
const KEY = process.env.MAIL_KEY;

async function mailApi(path, method = "GET") {
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: \`Bearer \${KEY}\` },
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error?.message || \`HTTP \${res.status}\`);
    err.status = res.status;
    err.code = data?.error?.code || "";
    err.retryAfter = Number(res.headers.get("Retry-After")) || 0;
    throw err;
  }
  return data;
}

// 1) 获取实时域名列表与 serverTime（防时钟偏差留 5 秒余量）
const status = await mailApi("/api/status");
const domains = status.domains?.length ? status.domains : [status.domain].filter(Boolean);
const since = status.serverTime - 5000;
const address = \`ag\${crypto.randomUUID().slice(0, 8)}@\${domains[0]}\`;

// 2) 轮询收信：401 立刻停止；429 遵守 Retry-After；502/503/504 超过 2 次则改换 domains 中其他域名
async function pollOnce(targetAddress) {
  const qs = new URLSearchParams({ address: targetAddress, since: String(since), limit: "5" });
  const { messages } = await mailApi(\`/api/messages?\${qs}\`);
  if (!messages?.length) return null;
  const latest = messages[0];
  const detail = latest.code ? null : await mailApi(\`/api/messages/\${encodeURIComponent(latest.id)}\`);
  return {
    id: latest.id,
    code: latest.code || "",
    links: detail?.links || [],
    text: detail?.text || latest.preview,
    cleanup: () => mailApi(\`/api/messages/\${encodeURIComponent(latest.id)}\`, "DELETE"),
  };
}
\`\`\`
`;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/llms.txt") {
      if (request.method !== "GET" && request.method !== "HEAD")
        return methodNotAllowed("GET, HEAD");
      const body = renderLlmsTxt(url.origin, env);
      return new Response(request.method === "HEAD" ? null : body, {
        headers: {
          ...headers,
          "Content-Type": "text/plain; charset=utf-8",
        },
      });
    }
    if (!url.pathname.startsWith("/api/"))
      return env.ASSETS.fetch(request);
    try {
      return await api(request, env, ctx);
    } catch (error) {
      if (error instanceof HttpError)
        return json(
          { error: { code: error.code, message: error.message } },
          error.status,
          error.extra,
        );
      console.error("api_unavailable", error);
      const configurationError = {
        MAIL_DOMAIN_NOT_CONFIGURED: {
          code: "DOMAIN_NOT_CONFIGURED",
          message:
            "请在 Worker 的变量与机密中设置 MAIL_DOMAINS（多个域名用逗号分隔），纯总控模式可设置 HUB_MODE=1。",
        },
        DATABASE_NOT_BOUND: {
          code: "DATABASE_NOT_BOUND",
          message: "请将 D1 数据库绑定到 Worker，绑定名称为 DB。",
        },
      }[error.message];
      return json(
        {
          error: configurationError || {
            code: "SERVICE_UNAVAILABLE",
            message: "邮箱服务或数据库暂时不可用，请稍后重试。",
          },
        },
        503,
      );
    }
  },
  async email(message, env, ctx) {
    try {
      await receive(message, env);
      if (isChildConfigured(env)) {
        const task = registerWithHub(env).catch(() => {});
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
      }
    } catch (error) {
      console.error("email_not_saved", String(error?.message || error));
      throw error;
    }
  },
  async scheduled(_event, env) {
    await ensureDatabase(env.DB);
    const now = Date.now();
    await cleanup(env.DB, now, maxMessagesLimit(env));
    await pruneStaleNodes(env.DB, now);
    if (isChildConfigured(env)) {
      await registerWithHub(env, { force: true });
    }
  },
};

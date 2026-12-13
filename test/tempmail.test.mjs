import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

import worker from "../src/worker.js";
import { ensureDatabase } from "../src/database.js";
import { cleanup, extractCode } from "../src/mail.js";
import {
  resetNodeCaches,
  pruneStaleNodes,
  NODE_ACTIVE_TTL_MS,
  NODE_PRUNE_TTL_MS,
} from "../src/nodes.js";

function createD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");

  function wrapStatement(sql, bound = []) {
    return {
      bind(...params) {
        return wrapStatement(sql, params);
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        if (stmt.columns().length > 0) {
          return { results: stmt.all(...bound), success: true };
        }
        stmt.run(...bound);
        return { results: [], success: true };
      },
      async first() {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...bound);
        return row === undefined ? null : row;
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...bound);
        return { success: true, meta: { changes: info.changes } };
      },
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return wrapStatement(sql);
    },
    async batch(statements) {
      const results = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of statements) results.push(await s.all());
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return results;
    },
  };
}

function makeRawEmail({
  to,
  from = "sender@example.org",
  subject = "Verification Code",
  text = "Your verification code is 482619.",
  html = "",
  inlineImage = null,
}) {
  const boundary = "b_test_12345";
  const raw = inlineImage
    ? [
        `From: Sender <${from}>`,
        `To: ${to}`,
        `Subject: ${subject}`,
        `MIME-Version: 1.0`,
        `Content-Type: multipart/related; boundary="${boundary}"`,
        ``,
        `--${boundary}`,
        `Content-Type: text/html; charset=utf-8`,
        ``,
        html || `<p>${text}</p><img src="cid:${inlineImage.cid}">`,
        `--${boundary}`,
        `Content-Type: ${inlineImage.type || "image/png"}`,
        `Content-Transfer-Encoding: base64`,
        `Content-ID: <${inlineImage.cid}>`,
        ``,
        inlineImage.base64,
        `--${boundary}--`,
        ``,
      ].join("\r\n")
    : [
        `From: Sender <${from}>`,
        `To: ${to}`,
        `Subject: ${subject}`,
        `MIME-Version: 1.0`,
        `Content-Type: text/plain; charset=utf-8`,
        ``,
        text,
      ].join("\r\n");
  const bytes = new TextEncoder().encode(raw);
  let rejected = null;
  return {
    to,
    from,
    headers: new Headers({ subject }),
    rawSize: bytes.byteLength,
    raw: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    setReject(reason) {
      rejected = reason;
    },
    get rejected() {
      return rejected;
    },
  };
}

function createLimiter(maxAttempts = 5) {
  const counts = new Map();
  return {
    async limit({ key }) {
      const next = (counts.get(key) || 0) + 1;
      counts.set(key, next);
      return { success: next <= maxAttempts };
    },
  };
}

function authReq(url, key, { method = "GET", body, headers = {} } = {}) {
  const init = {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(url, init);
}

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("v1 老库无损迁移：清除旧触发器与冗余索引，回填 domain 并保留老邮件", async () => {
  const db = createD1();
  db.sqlite.exec(`
    CREATE TABLE mailbox_usage (id INTEGER PRIMARY KEY CHECK (id = 1), bytes INTEGER NOT NULL DEFAULT 0, messages INTEGER NOT NULL DEFAULT 0);
    INSERT INTO mailbox_usage (id, bytes, messages) VALUES (1, 2048, 1);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      from_address TEXT NOT NULL,
      from_name TEXT NOT NULL,
      subject TEXT NOT NULL,
      code TEXT NOT NULL,
      text TEXT NOT NULL,
      html TEXT NOT NULL,
      preview TEXT NOT NULL,
      status TEXT NOT NULL,
      omitted_images INTEGER NOT NULL DEFAULT 0,
      received_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      storage_bytes INTEGER NOT NULL
    );
    CREATE INDEX messages_expiry ON messages (expires_at);
    CREATE TRIGGER messages_capacity BEFORE INSERT ON messages BEGIN SELECT 1; END;
    CREATE TRIGGER messages_added AFTER INSERT ON messages BEGIN UPDATE mailbox_usage SET messages = messages + 1 WHERE id = 1; END;
    CREATE TRIGGER messages_removed AFTER DELETE ON messages BEGIN UPDATE mailbox_usage SET messages = messages - 1 WHERE id = 1; END;
  `);
  const now = Date.now();
  const oldId = crypto.randomUUID();
  db.sqlite
    .prepare(
      "INSERT INTO messages (id,address,from_address,from_name,subject,code,text,html,preview,status,omitted_images,received_at,expires_at,storage_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      oldId,
      "legacy@old.com",
      "noreply@site.com",
      "Site",
      "Old Mail",
      "123456",
      "Code 123456",
      "",
      "Code 123456",
      "received",
      0,
      now - 1000,
      now + 86400000,
      1024,
    );

  await ensureDatabase(db);

  assert.equal(
    db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().length,
    0,
  );
  assert.equal(
    db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mailbox_usage'").all().length,
    0,
  );
  const row = db.sqlite
    .prepare("SELECT id, domain, address FROM messages WHERE id = ?")
    .get(oldId);
  assert.equal(row.domain, "old.com");
  assert.equal(row.address, "legacy@old.com");
});

test("多域名收件（支持 MAIL_DOMAIN_* 单域名变量与逗号写法）、SAVE_IMAGES 开关与超量自动淘汰", async () => {
  const db = createD1();
  const env = {
    DB: db,
    MAIL_DOMAIN: "a.com",
    MAIL_DOMAIN_1: "b.com",
    MAIL_DOMAIN_2: "c.com",
    MAIL_DOMAIN_10: "d.com",
    MAIL_DOMAIN_EMPTY: "   ",
    ACCESS_KEY: "secret-1",
    AUTH_LIMITER: createLimiter(5),
  };

  // 验证单域名变量按自然数字顺序识别（a.com, b.com, c.com, d.com）
  const st = await (
    await worker.fetch(
      authReq("https://b.com/api/status", "secret-1"),
      env,
    )
  ).json();
  assert.deepEqual(st.domains, ["a.com", "b.com", "c.com", "d.com"]);

  const m1 = makeRawEmail({
    to: "u1@a.com",
    subject: "Login OTP",
    text: "Your verification code is 778899.",
    inlineImage: { cid: "logo1", base64: TINY_PNG_B64 },
  });
  await worker.email(m1, env);
  assert.equal(m1.rejected, null);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS c FROM images").get().c, 0);

  const m2 = makeRawEmail({
    to: "u2@b.com",
    text: "Your code is 112233",
    inlineImage: { cid: "logo2", base64: TINY_PNG_B64 },
  });
  await worker.email(m2, { ...env, SAVE_IMAGES: "1" });
  assert.equal(db.sqlite.prepare("SELECT count(*) AS c FROM images").get().c, 1);

  const mBad = makeRawEmail({ to: "u3@evil.com" });
  await worker.email(mBad, env);
  assert.ok(mBad.rejected);

  await new Promise((r) => setTimeout(r, 5));
  await worker.email(makeRawEmail({ to: "u4@c.com", text: "OTP 334455" }), env);
  await cleanup(db, Date.now(), 2);
  const remaining = db.sqlite
    .prepare("SELECT address FROM messages ORDER BY received_at DESC")
    .all()
    .map((r) => r.address);
  assert.equal(remaining.length, 2);
  assert.equal(remaining[0], "u4@c.com");
});

test("防爆破限流（ACCESS_KEY 与 CLUSTER_KEY）及单机关闭集群注册接口", async () => {
  const db = createD1();
  const standaloneEnv = {
    DB: db,
    MAIL_DOMAINS: "a.com",
    ACCESS_KEY: "user-secret",
    AUTH_LIMITER: createLimiter(2),
  };

  // 未设 CLUSTER_KEY 时，集群注册接口直接返回 404
  const hidden = await worker.fetch(
    authReq("https://hub.example.com/api/cluster/register", "any", {
      method: "POST",
      body: { id: "n2", url: "https://n2.example.com", apiKey: "k", domains: ["b.com"] },
    }),
    standaloneEnv,
  );
  assert.equal(hidden.status, 404);

  // CLUSTER_KEY 错误爆破触发 429 限流
  const clusterEnv = {
    ...standaloneEnv,
    CLUSTER_KEY: "cluster-secret",
    AUTH_LIMITER: createLimiter(2),
  };
  for (let i = 0; i < 2; i++) {
    const r = await worker.fetch(
      authReq("https://hub.example.com/api/cluster/register", "wrong-cluster", {
        method: "POST",
        headers: { "CF-Connecting-IP": "9.9.9.9" },
        body: { id: "n2", url: "https://n2.example.com", apiKey: "k", domains: ["b.com"] },
      }),
      clusterEnv,
    );
    assert.equal(r.status, 401);
  }
  const limited = await worker.fetch(
    authReq("https://hub.example.com/api/cluster/register", "wrong-cluster", {
      method: "POST",
      headers: { "CF-Connecting-IP": "9.9.9.9" },
      body: { id: "n2", url: "https://n2.example.com", apiKey: "k", domains: ["b.com"] },
    }),
    clusterEnv,
  );
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "60");
});

test("子节点主动接入总控、总控故障无缝切新总控、跨 3 节点并发归并分页与降级", async () => {
  resetNodeCaches();
  const hub1Db = createD1();
  const hub2Db = createD1();
  const node2Db = createD1();
  const node3Db = createD1();

  let node3Down = false;
  const hitLog = { node2: 0, node3: 0 };

  const hub1Env = {
    DB: hub1Db,
    MAIL_DOMAINS: "a.com,b.com",
    ACCESS_KEY: "key-hub1",
    CLUSTER_KEY: "shared-cluster-secret",
    AUTH_LIMITER: createLimiter(50),
  };
  const hub2Env = {
    DB: hub2Db,
    MAIL_DOMAINS: "new-hub.com",
    ACCESS_KEY: "key-hub2",
    CLUSTER_KEY: "shared-cluster-secret",
    AUTH_LIMITER: createLimiter(50),
  };
  const node2Env = {
    DB: node2Db,
    MAIL_DOMAINS: "c.com,d.com",
    ACCESS_KEY: "key-node2",
    NODE_ID: "n2",
    NODE_URL: "https://node2.example.com",
    HUB_URL: "https://hub1.example.com",
    CLUSTER_KEY: "shared-cluster-secret",
    SAVE_IMAGES: "1",
    AUTH_LIMITER: createLimiter(50),
  };
  const node3Env = {
    DB: node3Db,
    MAIL_DOMAINS: "e.com,f.com",
    ACCESS_KEY: "key-node3",
    NODE_ID: "n3",
    NODE_URL: "https://node3.example.com",
    HUB_URL: "https://hub1.example.com",
    CLUSTER_KEY: "shared-cluster-secret",
    AUTH_LIMITER: createLimiter(50),
  };

  const mockFetch = async (url, init = {}) => {
    assert.equal(init.redirect, "manual", "必须使用 manual 防止重定向泄漏密钥");
    const target = new URL(url);
    if (target.origin === "https://hub1.example.com")
      return worker.fetch(new Request(url, init), hub1Env);
    if (target.origin === "https://hub2.example.com")
      return worker.fetch(new Request(url, init), hub2Env);
    if (target.origin === "https://node2.example.com") {
      hitLog.node2++;
      return worker.fetch(new Request(url, init), node2Env);
    }
    if (target.origin === "https://node3.example.com") {
      hitLog.node3++;
      if (node3Down) throw new TypeError("fetch failed: ECONNREFUSED");
      return worker.fetch(new Request(url, init), node3Env);
    }
    throw new TypeError("unknown host");
  };

  hub1Env.__fetch = mockFetch;
  hub2Env.__fetch = mockFetch;
  node2Env.__fetch = mockFetch;
  node3Env.__fetch = mockFetch;

  // 1) SSRF 校验：总控拒绝非法子节点注册地址
  const badUrls = [
    "http://node2.example.com",
    "https://127.0.0.1",
    "https://2130706433",
    "https://0x7f000001",
    "https://[::1]",
    "https://169.254.169.254",
    "https://hub1.example.com",
    "https://node2.example.com/evil",
  ];
  for (const bad of badUrls) {
    const res = await worker.fetch(
      authReq("https://hub1.example.com/api/cluster/register", "shared-cluster-secret", {
        method: "POST",
        body: { id: "bad", url: bad, apiKey: "k", domains: ["x.com"] },
      }),
      hub1Env,
    );
    assert.equal(res.status, 400, `应拦截非法注册地址: ${bad}`);
  }

  // 2) 子节点 2 通过 /api/connect 主动注册（未带密钥不泄露任何域名信息）
  const anonConnect = await worker.fetch(
    new Request("https://node2.example.com/api/connect"),
    node2Env,
  );
  assert.equal(anonConnect.status, 200);
  const anonBody = await anonConnect.json();
  assert.deepEqual(anonBody, { ok: true });

  // 子节点 3 通过 Cron 心跳（scheduled）主动注册到总控
  await worker.scheduled({}, node3Env);

  // 总控自动汇总出 6 个域名（网页无任何后台配置操作）
  const status1 = await (
    await worker.fetch(
      authReq("https://hub1.example.com/api/status", "key-hub1"),
      hub1Env,
    )
  ).json();
  assert.deepEqual(status1.domains, [
    "a.com",
    "b.com",
    "c.com",
    "d.com",
    "e.com",
    "f.com",
  ]);
  // 确认总控不暴露任何后台管理接口
  const noAdmin = await worker.fetch(
    authReq("https://hub1.example.com/api/nodes", "key-hub1"),
    hub1Env,
  );
  assert.equal(noAdmin.status, 404);

  // 3) 写入 12 封跨 3 节点交错时间的邮件，验证精准路由与精确多路归并分页
  await ensureDatabase(hub1Db);
  await ensureDatabase(node2Db);
  await ensureDatabase(node3Db);
  const baseTime = Date.now() - 60000;
  const insertDirect = (db, { id, address, subject, code, ts }) => {
    const domain = address.split("@")[1];
    db.sqlite
      .prepare(
        "INSERT INTO messages (id,domain,address,from_address,from_name,subject,code,text,html,preview,status,omitted_images,received_at,expires_at,storage_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        domain,
        address,
        "bot@service.test",
        "Bot",
        subject,
        code,
        `${subject} code ${code}`,
        "",
        `${subject} code ${code}`,
        "received",
        0,
        ts,
        ts + 86400000,
        1024,
      );
  };
  const expectedOrder = [];
  for (let i = 1; i <= 12; i++) {
    const ts = baseTime + i * 1000;
    const rawId = crypto.randomUUID();
    if (i % 3 === 1) {
      insertDirect(hub1Db, { id: rawId, address: `u${i}@a.com`, subject: `Hub ${i}`, code: `${100000 + i}`, ts });
      expectedOrder.push(rawId);
    } else if (i % 3 === 2) {
      insertDirect(node2Db, { id: rawId, address: `u${i}@c.com`, subject: `N2 ${i}`, code: `${200000 + i}`, ts });
      expectedOrder.push(`n2~${rawId}`);
    } else {
      insertDirect(node3Db, { id: rawId, address: `u${i}@e.com`, subject: `N3 ${i} needle`, code: `${300000 + i}`, ts });
      expectedOrder.push(`n3~${rawId}`);
    }
  }
  expectedOrder.reverse();

  // 单域名筛选直达 node2，不惊动 node3
  hitLog.node2 = 0;
  hitLog.node3 = 0;
  const domainRes = await (
    await worker.fetch(
      authReq("https://hub1.example.com/api/messages?domain=c.com", "key-hub1"),
      hub1Env,
    )
  ).json();
  assert.equal(domainRes.messages.length, 4);
  assert.equal(hitLog.node2, 1);
  assert.equal(hitLog.node3, 0);

  // 全域名跨 3 节点分页（limit=5）零重复、零漏信
  const collected = [];
  let cursor = null;
  do {
    const qs = new URLSearchParams({ limit: "5" });
    if (cursor) qs.set("cursor", cursor);
    const page = await (
      await worker.fetch(
        authReq(`https://hub1.example.com/api/messages?${qs}`, "key-hub1"),
        hub1Env,
      )
    ).json();
    collected.push(...page.messages.map((m) => m.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(collected, expectedOrder);

  // 跨节点关键词搜索
  const qRes = await (
    await worker.fetch(
      authReq("https://hub1.example.com/api/messages?q=needle", "key-hub1"),
      hub1Env,
    )
  ).json();
  assert.equal(qRes.messages.length, 4);

  // 跨节点详情、内嵌图片代理、删除
  const waitPromises = [];
  await worker.email(
    makeRawEmail({
      to: "pic@d.com",
      subject: "Image Mail",
      text: "Code 998877",
      inlineImage: { cid: "pic1", base64: TINY_PNG_B64 },
    }),
    node2Env,
    { waitUntil: (p) => waitPromises.push(p) },
  );
  await Promise.all(waitPromises);
  const picList = await (
    await worker.fetch(
      authReq("https://hub1.example.com/api/messages?address=pic%40d.com", "key-hub1"),
      hub1Env,
    )
  ).json();
  const remoteId = picList.messages[0].id;
  const detail = await (
    await worker.fetch(
      authReq(`https://hub1.example.com/api/messages/${remoteId}`, "key-hub1"),
      hub1Env,
    )
  ).json();
  assert.equal(detail.images.length, 1);
  const imgResp = await worker.fetch(
    authReq(`https://hub1.example.com${detail.images[0].url}`, "key-hub1"),
    hub1Env,
  );
  assert.equal(imgResp.status, 200);
  assert.equal(imgResp.headers.get("Content-Type"), "image/png");
  const delResp = await worker.fetch(
    authReq(`https://hub1.example.com/api/messages/${remoteId}`, "key-hub1", { method: "DELETE" }),
    hub1Env,
  );
  assert.equal(delResp.status, 204);

  // 4) 单节点宕机优雅降级 + 熔断保护（连续失败 2 次后，第 3 次直接 0ms 跳过不再发起网络请求）
  node3Down = true;
  hitLog.node3 = 0;
  const degraded = await (
    await worker.fetch(
      authReq("https://hub1.example.com/api/messages?limit=30", "key-hub1"),
      hub1Env,
    )
  ).json();
  assert.equal(degraded.messages.length, 8);
  assert.deepEqual(degraded.degradedDomains, ["e.com", "f.com"]);
  assert.equal(hitLog.node3, 1);

  // 第 2 次失败触发熔断
  await worker.fetch(
    authReq("https://hub1.example.com/api/messages?limit=30", "key-hub1"),
    hub1Env,
  );
  assert.equal(hitLog.node3, 2);

  // 第 3 次命中熔断：hitLog.node3 保持为 2（0 次请求，零等待！）
  const fastSkipped = await (
    await worker.fetch(
      authReq("https://hub1.example.com/api/messages?limit=30", "key-hub1"),
      hub1Env,
    )
  ).json();
  assert.equal(hitLog.node3, 2);
  assert.equal(fastSkipped.messages.length, 8);
  assert.deepEqual(fastSkipped.degradedDomains, ["e.com", "f.com"]);

  // 节点 3 恢复并发送心跳后，熔断立刻解除
  node3Down = false;
  await worker.scheduled({}, node3Env);
  const recovered = await (
    await worker.fetch(
      authReq("https://hub1.example.com/api/messages?limit=30", "key-hub1"),
      hub1Env,
    )
  ).json();
  assert.equal(recovered.messages.length, 12);
  assert.equal(recovered.degradedDomains, undefined);

  // 5) 总控故障演练：只需在子节点改 HUB_URL -> hub2，自动无缝切到新总控！
  node3Down = false;
  node2Env.HUB_URL = "https://hub2.example.com";
  node3Env.HUB_URL = "https://hub2.example.com";
  await worker.scheduled({}, node2Env);
  await worker.scheduled({}, node3Env);

  const statusHub2 = await (
    await worker.fetch(
      authReq("https://hub2.example.com/api/status", "key-hub2"),
      hub2Env,
    )
  ).json();
  assert.deepEqual(statusHub2.domains, [
    "new-hub.com",
    "c.com",
    "d.com",
    "e.com",
    "f.com",
  ]);
  const hub2Mails = await (
    await worker.fetch(
      authReq("https://hub2.example.com/api/messages?domain=c.com", "key-hub2"),
      hub2Env,
    )
  ).json();
  assert.equal(hub2Mails.messages.length, 4);

  // 6) 僵尸节点自动过期与清理（48h 停止路由，72h 自动清除）
  const staleTime = Date.now() - NODE_PRUNE_TTL_MS - 10000;
  hub1Db.sqlite.prepare("UPDATE nodes SET last_seen_at = ? WHERE id = 'n3'").run(staleTime);
  const statusAfterStale = await (
    await worker.fetch(
      authReq("https://hub1.example.com/api/status", "key-hub1"),
      hub1Env,
    )
  ).json();
  assert.ok(!statusAfterStale.domains.includes("e.com"));
  assert.ok(NODE_ACTIVE_TTL_MS < NODE_PRUNE_TTL_MS);
  await pruneStaleNodes(hub1Db, Date.now());
  assert.equal(
    hub1Db.sqlite.prepare("SELECT count(*) AS c FROM nodes WHERE id = 'n3'").get().c,
    0,
  );
});

test("纯总控模式（HUB_MODE=1）、前端脚本语法检查与验证码提取", async () => {
  const hubDb = createD1();
  const hubEnv = {
    DB: hubDb,
    HUB_MODE: "1",
    ACCESS_KEY: "hub-only-key",
    AUTH_LIMITER: createLimiter(20),
  };
  const statusRes = await worker.fetch(
    authReq("https://hub.example.com/api/status", "hub-only-key"),
    hubEnv,
  );
  assert.equal(statusRes.status, 200);
  assert.deepEqual((await statusRes.json()).domains, []);

  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match);
  assert.doesNotThrow(() => new vm.Script(match[1]));
  assert.ok(!html.includes("<select"), "不应使用原生 select 以彻底杜绝双箭头兼容问题");
  assert.ok(!html.includes("nodesPage"), "前端不应包含任何后台节点管理页");
  assert.ok(!html.includes("introCover"), "不应使用阻塞全屏开屏遮罩");
  assert.ok(html.includes('id="waitLabel"') && html.includes('id="alertDialog"'), "应具备带文案加载弹窗与故障提示弹窗");
  assert.ok(html.includes("tempmail_session_key") && !html.includes("localStorage"), "应仅在当前标签页 sessionStorage 记住密钥，不落盘 localStorage");

  const apiDoc = await readFile(new URL("../API.md", import.meta.url), "utf8");
  assert.ok(apiDoc.includes("/api/status") && apiDoc.includes("degradedDomains") && apiDoc.includes("/llms.txt"));
  assert.ok(!apiDoc.includes("example.com") && !apiDoc.includes("127.0.0.1") && !apiDoc.includes("8789"));
  assert.ok(!html.includes("example.com") && !html.includes("127.0.0.1") && !html.includes("8789"));

  // 动态 /llms.txt 按实际访问域名与环境变量实时生成，无写死地址/端口/假域名，且不访问数据库
  const llmsRes = await worker.fetch(
    new Request("https://mail.my-real-site.org/llms.txt"),
    { MAX_MESSAGES: "25000", SAVE_IMAGES: "1" },
  );
  assert.equal(llmsRes.status, 200);
  const llmsBody = await llmsRes.text();
  assert.ok(llmsBody.includes("https://mail.my-real-site.org"));
  assert.ok(llmsBody.includes("maxMessages=25000"));
  assert.ok(llmsBody.includes("saveImages=true"));
  assert.ok(llmsBody.includes("rawBytes=2097152"));
  assert.ok(llmsBody.includes("INVALID_REQUEST") && llmsBody.includes("UNAUTHORIZED") && llmsBody.includes("UPSTREAM_TIMEOUT") && llmsBody.includes("serverTime - 5000"));
  assert.ok(!llmsBody.includes("undefined"));
  assert.ok(!llmsBody.includes("example.com") && !llmsBody.includes("127.0.0.1") && !llmsBody.includes("8789"));

  assert.equal(extractCode("登录确认", "您的验证码是 654321，5分钟内有效。"), "654321");
});

test("子节点安全与边界保护：空密钥不误认证、错误 HUB_URL 不拖垮 Cron、域名迁移最新节点优先", async () => {
  resetNodeCaches();
  const hubDb = createD1();
  const oldNodeDb = createD1();
  const newNodeDb = createD1();

  // 1) 空 ACCESS_KEY 时，未带鉴权头访问 /api/connect 绝不能被判定为已鉴权（不泄露域名）
  const emptyKeyChildEnv = {
    DB: oldNodeDb,
    MAIL_DOMAINS: "secret.com",
    ACCESS_KEY: "",
    HUB_URL: "https://hub.example.com",
    NODE_URL: "https://child.example.com",
    CLUSTER_KEY: "ck",
    __fetch: async () => Response.json({ ok: true }),
  };
  const emptyConnect = await worker.fetch(
    new Request("https://child.example.com/api/connect"),
    emptyKeyChildEnv,
  );
  const emptyBody = await emptyConnect.json();
  assert.equal(emptyBody.domains, undefined);

  // 2) 子节点写错 HUB_URL 时，scheduled Cron 仍正常清理过期邮件且不抛未捕获异常
  const brokenHubChildEnv = {
    DB: oldNodeDb,
    MAIL_DOMAINS: "broken.com",
    ACCESS_KEY: "valid-key",
    HUB_URL: "not-a-valid-url",
    NODE_URL: "https://child.example.com",
    CLUSTER_KEY: "ck",
  };
  await assert.doesNotReject(() => worker.scheduled({}, brokenHubChildEnv));

  // 3) 同一域名从旧节点迁移到新节点（最新心跳优先接管）
  const hubEnv = {
    DB: hubDb,
    MAIL_DOMAINS: "hub.com",
    ACCESS_KEY: "hub-key",
    CLUSTER_KEY: "ck",
    AUTH_LIMITER: createLimiter(20),
    __fetch: async (url, init) => {
      const origin = new URL(url).origin;
      if (origin === "https://new-node.example.com") {
        return worker.fetch(new Request(url, init), {
          DB: newNodeDb,
          MAIL_DOMAINS: "moved.com",
          ACCESS_KEY: "new-key",
        });
      }
      throw new Error("should not hit old node");
    },
  };
  await worker.fetch(
    authReq("https://hub.example.com/api/cluster/register", "ck", {
      method: "POST",
      body: { id: "old1", url: "https://old-node.example.com", apiKey: "old-key", domains: ["moved.com"] },
    }),
    hubEnv,
  );
  await new Promise((r) => setTimeout(r, 10));
  await worker.fetch(
    authReq("https://hub.example.com/api/cluster/register", "ck", {
      method: "POST",
      body: { id: "new1", url: "https://new-node.example.com", apiKey: "new-key", domains: ["moved.com"] },
    }),
    hubEnv,
  );
  const migratedRes = await worker.fetch(
    authReq("https://hub.example.com/api/messages?domain=moved.com", "hub-key"),
    hubEnv,
  );
  assert.equal(migratedRes.status, 200);
});

test("种子自动扩散：3 个账号仅新账号填 1 个 HUB_URL 即全员互为主控，种子宕机后其余节点仍互联续命", async () => {
  resetNodeCaches();
  const dbA = createD1();
  const dbB = createD1();
  const dbC = createD1();
  let seedDown = false;

  const envA = {
    DB: dbA,
    MAIL_DOMAIN: "a1.com",
    MAIL_DOMAIN_1: "a2.com",
    ACCESS_KEY: "key-a",
    CLUSTER_KEY: "mesh-key",
    NODE_ID: "na",
    NODE_URL: "https://a.example.com",
    // 种子账号 A 不填 HUB_URL！
    AUTH_LIMITER: createLimiter(50),
  };
  const envB = {
    DB: dbB,
    MAIL_DOMAIN: "b1.com",
    MAIL_DOMAIN_1: "b2.com",
    ACCESS_KEY: "key-b",
    CLUSTER_KEY: "mesh-key",
    NODE_ID: "nb",
    NODE_URL: "https://b.example.com",
    HUB_URL: "https://a.example.com", // 只填 1 个种子地址
    AUTH_LIMITER: createLimiter(50),
  };
  const envC = {
    DB: dbC,
    MAIL_DOMAIN: "c1.com",
    MAIL_DOMAIN_1: "c2.com",
    ACCESS_KEY: "key-c",
    CLUSTER_KEY: "mesh-key",
    NODE_ID: "nc",
    NODE_URL: "https://c.example.com",
    HUB_URL: "https://a.example.com", // 只填 1 个种子地址
    AUTH_LIMITER: createLimiter(50),
  };

  const meshFetch = async (url, init = {}) => {
    const origin = new URL(url).origin;
    if (origin === "https://a.example.com") {
      if (seedDown) throw new TypeError("seed offline");
      return worker.fetch(new Request(url, init), envA);
    }
    if (origin === "https://b.example.com")
      return worker.fetch(new Request(url, init), envB);
    if (origin === "https://c.example.com")
      return worker.fetch(new Request(url, init), envC);
    throw new TypeError("unknown peer");
  };
  envA.__fetch = meshFetch;
  envB.__fetch = meshFetch;
  envC.__fetch = meshFetch;

  // B 先向种子 A 报到，C 再向种子 A 报到，B 随后正常心跳一次
  await worker.scheduled({}, envB);
  await worker.scheduled({}, envC);
  await worker.scheduled({}, envB);

  // 验证 A、B、C 三个账号全部自动掌握全部 6 个域名（全员互为主控！）
  const statusA = await (await worker.fetch(authReq("https://a.example.com/api/status", "key-a"), envA)).json();
  const statusB = await (await worker.fetch(authReq("https://b.example.com/api/status", "key-b"), envB)).json();
  const statusC = await (await worker.fetch(authReq("https://c.example.com/api/status", "key-c"), envC)).json();
  assert.deepEqual([...statusA.domains].sort(), ["a1.com", "a2.com", "b1.com", "b2.com", "c1.com", "c2.com"]);
  assert.deepEqual([...statusB.domains].sort(), ["a1.com", "a2.com", "b1.com", "b2.com", "c1.com", "c2.com"]);
  assert.deepEqual([...statusC.domains].sort(), ["a1.com", "a2.com", "b1.com", "b2.com", "c1.com", "c2.com"]);

  // 往 C 发一封邮件，从 B 直接查到（不经过 A）
  await worker.email(makeRawEmail({ to: "u@c1.com", text: "OTP 889900" }), envC);
  const fromB = await (await worker.fetch(authReq("https://b.example.com/api/messages?domain=c1.com", "key-b"), envB)).json();
  assert.equal(fromB.messages.length, 1);
  assert.equal(fromB.messages[0].code, "889900");

  // 种子账号 A 彻底宕机后：C 触发心跳自动走备用节点 B 续命，且 B 依然能查到 C 的邮件！
  seedDown = true;
  await worker.scheduled({}, envC);
  const fromBAfterSeedDown = await (
    await worker.fetch(authReq("https://b.example.com/api/messages?domain=c1.com", "key-b"), envB)
  ).json();
  assert.equal(fromBAfterSeedDown.messages.length, 1);
  assert.equal(fromBAfterSeedDown.messages[0].address, "u@c1.com");
});

test("NODE_URL 与 HUB_URL 支持直接填纯域名（自动补 https://），且种子未填 NODE_URL 仍自动回传自己", async () => {
  resetNodeCaches();
  const dbSeed = createD1();
  const dbChild = createD1();

  const envSeed = {
    DB: dbSeed,
    MAIL_DOMAIN_1: "seed-mail.org",
    ACCESS_KEY: "seed-key",
    CLUSTER_KEY: "shared-key",
    // 刻意不填 NODE_URL，验证自动从被访问地址回传自己
    AUTH_LIMITER: createLimiter(50),
  };
  const envChild = {
    DB: dbChild,
    MAIL_DOMAIN_1: "child-mail.org",
    ACCESS_KEY: "child-key",
    CLUSTER_KEY: "shared-key",
    NODE_URL: "child-node.org", // 不带 https://
    HUB_URL: "seed-node.org/", // 不带 https:// 且带尾部斜杠
    AUTH_LIMITER: createLimiter(50),
  };

  const bareFetch = async (url, init = {}) => {
    const origin = new URL(url).origin;
    if (origin === "https://seed-node.org")
      return worker.fetch(new Request(url, init), envSeed);
    if (origin === "https://child-node.org")
      return worker.fetch(new Request(url, init), envChild);
    throw new TypeError("unexpected origin: " + origin);
  };
  envSeed.__fetch = bareFetch;
  envChild.__fetch = bareFetch;

  const connRes = await worker.fetch(
    authReq("https://child-node.org/api/connect", "child-key"),
    envChild,
  );
  assert.equal(connRes.status, 200);
  const connBody = await connRes.json();
  assert.equal(connBody.ok, true);

  const sSeed = await (
    await worker.fetch(authReq("https://seed-node.org/api/status", "seed-key"), envSeed)
  ).json();
  const sChild = await (
    await worker.fetch(authReq("https://child-node.org/api/status", "child-key"), envChild)
  ).json();
  assert.deepEqual([...sSeed.domains].sort(), ["child-mail.org", "seed-mail.org"]);
  assert.deepEqual([...sChild.domains].sort(), ["child-mail.org", "seed-mail.org"]);

  // 安全防护不退化：内网 IP、localhost、纯单词、http 协议、javascript 协议仍全部拦截
  for (const bad of ["127.0.0.1", "localhost", "not-a-domain", "http://evil.org", "javascript:alert(1)"]) {
    const badRes = await worker.fetch(
      authReq("https://child-node.org/api/connect", "child-key"),
      { ...envChild, HUB_URL: bad },
    );
    assert.equal(badRes.status, 503, `should reject ${bad}`);
  }

  // 防假阳性：总控返回非 JSON（如 200 HTML）绝不能误报 ok:true，且 5 秒内连续刷新失败的 /api/connect 不能误报 ok:true
  resetNodeCaches();
  const htmlHubEnv = {
    ...envChild,
    __fetch: async () => new Response("<html>not tempmail</html>", { status: 200 }),
  };
  const firstFail = await worker.fetch(new Request("https://child-node.org/api/connect"), htmlHubEnv);
  assert.equal(firstFail.status, 503);
  assert.equal((await firstFail.json()).ok, false);
  const secondThrottled = await worker.fetch(new Request("https://child-node.org/api/connect"), htmlHubEnv);
  assert.equal(secondThrottled.status, 503);
  assert.equal((await secondThrottled.json()).ok, false);
});

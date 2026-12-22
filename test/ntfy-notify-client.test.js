"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { createNtfyNotifyClient } = require("../src/ntfy-notify-client");

const activeServers = [];

function startFakeServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        handler({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
          req,
          res,
        });
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      activeServers.push(server);
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

afterEach(async () => {
  while (activeServers.length) {
    const server = activeServers.pop();
    await new Promise((r) => server.close(r));
  }
});

function makeCompletedEntry(overrides = {}) {
  return {
    id: "sess-1",
    agentId: "claude-code",
    agentName: "Claude Code",
    badge: "done",
    headless: false,
    displayFolder: "my-project",
    turnId: "turn-1",
    lastEvent: { rawEvent: "Stop", at: 1000 },
    assistantLastOutput: "Sensitive sk-1234567890abcdefghijklmnop output",
    ...overrides,
  };
}

describe("ntfyNotify client with local fake HTTP server", () => {
  it("is disabled by default and sends zero HTTP requests when off", async () => {
    const requests = [];
    const srv = await startFakeServer(({ url, body, res }) => {
      requests.push({ url, body });
      res.writeHead(200);
      res.end("ok");
    });

    const client = createNtfyNotifyClient({
      getConfig: () => ({
        enabled: false,
        serverUrl: srv.url,
        topic: "clawd-test",
        notifyOnDone: true,
        notifyOnError: true,
        outputMode: "off",
      }),
    });

    // First snapshot primes, second has completion while disabled
    client.onSnapshot({ sessions: [] });
    client.onSnapshot({ sessions: [makeCompletedEntry()] });
    await client.drained();

    assert.strictEqual(requests.length, 0);
  });

  it("sends exactly one push per turn (deduped by turnId), ignores headless, and hides sensitive body content", async () => {
    const requests = [];
    const srv = await startFakeServer(({ method, url, headers, body, res }) => {
      requests.push({ method, url, headers, body });
      res.writeHead(200);
      res.end("ok");
    });

    let cfg = {
      enabled: true,
      serverUrl: srv.url,
      topic: "clawd-topic",
      notifyOnDone: true,
      notifyOnError: true,
      outputMode: "off",
    };

    const client = createNtfyNotifyClient({
      getConfig: () => cfg,
      getToken: () => "",
      getLang: () => "en",
    });

    // Priming snapshot with an already-done session must NOT send retroactively
    client.onSnapshot({
      sessions: [makeCompletedEntry({ id: "old-sess", turnId: "old-turn" })],
    });
    await client.drained();
    assert.strictEqual(requests.length, 0);

    // Headless session must NOT trigger push
    client.onSnapshot({
      sessions: [makeCompletedEntry({ id: "subagent-1", headless: true, turnId: "sub-turn" })],
    });
    await client.drained();
    assert.strictEqual(requests.length, 0);

    // Real completion -> sends 1 push
    const doneEntry = makeCompletedEntry({ id: "sess-1", turnId: "turn-101" });
    client.onSnapshot({ sessions: [doneEntry] });
    // Duplicate snapshots for the same turn (even with updated event timestamp) must dedupe
    client.onSnapshot({
      sessions: [
        makeCompletedEntry({
          id: "sess-1",
          turnId: "turn-101",
          lastEvent: { rawEvent: "Stop", at: 2000 },
        }),
      ],
    });
    await client.drained();

    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].method, "POST");
    assert.strictEqual(requests[0].url, "/clawd-topic");
    assert.strictEqual(requests[0].headers.authorization, undefined);
    assert.ok(requests[0].headers.title.includes("Claude Code"));
    assert.ok(requests[0].headers.title.includes("my-project"));
    assert.ok(requests[0].body.includes("Claude Code"));
    assert.ok(requests[0].body.includes("my-project"));
    assert.ok(!requests[0].body.includes("Sensitive"));
    assert.ok(!requests[0].body.includes("sk-1234567890"));

    // Next turn on same session sends again
    client.onSnapshot({
      sessions: [
        makeCompletedEntry({
          id: "sess-1",
          turnId: "turn-102",
          lastEvent: { rawEvent: "Stop", at: 3000 },
        }),
      ],
    });
    await client.drained();
    assert.strictEqual(requests.length, 2);
  });

  it("sends Authorization Bearer header only when a token is configured", async () => {
    const requests = [];
    const srv = await startFakeServer(({ headers, res }) => {
      requests.push({ authorization: headers.authorization });
      res.writeHead(200);
      res.end("ok");
    });

    const client = createNtfyNotifyClient({
      getConfig: () => ({
        enabled: true,
        serverUrl: srv.url,
        topic: "auth-topic",
        notifyOnDone: true,
        notifyOnError: true,
        outputMode: "off",
      }),
      getToken: () => "tk_my_secret_bearer",
    });

    const testRes = await client.sendTest();
    assert.strictEqual(testRes.status, "ok");
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].authorization, "Bearer tk_my_secret_bearer");
  });

  it("handles timeout and network/HTTP errors gracefully without crashing or leaking tokens in logs", async () => {
    const logs = [];
    // Hanging server to trigger timeout
    const slowSrv = await startFakeServer(({ res }) => {
      setTimeout(() => {
        try {
          res.writeHead(200);
          res.end("late");
        } catch {}
      }, 500);
    });

    const timeoutClient = createNtfyNotifyClient({
      getConfig: () => ({
        enabled: true,
        serverUrl: slowSrv.url,
        topic: "slow-topic",
        notifyOnDone: true,
        notifyOnError: true,
        outputMode: "off",
      }),
      getToken: () => "tk_do_not_log_me",
      timeoutMs: 40,
      log: (level, msg, meta) => logs.push({ level, msg, meta }),
    });

    timeoutClient.onSnapshot({ sessions: [] });
    // Must return synchronously without throwing or blocking
    timeoutClient.onSnapshot({ sessions: [makeCompletedEntry({ turnId: "timeout-turn" })] });
    await timeoutClient.drained();

    assert.ok(logs.some((l) => l.meta && l.meta.errorClass === "timeout"));
    assert.ok(!JSON.stringify(logs).includes("tk_do_not_log_me"));

    // 401 unauthorized server -> no retry, records lastError, scrubs token
    let hits401 = 0;
    const authFailSrv = await startFakeServer(({ res }) => {
      hits401 += 1;
      res.writeHead(401);
      res.end("unauthorized");
    });
    const authLogs = [];
    const authClient = createNtfyNotifyClient({
      getConfig: () => ({
        enabled: true,
        serverUrl: authFailSrv.url,
        topic: "auth-fail",
        notifyOnDone: true,
        notifyOnError: true,
        outputMode: "off",
      }),
      getToken: () => "tk_super_secret_401",
      log: (level, msg, meta) => authLogs.push({ level, msg, meta }),
    });

    authClient.onSnapshot({ sessions: [] });
    authClient.onSnapshot({ sessions: [makeCompletedEntry({ turnId: "auth-turn" })] });
    await authClient.drained();

    assert.strictEqual(hits401, 1);
    assert.strictEqual(authClient.getLastError()?.code, "unauthorized");
    assert.ok(!JSON.stringify(authLogs).includes("tk_super_secret_401"));

    // Unreachable port -> network error logged, no crash
    const closedPortUrl = "http://127.0.0.1:1";
    const netLogs = [];
    const netClient = createNtfyNotifyClient({
      getConfig: () => ({
        enabled: true,
        serverUrl: closedPortUrl,
        topic: "down-topic",
        notifyOnDone: true,
        notifyOnError: true,
        outputMode: "off",
      }),
      timeoutMs: 300,
      log: (level, msg, meta) => netLogs.push({ level, msg, meta }),
    });
    const netTest = await netClient.sendTest();
    assert.strictEqual(netTest.status, "error");
    assert.ok(["network", "timeout"].includes(netTest.code));
    assert.ok(netLogs.length >= 1);
  });

  it("caps pushes at maxPerMinute (10) and stops cleanly on 429", async () => {
    const requests = [];
    const srv = await startFakeServer(({ body, res }) => {
      requests.push(body);
      res.writeHead(200);
      res.end("ok");
    });

    const logs = [];
    const client = createNtfyNotifyClient({
      getConfig: () => ({
        enabled: true,
        serverUrl: srv.url,
        topic: "rate-topic",
        notifyOnDone: true,
        notifyOnError: true,
        outputMode: "off",
      }),
      maxPerMinute: 10,
      rateWindowMs: 60000,
      log: (level, msg, meta) => logs.push({ level, msg, meta }),
    });

    client.onSnapshot({ sessions: [] });
    const sessions = Array.from({ length: 13 }, (_, i) =>
      makeCompletedEntry({
        id: `sess-${i}`,
        turnId: `turn-${i}`,
        lastEvent: { rawEvent: "Stop", at: 1000 + i },
      })
    );
    client.onSnapshot({ sessions });
    await client.drained();

    assert.strictEqual(requests.length, 10);
    assert.ok(logs.some((l) => l.meta && l.meta.errorClass === "rate-limited"));

    // 429 response pauses subsequent sends in the window without busy-looping
    let hits429 = 0;
    const rateSrv = await startFakeServer(({ res }) => {
      hits429 += 1;
      res.writeHead(429, { "Retry-After": "30" });
      res.end("too many requests");
    });
    const rateClient = createNtfyNotifyClient({
      getConfig: () => ({
        enabled: true,
        serverUrl: rateSrv.url,
        topic: "rate-429",
        notifyOnDone: true,
        notifyOnError: true,
        outputMode: "off",
      }),
    });
    rateClient.onSnapshot({ sessions: [] });
    rateClient.onSnapshot({ sessions: [makeCompletedEntry({ id: "s1", turnId: "t1" })] });
    rateClient.onSnapshot({ sessions: [makeCompletedEntry({ id: "s2", turnId: "t2" })] });
    await rateClient.drained();
    assert.strictEqual(hits429, 1);
  });

  it("fails closed with zero fetchImpl calls in sendTest() and onSnapshot() for every invalid serverUrl", async () => {
    const invalidServerUrls = [
      "not-a-url",
      "///",
      "ftp://ntfy.internal",
      "https://user:supersecretpass@ntfy.internal",
      "https://ntfy.sh\n",
      "\n",
      123,
      true,
      null,
      {},
      ["https://ntfy.internal"],
    ];

    for (const badServerUrl of invalidServerUrls) {
      const fetchCalls = [];
      const logs = [];
      const client = createNtfyNotifyClient({
        getConfig: () => ({
          enabled: true,
          serverUrl: badServerUrl,
          topic: "private-self-hosted-topic",
          notifyOnDone: true,
          notifyOnError: true,
          outputMode: "off",
        }),
        getToken: () => "tk_private_bearer_secret",
        fetchImpl: async (url, init) => {
          fetchCalls.push({ url, init });
          return { ok: true, status: 200 };
        },
        log: (level, msg, meta) => logs.push({ level, msg, meta }),
      });

      const testRes = await client.sendTest();
      assert.strictEqual(
        testRes.status,
        "error",
        `sendTest must fail for ${JSON.stringify(badServerUrl)}`
      );
      assert.strictEqual(
        testRes.code,
        "invalid-server-url",
        `sendTest code must be invalid-server-url for ${JSON.stringify(badServerUrl)}`
      );
      assert.strictEqual(
        fetchCalls.length,
        0,
        `sendTest must make zero fetch calls for ${JSON.stringify(badServerUrl)}`
      );

      client.onSnapshot({ sessions: [] });
      client.onSnapshot({ sessions: [makeCompletedEntry({ id: "sess-bad", turnId: "turn-bad" })] });
      await client.drained();
      assert.strictEqual(
        fetchCalls.length,
        0,
        `onSnapshot must make zero fetch calls for ${JSON.stringify(badServerUrl)}`
      );

      const serializedLogs = JSON.stringify(logs);
      assert.ok(!serializedLogs.includes("tk_private_bearer_secret"));
      assert.ok(!serializedLogs.includes("supersecretpass"));
    }
  });

  it("resolves empty or omitted serverUrl to https://ntfy.sh in sendTest() and onSnapshot()", async () => {
    for (const cfgServerUrl of [undefined, "", "   "]) {
      const fetchCalls = [];
      const cfg = {
        enabled: true,
        topic: "default-public-topic",
        notifyOnDone: true,
        notifyOnError: true,
        outputMode: "off",
      };
      if (cfgServerUrl !== undefined) cfg.serverUrl = cfgServerUrl;

      const client = createNtfyNotifyClient({
        getConfig: () => cfg,
        fetchImpl: async (url, init) => {
          fetchCalls.push({ url, init });
          return { ok: true, status: 200 };
        },
      });

      const testRes = await client.sendTest();
      assert.strictEqual(testRes.status, "ok");
      assert.strictEqual(fetchCalls.length, 1);
      assert.strictEqual(fetchCalls[0].url, "https://ntfy.sh/default-public-topic");

      client.onSnapshot({ sessions: [] });
      client.onSnapshot({ sessions: [makeCompletedEntry({ id: "sess-ok", turnId: "turn-ok" })] });
      await client.drained();
      assert.strictEqual(fetchCalls.length, 2);
      assert.strictEqual(fetchCalls[1].url, "https://ntfy.sh/default-public-topic");
    }
  });

  it("defers getToken reads on disabled, priming, non-completion, duplicate, and event-gated snapshots while preserving dedupe", async () => {
    const requests = [];
    const srv = await startFakeServer(({ headers, body, res }) => {
      requests.push({ authorization: headers.authorization, body });
      res.writeHead(200);
      res.end("ok");
    });

    let cfg = {
      enabled: false,
      serverUrl: srv.url,
      topic: "defer-topic",
      notifyOnDone: true,
      notifyOnError: true,
      outputMode: "off",
    };
    let tokenReads = 0;
    const client = createNtfyNotifyClient({
      getConfig: () => cfg,
      getToken: () => {
        tokenReads += 1;
        return "tk_deferred_secret_token";
      },
    });

    // Priming and completions while disabled must not read token
    client.onSnapshot({ sessions: [makeCompletedEntry({ id: "sess-0", turnId: "turn-0" })] });
    client.onSnapshot({ sessions: [makeCompletedEntry({ id: "sess-1", turnId: "turn-1" })] });
    await client.drained();
    assert.strictEqual(tokenReads, 0);
    assert.strictEqual(requests.length, 0);

    // Enabling ntfy must not retroactively fire disabled completions or read token
    cfg = { ...cfg, enabled: true };
    client.onSnapshot({ sessions: [makeCompletedEntry({ id: "sess-1", turnId: "turn-1" })] });
    // Non-completion snapshots must not read token
    for (let i = 0; i < 10; i += 1) {
      client.onSnapshot({
        sessions: [
          makeCompletedEntry({
            id: "sess-working",
            badge: "working",
            turnId: `work-${i}`,
            lastEvent: { rawEvent: "PreToolUse", at: 2000 + i },
          }),
        ],
      });
    }
    // Event-gated completion (notifyOnDone: false) must not read token and stays deduped
    cfg = { ...cfg, notifyOnDone: false };
    client.onSnapshot({
      sessions: [makeCompletedEntry({ id: "sess-gated", turnId: "turn-gated" })],
    });
    cfg = { ...cfg, notifyOnDone: true };
    client.onSnapshot({
      sessions: [makeCompletedEntry({ id: "sess-gated", turnId: "turn-gated" })],
    });
    await client.drained();
    assert.strictEqual(tokenReads, 0);
    assert.strictEqual(requests.length, 0);

    // Real completion when ready reads token and sends with Bearer auth
    client.onSnapshot({ sessions: [makeCompletedEntry({ id: "sess-live", turnId: "turn-live" })] });
    await client.drained();
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].authorization, "Bearer tk_deferred_secret_token");
    assert.ok(tokenReads >= 1);

    // Subsequent duplicate completion and non-completion snapshots do not read token again
    const readsAfterSend = tokenReads;
    client.onSnapshot({ sessions: [makeCompletedEntry({ id: "sess-live", turnId: "turn-live" })] });
    client.onSnapshot({
      sessions: [
        makeCompletedEntry({
          id: "sess-live",
          badge: "working",
          turnId: "turn-next",
          lastEvent: { rawEvent: "PreToolUse", at: 5000 },
        }),
      ],
    });
    await client.drained();
    assert.strictEqual(tokenReads, readsAfterSend);
    assert.strictEqual(requests.length, 1);

    // Priming when already enabled must also make zero token reads and dedupe primed completions
    let primedTokenReads = 0;
    const primedClient = createNtfyNotifyClient({
      getConfig: () => cfg,
      getToken: () => {
        primedTokenReads += 1;
        return "tk_primed_secret";
      },
    });
    primedClient.onSnapshot({ sessions: [makeCompletedEntry({ id: "sess-p", turnId: "turn-p" })] });
    primedClient.onSnapshot({ sessions: [makeCompletedEntry({ id: "sess-p", turnId: "turn-p" })] });
    await primedClient.drained();
    assert.strictEqual(primedTokenReads, 0);
    assert.strictEqual(requests.length, 1);
  });
});

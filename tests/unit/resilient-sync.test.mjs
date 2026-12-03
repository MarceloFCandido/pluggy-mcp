import assert from "node:assert/strict";
import test from "node:test";
import { PluggyClient } from "../../dist/client.js";
import { loadConfig } from "../../dist/config.js";
import { Synchronizer } from "../../dist/sync.js";
const config = loadConfig({
  PLUGGY_CLIENT_ID: "test",
  PLUGGY_CLIENT_SECRET: "secret",
});
const json = (value, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), { status, headers });

function clock() {
  let now = 1_000_000;
  const sleeps = [],
    events = [];
  return {
    sleeps,
    events,
    now: () => now,
    policy: {
      intervalMs: 250,
      retries: 8,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      notify: (event) => events.push(event),
    },
  };
}

test("full cooldown survives a 429 and page two is retried without refetching page one", async () => {
  const time = clock(),
    pages = [];
  let blocked = true;
  const client = new PluggyClient(
    config,
    async (url) => {
      if (url.endsWith("/auth")) return json({ apiKey: "token" });
      const page = new URL(url).searchParams.get("page") || "1";
      pages.push(page);
      if (page === "2" && blocked) {
        blocked = false;
        return json({}, 429, { "Retry-After": "60", "RateLimit-Reset": "45" });
      }
      return json({ results: [{ id: page }], totalPages: 2 });
    },
    time.policy,
  );
  assert.deepEqual(
    await client.listAll("investment-transactions-list", {
      path: { id: "investment" },
      query: { pageSize: 500 },
    }),
    [{ id: "1" }, { id: "2" }],
  );
  assert.deepEqual(pages, ["1", "2", "2"]);
  assert.ok(time.sleeps.includes(60_000));
  assert.equal(
    time.events.find((event) => event.kind === "waiting").reason,
    "rate_limit",
  );
});

test("rate reset and HTTP-date retry hints are respected without a five second cap", async () => {
  for (const headers of [
    { "RateLimit-Reset": "47" },
    { "Retry-After": new Date(1_060_000).toUTCString() },
  ]) {
    const time = clock();
    let attempts = 0;
    const client = new PluggyClient(
      config,
      async (url) =>
        url.endsWith("/auth")
          ? json({ apiKey: "token" })
          : ++attempts === 1
            ? json({}, 429, headers)
            : json({}),
      time.policy,
    );
    await client.request("accounts-list", { query: { itemId: "item" } });
    assert.ok(time.sleeps.some((ms) => ms >= 47_000));
  }
});

test("concurrent investment reads are paced in one endpoint lane across different IDs", async () => {
  const time = clock(),
    starts = [];
  const client = new PluggyClient(
    config,
    async (url) => {
      if (url.endsWith("/auth")) return json({ apiKey: "token" });
      starts.push(time.now());
      return json({ results: [] });
    },
    time.policy,
  );
  await Promise.all(
    ["a", "b", "c"].map((id) =>
      client.request("investment-transactions-list", { path: { id } }),
    ),
  );
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 250);
  assert.ok(starts[2] - starts[1] >= 250);
});

test("temporary transport failures recover, but permanent denial is not retried", async () => {
  const time = clock();
  let calls = 0;
  const client = new PluggyClient(
    config,
    async (url) => {
      if (url.endsWith("/auth")) return json({ apiKey: "token" });
      if (++calls < 4) throw new Error("private transport detail");
      return json({ results: [] });
    },
    time.policy,
  );
  await client.request("accounts-list", { query: { itemId: "item" } });
  assert.equal(calls, 4);
  assert.equal(
    time.events.filter((event) => event.reason === "network").length,
    3,
  );
  calls = 0;
  const denied = new PluggyClient(
    config,
    async (url) =>
      url.endsWith("/auth")
        ? json({ apiKey: "token" })
        : (calls++, json({}, 403)),
    time.policy,
  );
  await assert.rejects(
    denied.request("accounts-list", { query: { itemId: "item" } }),
    (error) => error.status === 403,
  );
  assert.equal(calls, 1);
});

test("a resumed full run reuses completed collections and fetches every unfinished collection", async () => {
  const fetched = [],
    snapshots = [],
    progress = [];
  const cached = new Map([
    ["items", [{ id: "item", products: ["INVESTMENTS_TRANSACTIONS"] }]],
    ["investments", [{ id: "finished" }, { id: "unfinished" }]],
    ["investment_transactions:finished", []],
  ]);
  const storage = {
    withSyncLock: async (work) => work(),
    itemIds: async () => ["item"],
    pool: { query: async () => ({ rows: [] }) },
    unavailable: async () => {},
    completedSnapshot: async (scope, since) => {
      assert.equal(since, "2026-12-02T00:00:00.000Z");
      return (
        cached.get(scope.resource + ":" + scope.parentId) ??
        cached.get(scope.resource)
      );
    },
    snapshot: async (scope, rows) => snapshots.push({ scope, rows }),
    status: async () => ({ events: { pending: 0 } }),
    failed: async () => assert.fail("must not fail"),
  };
  const client = {
    listAll: async (operation, args) => {
      fetched.push([operation, args]);
      return [{ id: "new" }];
    },
  };
  const sync = new Synchronizer(client, storage, {
    since: "2026-12-02T00:00:00.000Z",
    notify: (event) => progress.push(event),
  });
  const result = await sync.sync();
  assert.equal(result.complete, true);
  assert.deepEqual(
    fetched.map(([operation]) => operation),
    ["investment-transactions-list", "consents-list"],
  );
  assert.equal(fetched[0][1].path.id, "unfinished");
  assert.equal(snapshots.length, 2);
  assert.equal(progress.at(-1).completed, 5);
});

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Binary } from "mongodb";
import { COLLECTIONS, createApp } from "../src/app.js";

const API_KEY = "test-sync-api-key-that-is-at-least-32-characters";
const records = [
  { _id: "customers:1", id: 1, fullName: "One", syncAt: 10 },
  { _id: "customers:2", id: 2, fullName: "Two", syncAt: 10 },
];
const mediaRecords = [
  { _id: "media_blobs:photo.jpg", path: "photo.jpg", bytes: new Binary(Buffer.from("photo")), syncAt: 10 },
  { _id: "media_blobs:media/system/company-signature.png", path: "media/system/company-signature.png" },
  { _id: "media_blobs:branding/company-logo.png", path: "branding/company-logo.png" },
];
let capturedOperations = [];
let appBrandingRow;
const remoteCounts = new Map([
  ["customers", 2],
  ["users", 1],
  ["loans", 3],
  ["payments", 4],
  ["unrelated_collection", 5],
]);
const deletedCollections = [];
const smsCalls = [];
let server;
let baseUrl;

const database = {
  collection(name) {
    return {
      async findOne(query) {
        if (name === "app_branding" && query._id === "app_branding:1") return appBrandingRow;
        return null;
      },
      async replaceOne(filter, replacement) {
        if (name === "app_branding" && filter._id === "app_branding:1") {
          appBrandingRow = replacement;
          return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
        }
        throw new Error("Unexpected replaceOne");
      },
      find(query) {
        const source = name === "media_blobs" ? mediaRecords : records;
        let matches = source.filter((record) => record.syncAt > query.syncAt.$gt);
        const cursor = {
          sort() {
            return cursor;
          },
          limit(count) {
            cursor.count = count;
            return cursor;
          },
          async toArray() {
            return matches.slice(0, cursor.count);
          },
        };
        if (query.$and) {
          const [, cursorFilter] = query.$and;
          const after = cursorFilter.$or;
          matches = matches.filter((record) =>
            record.syncAt > after[0].syncAt.$gt ||
            (record.syncAt === after[1].syncAt && record._id > after[1]._id.$gt));
        }
        return cursor;
      },
      async bulkWrite(operations) {
        capturedOperations = operations;
        return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
      },
      async deleteMany(filter) {
        deletedCollections.push(name);
        if (name === "media_blobs") {
          assert.deepEqual(filter, { path: { $not: /^(?:media\/system\/|branding\/)/ } });
          const previousCount = mediaRecords.length;
          for (let index = mediaRecords.length - 1; index >= 0; index--) {
            if (!/^(?:media\/system\/|branding\/)/.test(mediaRecords[index].path)) {
              mediaRecords.splice(index, 1);
            }
          }
          return { deletedCount: previousCount - mediaRecords.length };
        }
        assert.deepEqual(filter, {});
        const deletedCount = remoteCounts.get(name) ?? 0;
        remoteCounts.set(name, 0);
        return { deletedCount };
      },
    };
  },
};

before(async () => {
  server = createApp({
    database,
    apiKey: API_KEY,
    clock: () => 1234,
    termiiConfig: {
      baseUrl: "https://api.ng.termii.com",
      apiKey: "test-termii-api-key",
      senderId: "LoanOffice",
      channel: "dnd",
    },
    smsFetch: async (url, options) => {
      smsCalls.push({ url, options: JSON.parse(options.body) });
      return new Response(JSON.stringify({ code: "ok" }), { status: 200 });
    },
  })
    .listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test("sync endpoints reject requests without the configured bearer key", async () => {
  const response = await fetch(`${baseUrl}/v1/sync/customers?since=0`);
  assert.equal(response.status, 401);
});

test("SMS status requires the sync bearer key and never reveals provider credentials", async () => {
  const unauthorized = await fetch(`${baseUrl}/v1/sms/status`);
  assert.equal(unauthorized.status, 401);

  const response = await fetch(`${baseUrl}/v1/sms/status`, {
    headers: { authorization: `Bearer ${API_KEY}` },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { configured: true });
});

test("app branding round-trips through the dedicated endpoint", async () => {
  const response = await fetch(`${baseUrl}/v1/app-branding`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      companyName: "Northstar Lending",
      appName: "Northstar Loan Office",
      motto: "Building brighter futures",
      address: "12 Market Road",
      phone1: "08000000001",
      phone2: "08000000002",
      logoBase64: "",
      updatedAt: 123456,
    }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    companyName: "Northstar Lending",
    appName: "Northstar Loan Office",
    motto: "Building brighter futures",
    address: "12 Market Road",
    phone1: "08000000001",
    phone2: "08000000002",
    logoBase64: "",
    updatedAt: 123456,
  });

  const status = await fetch(`${baseUrl}/v1/app-branding`, {
    headers: { authorization: `Bearer ${API_KEY}` },
  });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).appName, "Northstar Loan Office");
});

test("bulk SMS uses Termii with normalized, unique Nigerian recipients", async () => {
  const response = await fetch(`${baseUrl}/v1/sms/send`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      recipients: ["0803 000 0001", "+234 803 000 0001", "2348030000002"],
      message: "Your loan payment is due",
    }),
  });
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(result, { sent: true, sentCount: 2 });
  assert.equal(smsCalls.length, 1);
  assert.equal(smsCalls[0].url, "https://api.ng.termii.com/api/sms/send");
  assert.deepEqual(smsCalls[0].options, {
    api_key: "test-termii-api-key",
    to: ["2348030000001", "2348030000002"],
    from: "LoanOffice",
    sms: "Your loan payment is due",
    type: "plain",
    channel: "dnd",
  });
});

test("SMS rejects invalid recipient counts without calling Termii", async () => {
  const callCount = smsCalls.length;
  const response = await fetch(`${baseUrl}/v1/sms/send`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ recipients: Array(101).fill("08030000001"), message: "Reminder" }),
  });

  assert.equal(response.status, 400);
  assert.equal(smsCalls.length, callCount);
});

test("SMS status reports unconfigured and send is rejected when Termii credentials are absent", async () => {
  const unconfiguredServer = createApp({ database, apiKey: API_KEY }).listen(0, "127.0.0.1");
  await new Promise((resolve) => unconfiguredServer.once("listening", resolve));
  const unconfiguredUrl = `http://127.0.0.1:${unconfiguredServer.address().port}`;
  try {
    const status = await fetch(`${unconfiguredUrl}/v1/sms/status`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    assert.deepEqual(await status.json(), { configured: false });

    const send = await fetch(`${unconfiguredUrl}/v1/sms/send`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ recipients: ["08030000001"], message: "Reminder" }),
    });
    assert.equal(send.status, 409);
  } finally {
    await new Promise((resolve, reject) =>
      unconfiguredServer.close((error) => error ? reject(error) : resolve()));
  }
});

test("pull returns incremental documents and a stable pagination cursor", async () => {
  const response = await fetch(`${baseUrl}/v1/sync/customers?since=0&limit=1`, {
    headers: { authorization: `Bearer ${API_KEY}` },
  });
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(result.documents.map((document) => document._id), ["customers:1"]);
  assert.deepEqual(result.next, { syncAt: 10, id: "customers:1" });

  const nextResponse = await fetch(
    `${baseUrl}/v1/sync/customers?since=0&limit=1&afterSyncAt=10&afterId=customers%3A1`,
    { headers: { authorization: `Bearer ${API_KEY}` } },
  );
  const nextPage = await nextResponse.json();
  assert.deepEqual(nextPage.documents.map((document) => document._id), ["customers:2"]);
  assert.equal(nextPage.next, null);
});

test("push stamps server time and only accepts collection-scoped ids", async () => {
  const response = await fetch(`${baseUrl}/v1/sync/customers`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ documents: [{ _id: "customers:7", id: 7 }] }),
  });

  assert.equal(response.status, 200);
  assert.equal(capturedOperations[0].replaceOne.replacement.syncAt, 1234);

  const invalidResponse = await fetch(`${baseUrl}/v1/sync/customers`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ documents: [{ _id: "loans:7", id: 7 }] }),
  });
  assert.equal(invalidResponse.status, 400);

  const pullResponse = await fetch(`${baseUrl}/v1/sync/media_blobs?since=0`, {
    headers: { authorization: `Bearer ${API_KEY}` },
  });
  const pulled = await pullResponse.json();
  assert.equal(pulled.documents[0].bytes, Buffer.from("photo").toString("base64"));
});

test("media bytes are validated and converted to MongoDB binary", async () => {
  const response = await fetch(`${baseUrl}/v1/sync/media_blobs`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      documents: [{ _id: "media_blobs:photo.jpg", path: "photo.jpg", bytes: Buffer.from("photo").toString("base64") }],
    }),
  });
  assert.equal(response.status, 200);
  assert.ok(capturedOperations[0].replaceOne.replacement.bytes instanceof Binary);

  const invalidResponse = await fetch(`${baseUrl}/v1/sync/media_blobs`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ documents: [{ _id: "media_blobs:bad", bytes: "not base64!" }] }),
  });
  assert.equal(invalidResponse.status, 400);
});

test("flush requires authorization and explicit confirmation, clears synced data, and keeps users", async () => {
  deletedCollections.length = 0;
  const unauthorized = await fetch(`${baseUrl}/v1/sync/flush`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmation: "DELETE_SYNCED_DATA" }),
  });
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(deletedCollections, []);

  const unconfirmed = await fetch(`${baseUrl}/v1/sync/flush`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ confirmation: "yes" }),
  });
  assert.equal(unconfirmed.status, 400);
  assert.deepEqual(deletedCollections, []);

  const response = await fetch(`${baseUrl}/v1/sync/flush`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ confirmation: "DELETE_SYNCED_DATA" }),
  });
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.equal(result.deletedCount, 10);
  assert.equal(result.deleted.users, undefined);
  assert.equal(result.deleted.customers, 2);
  assert.equal(result.deleted.loans, 3);
  assert.equal(result.deleted.media_blobs, 1);
  assert.equal(remoteCounts.get("users"), 1);
  assert.equal(remoteCounts.get("unrelated_collection"), 5);
  assert.ok(!deletedCollections.includes("users"));
  assert.ok(!deletedCollections.includes("unrelated_collection"));
  assert.deepEqual(
    deletedCollections.slice().sort(),
    COLLECTIONS.filter((name) => name !== "users").slice().sort(),
  );
  assert.deepEqual(mediaRecords.map((record) => record.path).sort(), [
    "branding/company-logo.png",
    "media/system/company-signature.png",
  ]);
});

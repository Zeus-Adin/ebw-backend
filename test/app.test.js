import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Binary } from "mongodb";
import { createApp } from "../src/app.js";

const API_KEY = "test-sync-api-key-that-is-at-least-32-characters";
const records = [
  { _id: "customers:1", id: 1, fullName: "One", syncAt: 10 },
  { _id: "customers:2", id: 2, fullName: "Two", syncAt: 10 },
];
const mediaRecords = [
  { _id: "media_blobs:photo.jpg", path: "photo.jpg", bytes: new Binary(Buffer.from("photo")), syncAt: 10 },
];
let capturedOperations = [];
let server;
let baseUrl;

const database = {
  collection(name) {
    return {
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
    };
  },
};

before(async () => {
  server = createApp({ database, apiKey: API_KEY, clock: () => 1234 })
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

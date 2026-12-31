import crypto from "node:crypto";
import express from "express";
import { Binary } from "mongodb";
import { sendTermiiSms, TermiiApiError } from "./termii.js";

export const COLLECTIONS = Object.freeze([
  "customers",
  "users",
  "staff",
  "loans",
  "guarantors",
  "schedule_slots",
  "payments",
  "top_ups",
  "collateral_photos",
  "payment_vouchers",
  "activity_logs",
  "loan_rollovers",
  "interest_omissions",
  "media_blobs",
  "app_branding",
]);

const MAX_PAGE_SIZE = 100;
const MAX_BATCH_SIZE = 100;
const BINARY_COLLECTIONS = new Set(["media_blobs", "app_branding"]);
const FLUSHABLE_COLLECTIONS = COLLECTIONS.filter(
  (collection) =>
    collection !== "users" &&
    collection !== "media_blobs" &&
    collection !== "app_branding",
);
const PRESERVED_MEDIA_PATHS = /^(?:media\/system\/|branding\/)/;

export function createApp({
  database,
  apiKey,
  clock = Date.now,
  termiiConfig = null,
  smsFetch = globalThis.fetch,
}) {
  if (!database || typeof database.collection !== "function") {
    throw new TypeError("A MongoDB database handle is required");
  }
  if (typeof apiKey !== "string" || apiKey.length < 32) {
    throw new TypeError("SYNC_API_KEY must contain at least 32 characters");
  }

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "24mb", strict: true }));

  app.get("/health", (_request, response) => {
    response.json({ status: "ok" });
  });

  app.use("/v1", (request, response, next) => {
    const authorization = request.get("authorization") ?? "";
    const suppliedKey = authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : "";
    if (!equalSecret(suppliedKey, apiKey)) {
      response.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  });

  app.get("/v1/sms/status", (_request, response) => {
    response.json({ configured: Boolean(termiiConfig) });
  });

  app.get("/v1/app-branding", asyncRoute(async (_request, response) => {
    const row = await database.collection("app_branding").findOne({ _id: "app_branding:1" });
    response.json(appBrandingResponse(row));
  }));

  app.put("/v1/app-branding", asyncRoute(async (request, response) => {
    const branding = parseAppBranding(request.body);
    const stored = {
      _id: "app_branding:1",
      id: 1,
      company_name: branding.companyName,
      app_name: branding.appName,
      motto: branding.motto,
      address: branding.address,
      phone1: branding.phone1,
      phone2: branding.phone2,
      logo_mime_type: branding.logoBase64 ? "image/jpeg" : null,
      logo_bytes: branding.logoBase64 ? new Binary(Buffer.from(branding.logoBase64, "base64")) : null,
      updated_at: branding.updatedAt,
      syncAt: Date.now(),
    };
    await database.collection("app_branding").replaceOne(
      { _id: "app_branding:1" },
      stored,
      { upsert: true },
    );
    response.json(appBrandingResponse(stored));
  }));

  app.post("/v1/sms/send", asyncRoute(async (request, response) => {
    if (!termiiConfig) {
      throw new HttpError(409, "Termii SMS is not configured on the backend");
    }
    const { recipients, message } = parseSmsRequest(request.body);
    try {
      await sendTermiiSms(termiiConfig, recipients, message, smsFetch);
    } catch (error) {
      if (error instanceof TermiiApiError) throw new HttpError(502, error.message);
      throw error;
    }
    response.json({ sent: true, sentCount: recipients.length });
  }));

  app.post("/v1/sync/flush", asyncRoute(async (request, response) => {
    if (request.body?.confirmation !== "DELETE_SYNCED_DATA") {
      throw new HttpError(400, "Explicit data-flush confirmation is required");
    }

    const deleted = {};
    let deletedCount = 0;
    for (const collectionName of FLUSHABLE_COLLECTIONS) {
      const result = await database.collection(collectionName).deleteMany({});
      const count = result.deletedCount ?? 0;
      deleted[collectionName] = count;
      deletedCount += count;
    }
    const mediaResult = await database.collection("media_blobs").deleteMany({
      path: { $not: PRESERVED_MEDIA_PATHS },
    });
    deleted.media_blobs = mediaResult.deletedCount ?? 0;
    deletedCount += deleted.media_blobs;
    response.json({ deleted, deletedCount });
  }));

  app.get("/v1/sync/:collection", asyncRoute(async (request, response) => {
    const { collection, since, afterSyncAt, afterId, limit } = parsePageQuery(request);
    const query = { syncAt: { $gt: since } };

    if (afterSyncAt !== undefined) {
      query.$and = [
        { syncAt: { $gt: since } },
        {
          $or: [
            { syncAt: { $gt: afterSyncAt } },
            { syncAt: afterSyncAt, _id: { $gt: afterId } },
          ],
        },
      ];
    }

    const fetched = await database.collection(collection)
      .find(query)
      .sort({ syncAt: 1, _id: 1 })
      .limit(limit + 1)
      .toArray();
    const hasMore = fetched.length > limit;
    const documents = fetched.slice(0, limit);
    const last = documents.at(-1);

    response.json({
      serverTime: clock(),
      documents: documents.map((document) => toApiDocument(document, collection)),
      next: hasMore && last
        ? { syncAt: last.syncAt, id: last._id }
        : null,
    });
  }));

  app.post("/v1/sync/:collection", asyncRoute(async (request, response) => {
    const collection = parseCollection(request.params.collection);
    const documents = request.body?.documents;
    if (!Array.isArray(documents) || documents.length === 0 || documents.length > MAX_BATCH_SIZE) {
      throw new HttpError(400, `documents must contain 1 to ${MAX_BATCH_SIZE} records`);
    }

    const syncAt = clock();
    const operations = documents.map((document) => {
      if (!document || typeof document !== "object" || Array.isArray(document)) {
        throw new HttpError(400, "Each document must be a JSON object");
      }
      if (typeof document._id !== "string" || !document._id.startsWith(`${collection}:`) || document._id.length > 512) {
        throw new HttpError(400, `Each _id must start with "${collection}:"`);
      }

      const stored = { ...document, syncAt };
      const binaryField = collection === "app_branding" ? "logo_bytes" : "bytes";
      if (BINARY_COLLECTIONS.has(collection) && typeof stored[binaryField] === "string") {
        if (!isBase64(stored[binaryField])) {
          throw new HttpError(400, `${collection}.${binaryField} must be valid base64`);
        }
        try {
          stored[binaryField] = new Binary(Buffer.from(stored[binaryField], "base64"));
        } catch {
          throw new HttpError(400, `${collection}.${binaryField} must be valid base64`);
        }
      }
      return {
        replaceOne: {
          filter: { _id: stored._id },
          replacement: stored,
          upsert: true,
        },
      };
    });

    const result = await database.collection(collection).bulkWrite(operations, { ordered: false });
    response.json({
      serverTime: syncAt,
      matchedCount: result.matchedCount,
      modifiedCount: result.modifiedCount,
      upsertedCount: result.upsertedCount,
    });
  }));

  app.use((_request, response) => {
    response.status(404).json({ error: "Not found" });
  });

  app.use((error, _request, response, _next) => {
    if (error instanceof HttpError) {
      response.status(error.status).json({ error: error.message });
      return;
    }
    if (error?.type === "entity.too.large") {
      response.status(413).json({ error: "Request body is too large" });
      return;
    }
    if (error instanceof SyntaxError && "body" in error) {
      response.status(400).json({ error: "Request body must be valid JSON" });
      return;
    }
    console.error("Sync API request failed", error);
    response.status(500).json({ error: "Sync request failed" });
  });

  return app;
}

function parseSmsRequest(body) {
  const rawRecipients = body?.recipients;
  if (!Array.isArray(rawRecipients) || rawRecipients.length < 1 || rawRecipients.length > 100) {
    throw new HttpError(400, "recipients must contain 1 to 100 phone numbers");
  }

  if (typeof body.message !== "string" || !body.message.trim() || body.message.length > 2_000) {
    throw new HttpError(400, "message must contain 1 to 2000 characters");
  }

  const recipients = [...new Set(rawRecipients.map(normalizeNigerianPhone))];
  if (recipients.length === 0) throw new HttpError(400, "At least one valid recipient is required");
  return { recipients, message: body.message.trim() };
}

function parseAppBranding(body) {
  const stringField = (name) => {
    if (typeof body?.[name] !== "string") throw new HttpError(400, `${name} must be a string`);
    return body[name].trim();
  };
  const updatedAt = body?.updatedAt;
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    throw new HttpError(400, "updatedAt must be a non-negative integer");
  }
  const logoBase64 = body?.logoBase64;
  if (logoBase64 !== "" && typeof logoBase64 !== "string") {
    throw new HttpError(400, "logoBase64 must be a base64 string");
  }
  if (logoBase64 && !isBase64(logoBase64)) {
    throw new HttpError(400, "logoBase64 must be valid base64");
  }
  return {
    companyName: stringField("companyName"),
    appName: stringField("appName"),
    motto: stringField("motto"),
    address: stringField("address"),
    phone1: stringField("phone1"),
    phone2: stringField("phone2"),
    logoBase64: logoBase64 || "",
    updatedAt,
  };
}

function appBrandingResponse(row) {
  const logo = row?.logoBytes ?? row?.logo_bytes;
  const logoBytes = logo?.value ? logo.value() : logo?.buffer ?? logo;
  return {
    companyName: row?.companyName ?? row?.company_name ?? "",
    appName: row?.appName ?? row?.app_name ?? "",
    motto: row?.motto ?? "",
    address: row?.address ?? "",
    phone1: row?.phone1 ?? "",
    phone2: row?.phone2 ?? "",
    logoBase64: logoBytes ? Buffer.from(logoBytes).toString("base64") : "",
    updatedAt: Number(row?.updatedAt ?? row?.updated_at ?? 0),
  };
}

function normalizeNigerianPhone(value) {
  if (typeof value !== "string") {
    throw new HttpError(400, "Each recipient must be a Nigerian phone number");
  }
  const digits = value.replace(/\D/g, "");
  if (/^0\d{10}$/.test(digits)) return `234${digits.slice(1)}`;
  if (/^234\d{10}$/.test(digits)) return digits;
  throw new HttpError(400, "Recipients must use a valid Nigerian local or international phone number");
}

function parsePageQuery(request) {
  const collection = parseCollection(request.params.collection);
  const since = parseTimestamp(request.query.since, "since");
  const afterSyncAt = request.query.afterSyncAt === undefined
    ? undefined
    : parseTimestamp(request.query.afterSyncAt, "afterSyncAt");
  const afterId = request.query.afterId;
  if ((afterSyncAt === undefined) !== (afterId === undefined)) {
    throw new HttpError(400, "afterSyncAt and afterId must be supplied together");
  }
  if (afterId !== undefined && (typeof afterId !== "string" || !afterId.startsWith(`${collection}:`))) {
    throw new HttpError(400, "Invalid afterId cursor");
  }

  const requestedLimit = request.query.limit === undefined
    ? MAX_PAGE_SIZE
    : parseTimestamp(request.query.limit, "limit");
  if (requestedLimit < 1) {
    throw new HttpError(400, "limit must be at least 1");
  }

  return {
    collection,
    since,
    afterSyncAt,
    afterId,
    limit: Math.min(requestedLimit, MAX_PAGE_SIZE),
  };
}

function parseTimestamp(value, name) {
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new HttpError(400, `${name} must be a non-negative integer`);
  }
  return parsed;
}

function parseCollection(value) {
  if (!COLLECTIONS.includes(value)) {
    throw new HttpError(404, "Unknown sync collection");
  }
  return value;
}

function toApiDocument(document, collection) {
  const apiDocument = { ...document };
  const binaryField = collection === "app_branding" ? "logo_bytes" : "bytes";
  if (BINARY_COLLECTIONS.has(collection) && apiDocument[binaryField] !== undefined) {
    const bytes = apiDocument[binaryField] instanceof Binary
      ? apiDocument[binaryField].value()
      : apiDocument[binaryField];
    if (Buffer.isBuffer(bytes)) {
      apiDocument[binaryField] = bytes.toString("base64");
    }
  }
  return apiDocument;
}

function equalSecret(supplied, expected) {
  const suppliedHash = crypto.createHash("sha256").update(supplied).digest();
  const expectedHash = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(suppliedHash, expectedHash);
}

function isBase64(value) {
  return value.length % 4 === 0 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value);
}

function asyncRoute(handler) {
  return (request, response, next) => {
    Promise.resolve(handler(request, response, next)).catch(next);
  };
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

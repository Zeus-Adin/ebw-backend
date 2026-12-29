import "dotenv/config";
import { MongoClient } from "mongodb";
import { createApp } from "./app.js";
import { termiiConfigFromEnv } from "./termii.js";

const mongoUri = process.env.MONGO_URI;
const databaseName = process.env.MONGO_DATABASE;
const apiKey = process.env.SYNC_API_KEY;
const port = Number(process.env.PORT ?? 3000);
const termiiConfig = termiiConfigFromEnv();

if (!mongoUri || !databaseName || !apiKey || apiKey.length < 32) {
  throw new Error("Set MONGO_URI, MONGO_DATABASE, and a 32+ character SYNC_API_KEY");
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be a valid TCP port");
}

const client = new MongoClient(mongoUri, {
  appName: "EmpireLoanSyncAPI",
  serverSelectionTimeoutMS: 10_000,
});

async function start() {
  try {
    await client.connect();
  } catch (error) {
    const authenticationFailed = error?.code === 8000 ||
      (error?.codeName === "AtlasError" && /auth/i.test(error?.message ?? ""));
    if (authenticationFailed) {
      console.error("MongoDB authentication failed. Check the Atlas Database Access username, password, and authentication database in backend/.env.");
    } else {
      console.error("MongoDB connection failed. Check MONGO_URI, DNS/network access, and the Atlas IP access list.");
    }
    if (error?.code !== undefined) console.error(`MongoDB error code: ${error.code}`);
    await client.close().catch(() => {});
    process.exitCode = 1;
    return;
  }

  const database = client.db(databaseName);
  const server = createApp({ database, apiKey, termiiConfig }).listen(port, "0.0.0.0", () => {
    console.log(`Sync API listening on port ${port}`);
  });

  async function shutdown() {
    server.close(async () => {
      await client.close();
      process.exit(0);
    });
  }

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

await start();

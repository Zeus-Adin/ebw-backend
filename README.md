# Empire MongoDB Sync API

This Node.js service is the only component that connects to MongoDB. Android clients send sync requests over HTTPS; the Atlas URI and database name stay in the backend environment.

## Configure and run

Requires Node.js 22.12 or newer. Copy `.env.example` to `.env`, then set:

- `MONGO_URI`: the Atlas connection URI. Percent-encode special characters in the username or password.
- `MONGO_DATABASE`: the database name, for example `empire`.
- `SYNC_API_KEY`: a private random secret of at least 32 characters.
- `PORT`: optional; defaults to `3000`.

Generate a key with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Install and run:

```powershell
npm ci
npm test
npm start
```

Never commit `.env` or paste MongoDB credentials into the Android app. Give the Atlas database user only the required read/write permissions for the configured database. Allow network access from the backend host in Atlas, not from every phone.

If startup reports `MongoDB authentication failed`, verify that the username and password belong to an Atlas **Database Access** user (not your Atlas website account), reset that user's password if needed, and replace the URI in `.env`. Percent-encode reserved characters in credentials. Treat any password shared in chat or source control as compromised and rotate it before use.

## Android settings

In the app, configure the deployed backend's **HTTPS URL** and the same `SYNC_API_KEY`. The app encrypts the key at rest using Android Keystore. Do not expose this service over plain HTTP on the public internet.

For container platforms, build using the included `Dockerfile` and set the environment variables in the platform's secret manager. Put TLS in front of the service using the platform's HTTPS ingress/reverse proxy.

## API

- `GET /health` checks that the process is responding.
- `GET /v1/sync/:collection?since=<milliseconds>&limit=<count>[&afterSyncAt=<milliseconds>&afterId=<id>]` fetches a page of records newer than the client's last successful sync.
- `POST /v1/sync/:collection` accepts `{ "documents": [...] }` and upserts records. The server stamps `syncAt`; clients cannot choose the timestamp.
- `POST /v1/sync/flush` accepts `{ "confirmation": "DELETE_SYNCED_DATA" }` and permanently deletes documents from the sync collections, except `users` and `media_blobs` under `media/system/` or `branding/`. Login accounts and company branding assets remain. This action is called only after an administrator confirms a flush in a client.

All `/v1` requests require `Authorization: Bearer <SYNC_API_KEY>`. Only the app's sync collections are accepted. Binary `media_blobs.bytes` values travel as base64 JSON and are stored as MongoDB binary data.

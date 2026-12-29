# Empire MongoDB Sync API

This Node.js service is the only component that connects to MongoDB. Android clients send sync requests over HTTPS; the Atlas URI and database name stay in the backend environment.

## Configure and run

Requires Node.js 22.12 or newer. Copy `.env.example` to `.env`, then set:

- `MONGO_URI`: the Atlas connection URI. Percent-encode special characters in the username or password.
- `MONGO_DATABASE`: the database name, for example `empire`.
- `SYNC_API_KEY`: a private random secret of at least 32 characters.
- `PORT`: optional; defaults to `3000`.
- `TERMII_BASE_URL`, `TERMII_API_KEY`, and `TERMII_SENDER_ID`: optional; configure all three to send bulk SMS through Termii. The base URL is the account-specific HTTPS origin from the Termii dashboard.
- `TERMII_CHANNEL`: optional; defaults to `dnd` when Termii is configured. Termii must enable the DND route for the account.

If Termii settings are omitted, EBW opens the device's SMS composer instead. Keep the Termii key only in the backend `.env`; it is never returned by the API or stored in the Android app. The backend accepts up to 100 Nigerian recipients per message request.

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
- `POST /v1/sync/flush` accepts `{ "confirmation": "DELETE_SYNCED_DATA" }` and permanently deletes documents from every sync collection except `users` and system/branding paths in `media_blobs`. Login accounts and system/company branding assets remain. This action is called only after an administrator confirms a flush in a client.
- `GET /v1/sms/status` reports whether Termii is configured without exposing credentials.
- `POST /v1/sms/send` accepts `{ "recipients": ["08030000001"], "message": "..." }`, normalizes Nigerian local-format phone numbers, and submits the message using the configured Termii sender ID and channel.

All `/v1` requests require `Authorization: Bearer <SYNC_API_KEY>`. Only the app's sync collections are accepted. Binary `media_blobs.bytes` values travel as base64 JSON and are stored as MongoDB binary data.

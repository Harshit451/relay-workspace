# Relay Workspace

Relay Workspace is a real-time team chat application with workspace invitations and membership management, public channels, private groups and direct conversations, message history and search, reactions, replies, notifications, and protected attachments.

## Architecture

- **Frontend:** React and Vite, with separate HTTP and Socket.IO clients.
- **Backend:** Node.js and Express, with JWT-authenticated HTTP routes and Socket.IO for real-time delivery.
- **Database:** MongoDB Atlas and Mongoose. A transaction-capable replica set supports invitation acceptance, membership changes, and message and attachment operations that span records.
- **Attachment storage:** Cloudinary stores authenticated assets. Relay authorizes each download and streams the original through a short-lived signed provider request.

The root package and lockfile cover both applications. The frontend is in `client/`, the API and worker in `server/src/`, and the integration and browser checks in `tests/`.

## Local setup

1. Use **Node.js 24.24.0** and run `npm ci --include=dev` at the repository root.
2. Create a development database on a MongoDB replica set or Atlas. Allow the backend machine to connect.
3. Copy `.env.example` to `.env` and `client/.env.example` to `client/.env`. Set a development database URI and a private signing secret. Keep real environment files out of version control.
4. Run `npm run dev` and open `http://localhost:5173`. The API defaults to port `4000`.

| Root command | Purpose |
| --- | --- |
| `npm run dev` | Start Vite and the watch-mode API. |
| `npm run start` | Start the API and Socket.IO server. |
| `npm run build` | Build the frontend into `client/dist`. |

| Environment variable | Where | Purpose |
| --- | --- | --- |
| `MONGODB_URI` | Backend | Required URI for a transaction-capable MongoDB deployment. |
| `MONGODB_DB_NAME` | Backend | Database name. Defaults to `relay_workspace`. |
| `JWT_SECRET` | Backend | Required private signing secret. |
| `PORT` | Backend | Defaults to `4000` locally. Render supplies its service port. |
| `CLIENT_ORIGIN` | Backend | Allowed browser origins for HTTP and Socket.IO. Use the exact static-site origin in production. |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Backend | Required together to enable uploads. The API can start with these unset. The key needs authenticated upload and signed delivery, reservation-tag discovery, and immutable-ID lookup and deletion. |
| `VITE_API_URL` | Frontend | Public API origin compiled into the build for both HTTP and Socket.IO. Use `http://localhost:4000` locally. |

The root backend launch reads the root `.env`, with `server/.env` as a fallback. Keep Vite variables limited to public configuration.

## Authentication and access

Passwords are hashed with **bcryptjs** at cost 12. HTTP uses bearer JWTs, and Socket.IO authenticates its handshake. The workspace roster grants workspace access. Private groups and direct conversations also require conversation membership. The server checks authorization for protected HTTP and Socket.IO operations.

A new signup gets a private workspace unless it accepts an eligible invitation. Invitation acceptance updates the invitation, roster and user membership together. The membership lifecycle supports leave requests and decisions, owner-managed removal, and owner-authorized rejoining. Removal updates affected conversation membership and access.

Clients use Socket.IO events `conversation:join`, `conversation:leave`, `message:send`, `message:typing` and `message:read`. The server delivers updates to authorized audiences.

## Data and attachment recovery

| MongoDB collection | Purpose and consequential indexes |
| --- | --- |
| `users` | Accounts and workspace membership mirrors. Unique email, sparse unique legacy invite code, and workspace lookups. |
| `workspaces` | Rosters, roles and rejoin restrictions. Unique invite code and roster lookup. |
| `channels` | Public channels, groups and direct conversations. Workspace lookup and member/activity lookup. |
| `invites` | Email invitations, acceptance and revocation. |
| `messages` | Conversation history and attachment references. History index, partial unique client-message index, and attachment public-ID and Upload-ID indexes. |
| `notifications` | In-app notices with a recipient lookup and source-based authorization. |
| `uploads` | Pending and attached upload metadata, indexed by owner and public ID. |
| `membershipdecisions` | Leave, removal and reauthorization records. A partial unique index permits one pending leave request per workspace and member. |
| `attachment_cleanup_jobs` | Reservations, cleanup jobs and account cooldowns. Partial unique provider-identity and reservation-tag indexes, plus due-work and lease-expiry indexes. |

New attachments use authenticated provider delivery. Pending content is restricted to its upload owner, and attached content requires current conversation access. Relay persists a reservation before uploading, then finalizes the reservation and creates the Upload in one transaction. Pending upload removal and message soft deletion persist cleanup intent in the same transaction as the application change.

The cleanup worker recovers interrupted work through reservation tags and durable leases. It verifies immutable provider identity and checks live Upload and Message references before deleting an asset. Uncertain historical provenance and exhausted retries can require operator review. Jobs and provider cooldowns survive application restarts.

Transactions have eight seconds for work and for starting commit attempts or retries. An already-sent majority commit can settle after that budget. Server selection, connection establishment, pool checkout, and socket inactivity each have an eight-second limit. Driver-internal commit retries are disabled. Relay can retry the same commit up to twice while budget remains, and shutdown waits for tracked transactions to settle. If Relay returns `TRANSACTION_OUTCOME_UNKNOWN`, reload the affected workspace, membership history, or message before retrying. For an uncertain upload, check the owner-scoped upload and its durable reservation before sending the file again. A timeout alone does not establish rollback.

## Render deployment

Use the repository root for both services and set `NODE_VERSION=24.24.0`.

| | Backend web service | Frontend static site |
| --- | --- | --- |
| Build | `npm ci` | `npm ci --include=dev && npm run build` |
| Start or publish | `npm run start` | Publish `client/dist` |
| Service configuration | Set the backend variables above and authorize its network access to Atlas. | Set `VITE_API_URL` to the final backend HTTPS origin. |

The backend connects to MongoDB, initializes required models and indexes, and resets transient user presence before listening. `GET /api/health` returns a database connection flag. Release verification checks `database: true` because the endpoint can return HTTP 200 when `database` is false. Verify transactions and the worker separately.

A Free backend can sleep after inactivity. The first request may wait for a cold start, and attachment cleanup pauses while the process is asleep. Pending work can resume after wake or restart. The current setup uses one Socket.IO backend instance.

**Release status:** The upgrade has been verified locally and in an isolated Windows recovery rehearsal. Production cutover is pending. The rehearsal verified nine collections and 34 indexes for the tested baseline and upgrade.

## Testing and verification

Run `node --test` from the root for backend integration checks. The harness starts a local MongoDB process. Set `RELAY_TEST_MONGOD` if its binary is outside your PATH.

For the browser checks, use Chrome and set `RELAY_TEST_CHROME` if needed. Build with `VITE_API_URL` empty or unset, including in `client/.env`, so the browser connects to the local test harness serving `client/dist`.

```sh
npm run build
node tests/membership.browser.mjs
```

Accepted release evidence includes 128 backend integration checks, including 60 focused attachment and shutdown checks, and 26 browser checks. Isolated provider testing covered seven formats and interrupted-upload recovery. A separate PDF and DOCX canary verified the intended production Cloudinary credential. The Windows rehearsal verified a clean pinned-runtime build, encrypted backup and independent restore, startup indexes, a transaction-backed signup and cleanup recovery after restart.

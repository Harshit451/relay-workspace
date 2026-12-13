# Relay team chat

Relay is a real-time team chat built with React, Vite, Express, Socket.IO, MongoDB, and Cloudinary. Each account belongs to a workspace; new signups get a private workspace unless they use an email with a pending invitation. Root npm scripts use concurrently, with dedicated manifests in `client/` and `server/`.


The root scripts stay compatible with Render and local development:

```sh
npm install
npm run dev       # client on :5173 and API/socket server on :4000
npm run build     # writes client/dist
npm start         # starts the API/socket server
```

## Local setup

1. Use Node.js 20.19 or newer and run `npm install` at the repository root.
2. Create a MongoDB Atlas database, add a database user, and permit your current IP in Atlas Network Access. Copy the Atlas driver URI.
3. Copy the root `.env.example` to `.env` and fill in `MONGODB_URI`, `MONGODB_DB_NAME`, `JWT_SECRET`, and `CLIENT_ORIGIN`. Keep `.env` private.
4. Copy `client/.env.example` to `client/.env`. Leave `VITE_API_URL=http://localhost:4000` for local development.
5. Add Cloudinary credentials to `.env` if you want file attachments.
6. Run `npm run dev` from the root and open `http://localhost:5173`.

Run `npm run server` from the root to use the root `.env` with the API alone. Root launches also read `server/.env` as a fallback. The watch command `npm run dev --prefix server` runs from `server/` and reads `server/.env` or inherited environment variables. Run `npm run dev --prefix client` for Vite alone.

For a teammate to join an existing workspace, invite their email and have them sign up or sign in with that same email.

On the next server startup, accounts and conversations from before workspace isolation are assigned to a shared legacy workspace. Their messages are retained. New signups are separate unless they accept an invitation.

Root `.env.example` and `client/.env.example` configure different parts of the app: server secrets and database settings belong in root `.env`; the Vite API URL belongs in `client/.env`. Never commit either real `.env` file.

## Included functionality

- Signup, login, JWT protected API routes, and password hashing
- MongoDB models for users, conversations, messages, notifications, invites, and uploads
- Public channels, direct conversations, and groups with member/admin controls
- Socket.IO message delivery, typing events, presence, read receipts, and reconnect behavior
- Cursor based history, search, unread counts, replies, editing, deletion, reactions, and pinning
- Duplicate-safe optimistic message retries
- Cloudinary uploads and attachment previews
- Persistent in-app notifications for offline messages and email mentions

## GitHub

Create an empty GitHub repository and from this project root run:

```sh
git add .
git status --short
git commit -m "Relay Chat workspace"
git branch -M main
git remote add origin https://github.com/<your-user>/<your-repository>.git
git push -u origin main
```

Confirm `.env`, `client/.env`, and `server/.env` are ignored before committing. If a secret was ever committed, remove it from repository history and rotate it.

## Render deployment

### Backend Web Service

- Root directory: repository root
- Build command: `npm ci`
- Start command: `npm start`
- Environment: `MONGODB_URI`, `MONGODB_DB_NAME`, `JWT_SECRET`, `CLIENT_ORIGIN`, and optional Cloudinary credentials
- Add the backend service's permitted outbound IP addresses to the Atlas IP access list.

### Frontend Static Site

- Root directory: repository root
- Build command: `npm ci && npm run build`
- Publish directory: `client/dist`
- Environment variable: `VITE_API_URL=https://<your-backend-service>.onrender.com`

Set `CLIENT_ORIGIN` on the backend to the exact deployed frontend origin, then redeploy. Verify `/api/health`, sign in, and test live messages using two browser sessions. The free Render web service may sleep after inactivity. This implementation currently expects one backend instance; multiple instances need a Socket.IO Redis adapter and suitable load-balancer session handling.

## Project structure

Install dependencies at the repository root. The single `package-lock.json` covers the root manifest, which includes both apps' dependencies and `concurrently` for local development. Vite may create caches in `client/node_modules/` even with a root-only install.

| Path | Purpose |
| --- | --- |
| `client/index.html` | Loads `client/src/main.jsx`, which mounts `App.jsx`. |
| `client/src/` | React components and modals, API and socket services, membership and workspace session helpers, formatting and styles. |
| `client/vite.config.js` | Sets the client root, development proxies and build output in `client/dist/`. |
| `server/src/index.js` | Starts the Express and Socket.IO server. |
| `server/src/` | Configuration, controllers, middleware, Mongoose models, routes, socket handlers and utilities for startup, membership, notifications and attachments. |
| `tests/` | Node test suites, the membership browser runner and shared helpers in `tests/helpers/`. |

### Local checks

Run `node --test` from the root for the automated suites. The harness starts a local `mongod`. Set `RELAY_TEST_MONGOD` if the executable is outside your PATH.

For browser checks, use Chrome and a Node runtime with global `WebSocket` support. Set `RELAY_TEST_CHROME` to override the Chrome path. Build with `VITE_API_URL` empty or unset (including in `client/.env`) so the browser connects to the local test harness serving `client/dist/`.

```sh
npm run build
node tests/membership.browser.mjs
```

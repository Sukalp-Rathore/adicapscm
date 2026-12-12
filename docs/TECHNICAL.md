# Aditya Supply Management — Technical Guide

## 1. Purpose and scope

This document describes the current MVP implementation: its runtime components, authentication and authorization, HTTP routing, database ownership, RabbitMQ events, request paths, and local Docker setup.

The local stack is containerized. Auth uses `auth_db`; the Supply and Gate services share `supply_db` for all purchase-order, batch, and gate-decision data. The services remain separate deployable APIs and own distinct tables within the shared supply database.

## 2. Component architecture

```text
Browser
  │ HTTP, same origin :8080
  ▼
Web container (Nginx serves static app)
  │ /auth/*, /users*, /api/*
  ▼
Dedicated API Gateway :3000
  ├── /auth/*, /users* ──────────────────► Auth service :3001 ──► auth_db
  ├── /api/gate/* ───────────────────────► Gate service :3003 ───┐
  └── /api/* ────────────────────────────► Supply service :3002 ─┴─► supply_db
                                                 │ ▲
Auth service ── user.created ──► RabbitMQ ──────┤ │
Gate service ── gate.decision.recorded ─────────┘ │
Supply service ── internal HTTP batch reads ──────┘

PostgreSQL container: auth_db and supply_db
Redis: short-lived admin user-list cache in Auth
```

### Components

| Component | Responsibility |
|---|---|
| `apps/web` | React/Vite user interface for admins, suppliers, and gate users. |
| Web Nginx | Serves the built React app and forwards API paths to the API Gateway. |
| `services/gateway` | Dedicated HTTP reverse proxy/router for Auth, Supply, and Gate APIs. It preserves request paths and authorization headers; services still enforce authentication and RBAC. |
| `services/auth` | Login, password verification, JWT issuance, admin user management, and publishing account events. |
| `services/supply` | Purchase orders, supplier batch reservations, barcode lookup, dispatch, and batch/PO state. |
| `services/gate` | Gate-user authorization, batch lookup via Supply's HTTP API, decision record/outbox, and publishing inspection decisions. |
| PostgreSQL | Durable source of truth: `auth_db` for Auth, and shared `supply_db` for Supply and Gate data. |
| RabbitMQ | Durable asynchronous transport for auth user events to Supply and gate decisions to Supply. |
| Redis | Caches the Auth admin user-list response with a short TTL and version-based invalidation. |

The APIs and gateway are stateless with respect to user sessions and can have multiple instances. The current Compose setup runs one instance of each service. The Kubernetes manifests are deployment examples, not a fully provisioned production installation.

## 3. HTTP routing and API gateway

The browser calls same-origin paths. Nginx in the web container forwards API paths to the dedicated API Gateway, which routes them over the internal Compose network:

| Browser path | Nginx upstream | Service route |
|---|---|---|
| `/auth/*` | `gateway:3000` → `auth:3001` | Auth routes, including `POST /auth/login` |
| `/users*` | `gateway:3000` → `auth:3001` | Admin user-management routes |
| `/api/gate/*` | `gateway:3000` → `gate:3003` | Gate inspection routes |
| Other `/api/*` | `gateway:3000` → `supply:3002` | Supply routes |
| Other paths | Local static files | React single-page app fallback |

For example, the browser sends `POST http://localhost:8080/auth/login`; Nginx forwards it to the API Gateway, which routes it to auth. A purchase-order request to `http://localhost:8080/api/orders` is routed by the gateway to supply. The gateway matches the more-specific `/api/gate` prefix before the general `/api` prefix.

The API Gateway publishes host port `3000` for health checks and direct API testing. Auth, Supply, and Gate are not published to host ports; they are reachable on the Compose network through the gateway.

The gateway and Nginx are routing layers, not authorization boundaries. Auth, Supply, and Gate independently verify JWTs and enforce role checks. The proxies forward the `Authorization` header unchanged.

### Redis cache behavior

Auth uses Redis cache-aside for `GET /users`, after verifying the caller's admin JWT:

1. Auth reads the current cache generation and looks up the corresponding admin user-list key.
2. On a hit, Auth returns the cached sanitized user rows.
3. On a miss, Auth queries `auth_db.users`, then caches the result for at most 60 seconds if the cache generation has not changed while the query ran.
4. After a successful account creation transaction, Auth increments the cache generation. Subsequent reads use a new key, making the previous list immediately unreachable; old keys expire by TTL.
5. If Redis is unavailable or an operation fails, Auth logs the cache error and serves the request from PostgreSQL. Cache failure does not block user creation or listing.

The cache contains no password hashes. It is shared by Auth instances through Redis, while cache key scope is explicitly admin-only. PO availability, reservations, batch status, gate queues, barcode lookups, and decisions bypass Redis because stale operational state could permit incorrect quantities or decisions.

### Current HTTP endpoints

Application API routes below are available through the web gateway. Gateway health is available directly on port 3000 and is not routed by web Nginx. Routes under `/api` require a valid bearer token unless noted.

| Method and path | Access | Purpose |
|---|---|---|
| `GET /health` | Public | API Gateway health. Direct local URL: `http://localhost:3000/health`. |
| `POST /auth/login` | Public | Verify email/password and issue a JWT. |
| `GET /users` | Admin | List user accounts without password hashes. |
| `POST /users` | Admin | Create a supplier or gate account. |
| `GET /api/orders` | Admin, supplier | List orders. Suppliers only receive their own orders. |
| `POST /api/orders` | Admin | Create an order assigned to an active, synced supplier. |
| `GET /api/batches` | Admin, supplier, gate | List batches. Suppliers only receive their own batches; gate users receive batches for the gate queue/history. |
| `POST /api/batches` | Supplier | Reserve quantity against one of the supplier's open orders and create a barcode-backed batch. |
| `POST /api/batches/:id/dispatch` | Supplier, owner only | Dispatch a prepared batch. |
| `GET /api/gate/batches` | Gate | Gate service forwards the request to Supply for the gate queue. |
| `GET /api/gate/batches/barcode/:barcode` | Gate | Gate service retrieves batch details from Supply. |
| `POST /api/gate/batches/:id/decision` | Gate | Record a gate decision and publish it asynchronously to Supply. Returns `202 Accepted`. |

Auth, Supply, and Gate also expose `/health` internally for container/Kubernetes probes; their ports are not published to the host in Compose.

### Common request and response behavior

- Protected API requests include a signed JWT in the `Authorization` header.
- JSON request bodies are limited to 32 KB.
- Invalid/missing credentials return `401`; valid credentials without the required role return `403`.
- Validation failures generally return `400`; missing or conflicting workflow records return `404` or `409`.
- Successful creation returns `201`; accepted asynchronous gate decisions return `202`; successful reads/updates return `200`.
- The React app surfaces API error messages to the signed-in user.

Important request fields:

- Login: `{ "email": "...", "password": "..." }`
- Create user: `{ "name": "...", "email": "...", "password": "...", "role": "supplier" | "gate" }`
- Create PO: `{ "supplierId": "<user UUID>", "itemName": "...", "quantity": 100 }`
- Create batch: `{ "poId": "<PO UUID>", "quantity": 25 }`
- Gate decision: `{ "decision": "approved", "barcode": "<batch barcode>" }`, or `{ "decision": "rejected", "reason": "...", "barcode": "<batch barcode>" }`

## 4. JWT authentication and RBAC

### Login and token issuance

1. The browser sends the login form to `POST /auth/login`.
2. Auth normalizes the email to lowercase and finds an active account in `auth_db.users`.
3. The submitted password is checked against the stored bcrypt hash. Passwords are never stored or returned in plaintext.
4. On success, auth signs a JWT with the configured shared `JWT_SECRET`.
5. The token contains the user's UUID as `sub`, plus `role` and `name`, and expires after eight hours.
6. The browser stores the returned session (including the JWT) in local storage and sends its token in the `Authorization` header for protected API requests.

### API authorization

- Auth verifies JWT signature and expiry on admin-only user-management routes and performs its user-list cache lookup only after that authorization.
- Supply verifies JWT signature and expiry on `/api/*`, then checks role and, where required, record ownership.
- Gate verifies JWT signature and expiry on `/api/gate/*`; it permits gate-role access for inspection and decision routes.
- Roles are `admin`, `supplier`, and `gate`.
- Admin creates supplier and gate accounts. The initial admin is seeded from environment variables at auth startup if that email is not already present.
- Suppliers can access only their own purchase orders and batches; dispatch updates check that the batch belongs to the token subject.
- Gate users look up barcodes through Gate, which calls Supply using the user's bearer token. They can submit one decision only for a dispatched batch.
- Admin role is allowed to list all orders/batches in Supply, but gate routes are limited to the gate role.

All three APIs must use the same strong `JWT_SECRET`; otherwise, tokens issued by auth will fail verification. The secret is configured through the environment and should not be committed to source control.

### Current security boundaries

The current MVP does not use refresh tokens, token revocation, per-account session invalidation, MFA, or a permission database. The browser stores the JWT in local storage, so production UI security must include strong XSS defenses. Supply trusts the signed role claim until JWT expiry; account changes in auth do not instantly invalidate an already-issued token. Production deployments should use HTTPS, strong secret management/rotation, rate limiting, audit logging, and a deliberate token-revocation strategy.

### Login throughput and scaling

The login path performs one indexed user lookup in `auth_db`, verifies the password with bcrypt, then signs a JWT. Password verification must not be bypassed or cached as a performance shortcut. Auth now uses native `bcrypt` (existing bcrypt hashes remain compatible) so the CPU-intensive work runs through Node's native worker pool instead of the JavaScript implementation. This can improve per-process concurrency, but bcrypt still consumes significant CPU for every valid password check.

The auth process exposes these tuning values:

| Environment variable | Default | What it controls |
|---|---:|---|
| `AUTH_UV_THREADPOOL_SIZE` | `4` | Node native worker-pool size used by bcrypt and other libuv tasks. Tune with CPU and latency measurements; more workers do not create more CPU capacity. |
| `AUTH_DB_POOL_MAX` | `10` | Maximum PostgreSQL connections per auth replica. Keep total replicas × pool size within the database or pooler's connection budget. |
| `AUTH_DB_CONNECTION_TIMEOUT_MS` | `5000` | How long an auth request waits to establish a database connection before failing. |

Compose reads these optional values from `.env`; Kubernetes uses the matching keys in `infra/kubernetes/config.example.yaml`. The example Auth HPA currently scales from 2 to 10 replicas at a 70% CPU target, and its CPU/memory requests and limits are examples—not 100k-RPS capacity settings. Scaling replicas also multiplies potential database connections, so tune Auth, PostgreSQL, and a production connection pooler together.

The requested design target is 100,000 total login requests per second, with 10% successful logins and successful-login p95 latency below 250 ms. This has not been demonstrated. A local smoke sample on 2026-12-02 of 100 successful logins at 10 concurrent requests measured 14.4 total requests/second and 867.6 ms p95 on this development environment; this small run is not a capacity benchmark and must not be extrapolated to production. Reaching the target needs controlled, production-like tests and substantial capacity planning, including edge abuse controls for the 90% failed traffic, Auth CPU, database connection pooling/read capacity, and network load. Run tests only against infrastructure you control, ramp traffic gradually, and monitor Auth CPU/event-loop delay, bcrypt latency, DB pool wait time, PostgreSQL CPU/connections, and p95/p99 response time. Do not infer production capacity from Docker Compose or HPA replica counts.

## 5. Database ownership and schema

The Compose PostgreSQL container hosts two logical databases: `auth_db` and shared `supply_db`. Credentials remain isolated in `auth_db`; procurement and gate operational data live in `supply_db`.

### `auth_db` — auth service ownership

#### `users`

| Column | Type | Meaning |
|---|---|---|
| `id` | UUID primary key | Identity used as the JWT subject and cross-service reference. |
| `name` | text | Display name. |
| `email` | text, unique | Login identifier, normalized to lowercase by the API. |
| `password_hash` | text | bcrypt password hash. |
| `role` | text/check | `admin`, `supplier`, or `gate`. |
| `active` | boolean | Whether login is allowed. |
| `created_at` | timestamptz | Account creation time. |

#### `event_outbox`

Stores account events in the same transaction as the account change. `published_at IS NULL` identifies events waiting to be sent to RabbitMQ.

| Column | Type | Meaning |
|---|---|---|
| `id` | UUID primary key | Event ID, used for consumer de-duplication. |
| `event_type` | text | Currently `user.created`. |
| `payload` | JSONB | Non-secret identity projection: ID, name, role, active state. |
| `created_at` | timestamptz | Event creation time. |
| `published_at` | nullable timestamptz | Set after RabbitMQ confirms publish. |

### `supply_db` — shared Supply and Gate database

Supply and Gate remain separate services but connect to the same logical database. Supply owns the procurement tables; Gate owns its decision and event-outbox tables. Gate continues to use the Supply HTTP API for batch lookups and RabbitMQ to request asynchronous PO/batch status updates; it does not directly update Supply-owned records.

#### `service_users`

A local projection of user identity fields received from auth events. It contains no email or password hash. It is used for supplier validation and display joins; it is not the login system.

#### `processed_events`

Stores consumed RabbitMQ event IDs. The primary key prevents the same event from being applied twice.

#### `purchase_orders`

Contains `id`, unique `po_number`, `supplier_id`, `item_name`, `ordered_qty`, `supplied_qty`, `status`, and `created_at`. `supplier_id` references `service_users.id` within `supply_db`. Quantities are positive/non-negative integers and status is `open` or `complete`.

#### `batches`

Contains `id`, unique `batch_number`, unique `barcode`, `po_id`, `supplier_id`, `quantity`, optional `rejection_reason`, `status`, `created_at`, and `updated_at`. Status is `prepared`, `dispatched`, `approved`, or `rejected`. PO and supplier foreign keys are local to `supply_db`.

Indexes support supplier/status order queries and batch queue/history queries.

#### `gate_decisions`

Stores one decision per batch. It contains an ID, unique batch ID, decision (`approved` or `rejected`), optional rejection reason, deciding user's UUID, and timestamp. It is in `supply_db` alongside batch data; the service stores user IDs without a foreign key to `auth_db`.

#### `event_outbox`

The gate decision and its outbound event are committed together. The publisher marks an event published after RabbitMQ confirms delivery.

### Database initialization

`infra/postgres/init.sql` creates the two logical databases and their schemas when the PostgreSQL data directory is first initialized. The gate schema is installed into `supply_db`. Docker's official PostgreSQL image only runs initialization scripts for a new/empty data volume. Editing initialization SQL does not migrate an already-initialized database; use an explicit migration for existing environments, as described in the local setup section.

## 6. RabbitMQ event flows

Events use separate durable queues. Auth publishes `user.created` so Supply can create a local `service_users` record without querying `auth_db`. Gate publishes `gate.decision.recorded` so Supply can apply decisions without Gate directly updating Supply-owned procurement tables. Gate and Supply share `supply_db`, but retain separate table ownership.

1. Auth inserts the new user and a corresponding `event_outbox` row in one PostgreSQL transaction.
2. A background publisher polls unpublished outbox rows and sends durable messages to the durable queue `scm.user-events`.
3. RabbitMQ publisher confirms are awaited; after confirmation, auth marks that outbox row as published.
4. Supply consumes the queue with manual acknowledgements and bounded prefetch.
5. Supply records the event ID and updates its local user projection in one transaction.
6. Supply acknowledges the message after commit. If processing fails, it requeues the message. Duplicate deliveries are safe because `processed_events.event_id` is unique.

For gate decisions, Gate follows the same transactional-outbox and publisher-confirm pattern to `scm.gate-decisions`. Supply consumes this queue, de-duplicates the event, locks the batch, updates the batch state, and—on approval—increments the PO received quantity in one `supply_db` transaction. Gate returns `202 Accepted` when its decision and outbox record are committed; Supply's state update is eventual and may take a short time to appear.

Example message envelope:

```json
{
  "eventId": "event UUID",
  "type": "user.created",
  "data": {
    "id": "user UUID",
    "name": "Supplier name",
    "role": "supplier",
    "active": true
  }
}
```

Delivery is asynchronous: a newly created supplier can take a short time to appear in supply's projection. If a PO is submitted before the event is consumed, the API returns `409` and the request can be retried. Passwords and email addresses are not included in the event.

## 7. End-to-end request flows

### A. Admin creates a supplier

```text
Browser → Nginx /users → Auth
Auth verifies admin JWT
Auth transaction: insert users row + user.created outbox row → auth_db
Outbox publisher → RabbitMQ scm.user-events
Supply consumer → processed_events + service_users transaction → supply_db
```

The user becomes login-capable immediately after auth commits; PO assignment becomes available after the supply projection is updated.

### B. Admin creates a purchase order

```text
Browser → Nginx /api/orders → Supply
Supply verifies JWT and admin role
Supply checks supplier exists/active in service_users
Supply inserts PO → supply_db
Supply returns PO number and order details
```

### C. Supplier creates and dispatches a batch

1. Supplier logs in through auth and receives a JWT.
2. Browser requests supplier-scoped orders and available quantities from supply.
3. Supplier submits a PO ID and positive whole-number batch quantity.
4. Supply locks the PO row, sums quantities already in `prepared` or `dispatched` batches, verifies remaining capacity, inserts the batch and barcode, and commits.
5. Supplier dispatches the prepared batch; supply changes its state to `dispatched`.

Prepared and dispatched batches reserve PO quantity. Rejected batches no longer reserve quantity, allowing a replacement batch to be created. Reservation and approval transactions protect the PO quantity invariant against concurrent requests. Gate records a decision separately, so a `202` means accepted by Gate; the final batch status is updated asynchronously by Supply.

### D. Gate scans and approves/rejects a batch

1. Gate user signs in and opens the inspection screen.
2. The browser submits the barcode to Gate. Gate validates the JWT and calls Supply's batch lookup endpoint with that same bearer token.
3. Supply returns the batch, PO, item, supplier, quantity, and status to Gate; Gate returns the details to the browser.
4. Gate verifies the batch is dispatched, then stores the decision and outbox event in one transaction on shared `supply_db`. A unique constraint prevents a second decision for that batch.
5. Gate's outbox publisher sends `gate.decision.recorded` to RabbitMQ; the HTTP response is `202 Accepted`.
6. Supply consumes the event, locks the batch, and updates the batch. For approval, Supply increments `purchase_orders.supplied_qty` in the same `supply_db` transaction. The PO becomes `complete` when supplied quantity reaches ordered quantity.
7. For rejection, Supply stores the reason and changes batch state without changing supplied quantity.

## 8. Docker Compose local environment

### Services and host ports

| Compose service | Host port(s) | Purpose |
|---|---:|---|
| `web` | `8080` | UI and same-origin entry point. |
| `gateway` | `3000` | Dedicated API gateway and health endpoint. |
| `postgres` | `5433` → container `5432` | Local database access; host port 5433 avoids common local PostgreSQL conflicts. |
| `rabbitmq` | `5672`, `15672` | AMQP and RabbitMQ management UI. |
| `redis` | `6379` | Auth user-list cache. |

Within Compose, services use DNS names such as `postgres`, `rabbitmq`, `redis`, `auth`, `supply`, `gate`, and `gateway` and their container ports. Auth connects to `auth_db`; both Supply and Gate connect to `supply_db`. The individual APIs are not published to host ports; the gateway is the API entry point.

### Start and operate

From the project root:

```bash
cp .env.example .env
# Edit .env locally. Use unique strong passwords/secrets; do not commit it.
docker compose up -d --build
docker compose ps
docker compose logs -f auth supply gate
```

Open `http://localhost:8080`. The initial admin credentials are the `ADMIN_EMAIL` and `ADMIN_PASSWORD` values in `.env`. RabbitMQ management is at `http://localhost:15672`, user `scm`, password `RABBITMQ_PASSWORD`.

```bash
curl http://localhost:3000/health
docker compose down
```

`docker compose down` stops containers but preserves named volumes. Removing the PostgreSQL volume permanently deletes local database data; only do so when a full local reset is intended. Docker Compose is the local runtime for all infrastructure and application services; host-installed PostgreSQL/RabbitMQ are not required.

#### Existing local volume upgrade: merging `gate_db` into `supply_db`

Fresh databases now create only `auth_db` and `supply_db`, with the gate tables installed in `supply_db`. If an existing volume already has a separate `gate_db`, migrate its decision history and outbox before restarting Gate with the new shared connection string. Back up the PostgreSQL volume first, and do not remove it.

Stop Gate so it cannot write during the migration. From the project root, create the gate tables in `supply_db`, copy existing Gate rows into them, then restart the stack:

```bash
docker compose stop gate
docker compose exec -T postgres psql --set ON_ERROR_STOP=on -U scm -d supply_db < infra/postgres/gate-schema.sql
docker compose exec -T postgres pg_dump -U scm -d gate_db --data-only --table=gate_decisions --table=event_outbox \
  | docker compose exec -T postgres psql --single-transaction --set ON_ERROR_STOP=on -U scm -d supply_db
docker compose up -d --build
```

Use your configured `POSTGRES_USER` instead of `scm` if different. Run this one-time copy only if the legacy `gate_db` exists and the target `supply_db` does not already contain Gate tables/data. The old `gate_db` is intentionally left in place as a backup; verify the migrated decisions and event publisher before considering its removal. These commands do not remove or recreate any database volume.

## 9. Kubernetes and scale-out notes

`infra/kubernetes/services.yaml` contains the app Deployments, Services, readiness/liveness probes, resource requests/limits, and CPU-based HPAs. `infra/kubernetes/dependencies.yaml` provides single-replica PostgreSQL and RabbitMQ StatefulSets with persistent volumes, plus Redis. The web Service uses NodePort `30080` so a single-node installation can be reached at `http://<node-ip>:30080` without claiming host ports 80 or 443. The supplied single-node app manifest keeps each app at one replica and disables HPA scale-out. Nginx in the web pod forwards application API traffic to the internal gateway, which routes to auth, supply, and gate. For an existing host with occupied ports, verify NodePort `30080` is unused and allow it in the external firewall; do not expose the database, broker, cache, or internal APIs.

Before deploying, provision `auth_db` and the shared Supply/Gate database, RabbitMQ, Redis, DNS/network access, TLS/ingress policy, and secrets; configure `AUTH_DATABASE_URL`, the shared `SUPPLY_DATABASE_URL` (used by both Supply and Gate), RabbitMQ URL, and Gate's Supply service URL in the Kubernetes Secret. The example database/RabbitMQ Secret entries must be replaced with actual secured values. HPA requires Metrics Server and should be tuned with load-test results.

Redis caches only the admin user list in Auth. Mutable order and batch state is intentionally read from PostgreSQL so quantities and gate decisions do not rely on stale cache entries.

## 10. Current implementation boundaries

- Database setup is an initial SQL script, not a versioned migration system.
- `user.created` and `gate.decision.recorded` are currently published through RabbitMQ; there are no user update/deactivation events or PO/batch lifecycle events.
- Gate decision acceptance and Supply application are asynchronous; the API currently has no decision-status polling endpoint.
- Browser barcode scanning is not implemented with a camera API; code entry and queue selection are supported.
- Only the Auth user-list endpoint is cached; there is no general-purpose gateway cache.
- JWTs expire after eight hours; refresh/revocation is not implemented.
- Kubernetes manifests need environment-specific images, database/broker provisioning, secrets, and production networking before use.

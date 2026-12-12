# Aditya Supply Management

A monorepo MVP for purchase orders, supplier batches, barcode-backed dispatch, and gate receiving.

Project documentation:

- [Technical guide](./docs/TECHNICAL.md) — architecture, request flow, JWT/RBAC, API routes, databases, RabbitMQ, and Docker Compose.
- [Functional guide](./docs/FUNCTIONAL.md) — roles, workflows, statuses, business rules, and current feature boundaries.

## Architecture

- `apps/web`: React/Vite role-based workspace.
- `services/auth`: account login and admin-managed supplier/gate users.
- `services/supply`: purchase orders, batch creation, barcode generation, and dispatch.
- `services/gate`: barcode lookup and gate decisions, publishing decisions to Supply through RabbitMQ.
- `services/gateway`: dedicated HTTP API gateway routing requests to Auth, Supply, and Gate.
- `infra/postgres`: PostgreSQL schema and indexes.
- RabbitMQ carries durable `user.created` events from auth to supply and `gate.decision.recorded` events from Gate to supply. Both publishers use transactional outboxes; consumers deduplicate events.
- `infra/kubernetes`: example service deployments and CPU-based autoscaling.

The system uses two logical PostgreSQL databases: `auth_db` stores credentials and accounts; `supply_db` stores purchase orders, batches, the supplier identity projection, gate decisions, and the gate event outbox. Supply and Gate are separate services but use the same `supply_db`, with each responsible for its own tables. Gate reads batch details from the Supply HTTP API and records decisions in the shared database; RabbitMQ carries the decision event so Supply can update batch and PO state in its own transaction.

The APIs are stateless and can be scaled horizontally. Batch reservation and approval use transactions and row locks to protect quantity invariants. The web Nginx serves the frontend and forwards API traffic to the dedicated API Gateway, which routes to the services. Redis caches the admin user list in Auth for up to 60 seconds; cache versions are incremented after account creation. Auth falls back to PostgreSQL if Redis is unavailable. Mutable procurement and gate data are intentionally read from their owning services to avoid stale quantity or decision state.

## Run locally

1. Start Docker Desktop (the Docker daemon must be running).
2. Copy `.env.example` to `.env` and set unique `POSTGRES_PASSWORD` and `RABBITMQ_PASSWORD`, a strong `JWT_SECRET` (at least 24 characters), and `ADMIN_PASSWORD` (at least 12 characters). Use URL-safe alphanumeric passwords for the database and RabbitMQ values. Compose intentionally refuses to start without them.
3. Run `docker compose up --build`.
4. Open http://localhost:8080 and log in using `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
5. As admin, create supplier and gate accounts, then create purchase orders assigned to suppliers. Allow a moment for the supplier-created event to reach the supply service.
6. As supplier, create a batch, note its barcode, and dispatch it.
7. As gate security, use the barcode or select a queued delivery and approve or reject it.

PostgreSQL is available on host port `5433` (container port `5432`); the logical databases are `auth_db` and `supply_db`. The API Gateway is available at port `3000`; application APIs are routed there through the web app at port `8080`. The individual API services are only exposed on the internal Compose network. Using host port `5433` avoids conflicts with any PostgreSQL already listening on the default port. The app containers connect to PostgreSQL over the Compose network. RabbitMQ's AMQP endpoint is port `5672`, and its local management console is http://localhost:15672 (login `scm` and the `RABBITMQ_PASSWORD` from `.env`). The initial admin is created once when the auth service starts against an empty user table. The password is hashed; account credentials are never returned by the API.

If you already had the application running with a separate `gate_db`, keep your existing database volume and follow the one-time migration instructions in the [technical guide](./docs/TECHNICAL.md#existing-local-volume-upgrade-merging-gate_db-into-supply_db) before restarting the full stack.

## Stop or inspect the local stack

- Stop containers and keep the databases: `docker compose down`
- Follow service logs: `docker compose logs -f gateway auth supply gate`
- Open RabbitMQ management: http://localhost:15672

Local application dependencies (PostgreSQL, RabbitMQ, Redis, APIs, and web app) all run in Docker Compose. No host-installed PostgreSQL or RabbitMQ is required. `npm install` is only needed if you want to run the frontend production build or edit/test Node packages directly on the host.

## Kubernetes

Build and load the five versioned images referenced in `infra/kubernetes/services.yaml`, create the PostgreSQL initialization ConfigMap and application Secret, then apply `infra/kubernetes/dependencies.yaml` and the app resources. The dependency manifest provisions single-replica PostgreSQL and RabbitMQ with persistent volumes and an ephemeral Redis cache. The web Service uses NodePort `30080` and forwards same-origin API paths to the dedicated API Gateway; on a node this is reachable at `http://<node-ip>:30080`. Confirm the port is unused and permitted by the external firewall. The supplied single-node app manifest pins each app to one replica. Replace example connection strings and secrets using your cluster's secret-management integration before production.

For the deployed single-node VPS setup, see the [Kubernetes deployment runbook](./docs/KUBERNETES-DEPLOYMENT.md). It documents the runtime architecture, data persistence, image build/import process, operations, backup cautions, and current HPA limits.

If you have an existing Compose volume with the previous separate `gate_db`, use the non-destructive [migration steps](./docs/TECHNICAL.md#existing-local-volume-upgrade-merging-gate_db-into-supply_db). Do not recreate or remove the volume to apply this database change.

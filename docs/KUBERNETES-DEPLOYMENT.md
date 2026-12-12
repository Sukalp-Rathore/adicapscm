# Kubernetes deployment runbook

This document records the single-node deployment of Adicap SCM on the VPS at
`72.62.72.124`, and explains how the cluster routes traffic, stores data, and
handles scaling. It reflects the deployment configuration in
`infra/kubernetes/`; it is not a high-availability production design.

## Deployment summary

- Host: Ubuntu 22.04.5 LTS, x86_64.
- Kubernetes: k3s `v1.37.2+k3s1`, installed as a single-node cluster.
- Bundled Traefik and ServiceLB were disabled. This avoids claiming the
  existing host ports 80 and 443.
- Existing applications use host ports 80, 443, 8000, and 9000. The SCM app
  does not take over or reconfigure those ports.
- SCM web entry point: NodePort `30080`, URL `http://72.62.72.124:30080`.
- The existing host Nginx and Docker applications are separate from the k3s
  workloads. Kubernetes uses containerd; the application images are built
  with Docker and imported into k3s.
- All SCM workloads are in namespace `adicap-scm`.
- Each stateless application and each dependency has one replica in this
  single-node configuration. PostgreSQL and RabbitMQ use persistent volumes.

Allow inbound TCP port `30080` in the VPS provider firewall only if public
access is required. The URL above uses plain HTTP; use an HTTPS endpoint before
submitting real credentials over the public internet. An SSH tunnel is suitable
for private testing.

## Architecture and request flow

```text
Browser
  │ HTTP :30080 (NodePort)
  ▼
Kubernetes Service/web
  ▼
Pod/web (Nginx serves the React app)
  │ /api/*, /auth/*, /users*
  ▼
Service/gateway :3000
  ├── auth :3001 ──► PostgreSQL auth_db
  ├── supply :3002 ─► PostgreSQL supply_db
  └── gate :3003 ───► PostgreSQL supply_db
                         │
                         └── Gate reads batches through Supply HTTP API

Auth / Supply / Gate ──► Service/rabbitmq :5672
Auth ──────────────────► Service/redis :6379
```

The web Service is the only application Service exposed outside the cluster.
The API Gateway, APIs, PostgreSQL, RabbitMQ, and Redis are ClusterIP services
reachable from inside the namespace. The web pod's Nginx forwards application
API paths to the gateway; static frontend routes are served by Nginx.

Kubernetes Services provide stable DNS names (`auth`, `supply`, `gate`,
`gateway`, `postgres`, `rabbitmq`, and `redis`) even if the underlying pod IPs
change. Readiness probes determine whether pods receive Service traffic.
Liveness probes allow Kubernetes to restart an unhealthy application
container. They do not restart the host's other Docker containers.

## Workloads

| Workload | Kubernetes resource | Internal port | Storage / role |
|---|---|---:|---|
| Web | Deployment + NodePort Service | 80 / node 30080 | React static UI and Nginx API proxy |
| Gateway | Deployment + ClusterIP Service | 3000 | Routes application API calls |
| Auth | Deployment + ClusterIP Service | 3001 | Login, JWT, admin users; connects to `auth_db` |
| Supply | Deployment + ClusterIP Service | 3002 | Purchase orders and batches; connects to `supply_db` |
| Gate | Deployment + ClusterIP Service | 3003 | Gate decisions; connects to `supply_db` and Supply API |
| PostgreSQL | StatefulSet + headless Service | 5432 | `auth_db` and shared `supply_db`; 20 Gi PVC |
| RabbitMQ | StatefulSet + headless Service | 5672 | Durable application events; 8 Gi PVC |
| Redis | Deployment + ClusterIP Service | 6379 | Auth user-list cache; ephemeral |

PostgreSQL's initial SQL creates `auth_db` and `supply_db`. The Gate tables are
installed into `supply_db`, which is shared by Supply and Gate while each
service retains ownership of its own tables. The init SQL is run by the
PostgreSQL container only when its data directory is first initialized.
Changing the SQL ConfigMap later does not migrate an existing database; use an
explicit migration and backup for schema changes.

PostgreSQL and RabbitMQ PVCs use k3s's `local-path` StorageClass. This protects
data from ordinary pod replacement, but not from loss of the VPS or its disk.
Redis has no persistent volume because it is a disposable cache.

## Secrets and configuration

Kubernetes Secret `scm-secrets` contains the PostgreSQL and RabbitMQ
credentials, database connection URLs, JWT signing secret, and initial admin
credentials. ConfigMap `scm-config` contains service URLs and Auth tuning
values. PostgreSQL init SQL and the Gate schema are mounted through
`scm-postgres-init` and `scm-postgres-migration` ConfigMaps.

Do not put real secret values in this document, source control, or terminal
transcripts. Restrict access to the Kubernetes API and to backups containing
Secrets. The deployment process also created `/root/scm-secrets.env` as a
local plaintext staging file; once the Kubernetes Secret is confirmed and the
initial admin password has been saved securely, remove that file:

```bash
kubectl get secret scm-secrets -n adicap-scm
rm /root/scm-secrets.env
```

Removing the staging file does not remove or change the Kubernetes Secret.

## How images reach k3s

The app's five images are built on the VPS from the project root using the
Dockerfiles in `services/*` and `apps/web`. They are tagged `:v1`. k3s does not
use Docker's image store, so the images are exported and imported into
containerd's `k8s.io` namespace:

```bash
cd /root/adicapscm

docker build -t adicap-scm-auth:v1 -f services/auth/Dockerfile .
docker build -t adicap-scm-supply:v1 -f services/supply/Dockerfile .
docker build -t adicap-scm-gate:v1 -f services/gate/Dockerfile .
docker build -t adicap-scm-gateway:v1 -f services/gateway/Dockerfile .
docker build -t adicap-scm-web:v1 -f apps/web/Dockerfile .

docker save -o /tmp/adicap-scm-images.tar \
  adicap-scm-auth:v1 \
  adicap-scm-supply:v1 \
  adicap-scm-gate:v1 \
  adicap-scm-gateway:v1 \
  adicap-scm-web:v1

k3s ctr -n k8s.io images import /tmp/adicap-scm-images.tar
```

The Kubernetes Deployments use `imagePullPolicy: IfNotPresent`, so k3s uses
the imported local tags. This workflow does not stop or recreate existing
Docker Compose containers. Building images still consumes host CPU, memory,
and disk while it runs.

## Initial deployment sequence

The project source was transferred from the development machine to the VPS
without copying local dependencies or the local `.env` file:

```bash
cd /path/to/adicapscm
tar --exclude='./node_modules' --exclude='./.git' --exclude='./.env' \
  -czf /tmp/adicap-scm.tar.gz .
scp /tmp/adicap-scm.tar.gz root@72.62.72.124:/tmp/
```

On the VPS, it was extracted into `/root/adicapscm`:

```bash
mkdir -p /root/adicapscm
tar -xzf /tmp/adicap-scm.tar.gz -C /root/adicapscm
cd /root/adicapscm
```

The original cluster was installed on the VPS with the bundled ingress and
LoadBalancer disabled:

```bash
curl -sfL https://get.k3s.io | \
  INSTALL_K3S_EXEC="--disable=traefik --disable=servicelb" sh -
```

The project files were copied to `/root/adicapscm`, then the Kubernetes
namespace, secrets, and ConfigMaps were created. The Secret keys consumed by
the manifests are:

```text
POSTGRES_USER, POSTGRES_PASSWORD, RABBITMQ_USER, RABBITMQ_PASSWORD,
AUTH_DATABASE_URL, SUPPLY_DATABASE_URL, RABBITMQ_URL, SUPPLY_SERVICE_URL,
JWT_SECRET, ADMIN_EMAIL, ADMIN_NAME, ADMIN_PASSWORD
```

Secret values are intentionally not reproduced here. They are generated per
installation and applied as the `scm-secrets` Secret. The non-secret config
and SQL ConfigMaps are created from the project manifests and files:

```bash
kubectl apply -f infra/kubernetes/namespace.yaml

kubectl create secret generic scm-secrets -n adicap-scm \
  --from-env-file=/root/scm-secrets.env \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create configmap scm-config -n adicap-scm \
  --from-literal=AUTH_DB_POOL_MAX=10 \
  --from-literal=AUTH_DB_CONNECTION_TIMEOUT_MS=5000 \
  --from-literal=AUTH_UV_THREADPOOL_SIZE=4 \
  --from-literal=AUTH_SERVICE_URL=http://auth:3001 \
  --from-literal=SUPPLY_SERVICE_URL=http://supply:3002 \
  --from-literal=GATE_SERVICE_URL=http://gate:3003 \
  --from-literal=REDIS_URL=redis://redis:6379

kubectl create configmap scm-postgres-init -n adicap-scm \
  --from-file=001-init.sql=infra/postgres/init.sql
kubectl create configmap scm-postgres-migration -n adicap-scm \
  --from-file=gate-schema.sql=infra/postgres/gate-schema.sql

kubectl apply -f infra/kubernetes/dependencies.yaml
kubectl rollout status statefulset/postgres -n adicap-scm --timeout=300s
kubectl rollout status statefulset/rabbitmq -n adicap-scm --timeout=300s
kubectl rollout status deployment/redis -n adicap-scm --timeout=180s
```

After PostgreSQL initialized its fresh PVC and both databases were confirmed,
the five application images were built/imported and deployed:

```bash
kubectl apply -f infra/kubernetes/services.yaml
kubectl rollout status deployment/auth -n adicap-scm --timeout=180s
kubectl rollout status deployment/supply -n adicap-scm --timeout=180s
kubectl rollout status deployment/gate -n adicap-scm --timeout=180s
kubectl rollout status deployment/gateway -n adicap-scm --timeout=180s
kubectl rollout status deployment/web -n adicap-scm --timeout=180s
```

Check the namespace resources and database initialization before considering
the deployment complete. The SQL initialization is not a repeatable migration:
do not remove a PVC or rerun initialization as a way to repair an existing
database.

## Deployment and verification commands

The cluster can be managed as root with `kubectl`; if the current shell does
not have the helper function, use:

```bash
kubectl() { k3s kubectl "$@"; }
```

Inspect the SCM namespace:

```bash
kubectl get pods,services,pvc,hpa -n adicap-scm -o wide
kubectl get events -n adicap-scm --sort-by=.lastTimestamp
```

Check the web service and its public port:

```bash
kubectl get service web -n adicap-scm -o wide
curl -I http://127.0.0.1:30080
```

Check application or dependency logs:

```bash
kubectl logs -n adicap-scm deployment/auth
kubectl logs -n adicap-scm deployment/gateway
kubectl logs -n adicap-scm postgres-0
kubectl logs -n adicap-scm rabbitmq-0
```

For private browser access, run on the VPS:

```bash
kubectl port-forward --address 127.0.0.1 -n adicap-scm service/web 18080:80
```

Then run on the client computer:

```bash
ssh -N -L 18080:127.0.0.1 root@72.62.72.124
```

Browse to `http://127.0.0.1:18080`. Stop the tunnel with Ctrl-C when finished;
this does not stop the Kubernetes workloads.

## Updates

Use a new image tag for each application version rather than overwriting `v1`.
After building the desired version, import it into k3s, update the matching
image tag in `infra/kubernetes/services.yaml`, and apply the manifest:

```bash
kubectl apply -f infra/kubernetes/services.yaml
kubectl rollout status deployment/web -n adicap-scm --timeout=180s
```

Repeat the rollout status check for each Deployment changed. To roll back a
Deployment to its previous ReplicaSet, use `kubectl rollout undo
deployment/<name> -n adicap-scm` if that revision still exists. Keep database
schema changes backward-compatible with the running application during
rollouts; this project currently uses initial SQL rather than a versioned
migration framework.

## Autoscaling: current behavior and how it works

The app manifest contains CPU-based HorizontalPodAutoscalers (HPAs), but their
current `minReplicas` and `maxReplicas` are both `1`. Thus the HPA objects
cannot scale an app above one replica in this deployment. Each Deployment is
also explicitly set to one replica. This is intentional for the single VPS:
replicas do not add server capacity, and extra Auth replicas multiply possible
PostgreSQL connections.

An HPA periodically reads pod CPU utilization through the Kubernetes resource
metrics API and adjusts the target Deployment's replica count toward the
configured target (70% of the CPU request in these manifests). It requires a
working Metrics Server and CPU requests on the containers. Scaling up creates
more pods; Services then distribute traffic among ready pods. Scaling down
removes excess pods. HPA does not add CPU/RAM to the VPS, make a single-node
cluster highly available, or scale the PostgreSQL and RabbitMQ StatefulSets.

Before enabling scale-out:

1. Provision additional node capacity or move the cluster to a multi-node
   environment.
2. Verify Metrics Server and inspect `kubectl top nodes` and `kubectl top pods
   -n adicap-scm`.
3. Load-test and monitor PostgreSQL connection capacity, Auth pool settings,
   RabbitMQ, CPU, memory, and application latency.
4. Choose safe per-service replica ceilings. Auth's maximum potential database
   connections are approximately replicas multiplied by `AUTH_DB_POOL_MAX`
   (currently 10), in addition to connections from other services.
5. Change the selected HPA's `maxReplicas` and the Deployment's resource
   requests/limits in the manifest, then apply it. Do not scale PostgreSQL or
   RabbitMQ by simply increasing their StatefulSet replicas; that requires a
   database/broker clustering design.

Example: after capacity, metrics, and database connection limits have been
validated, set only the gateway's HPA ceiling to three replicas:

```bash
kubectl patch hpa gateway -n adicap-scm \
  --type merge -p '{"spec":{"minReplicas":1,"maxReplicas":3}}'
kubectl get hpa gateway -n adicap-scm --watch
```

This is an example command, not a recommendation to run on the current
single-node server. Keep the checked-in manifest's one-replica cap unless
capacity and monitoring justify changing it.

## Backups and operational cautions

Back up both logical PostgreSQL databases regularly and copy backups off the
VPS. Example commands create SQL dumps on the VPS:

```bash
kubectl exec -n adicap-scm postgres-0 -- \
  pg_dump -U scm -d auth_db > /root/auth_db-backup.sql
kubectl exec -n adicap-scm postgres-0 -- \
  pg_dump -U scm -d supply_db > /root/supply_db-backup.sql
```

Protect and transfer these files to separate storage. Test restoration before
depending on the backups. Do not delete the `data-postgres-0` or
`data-rabbitmq-0` PVCs to fix a pod; PVC deletion can cause permanent data
loss.

The deployment uses a single node and single dependency replicas: node failure
causes downtime. Resource limits and probe settings are examples, not capacity
guarantees. Monitor host resource consumption so Kubernetes workloads do not
starve the existing Docker applications. Avoid restarting Docker, changing
existing port bindings, or altering host Nginx as part of routine Kubernetes
operations.

Useful host and cluster checks:

```bash
docker ps --format 'table {{.Names}}\t{{.Ports}}'
docker stats --no-stream
k3s kubectl get nodes
k3s kubectl get pods -A
```

### RabbitMQ startup probe

During this deployment, RabbitMQ logged `Server startup complete`, but the
pod restarted because the initial startup probe allowed only one second for
`rabbitmq-diagnostics -q ping`. The RabbitMQ startup/readiness/liveness probe
timeouts were increased to ten seconds (with a longer startup allowance), and
the StatefulSet pod was recreated without deleting its PVC. This is why the
current manifest has a ten-second probe timeout. When diagnosing an unready
pod, inspect its live probe configuration and events before restarting it:

```bash
kubectl describe pod rabbitmq-0 -n adicap-scm
kubectl logs rabbitmq-0 -n adicap-scm --all-containers --tail=100
kubectl get events -n adicap-scm --sort-by=.lastTimestamp
```

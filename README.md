# Tomato Live — order dispatch & live tracking

A Node.js backend for paid food orders, background dispatch, capacity-safe rider reservations, 30-second expiring offers, SSE tracking and grounded customer support. A single deployable Express service uses a durable SQLite WAL database and a spatial R-tree index. No Redis, external queue, or database service is needed for the evaluation.

## Quick start

Requirements: **Node.js 24+** and npm (the built-in `node:sqlite` supports the R-tree index).

```bash
npm ci
cp .env.example .env
```

Windows Command Prompt: use `copy .env.example .env`. Windows PowerShell: use `Copy-Item .env.example .env`. Generate a random JWT secret:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Edit the **local** `.env`: put that value in `JWT_SECRET` and use the competition's public mock signing value `whsec_aiopen_r2_test` for `PAYMENT_WEBHOOK_SECRET`. Keep `EVAL_ENABLED=true` for the evaluator. Then:

```bash
npm start
npm test
npm run simulate
npm run simulate -- --orders 300 --riders 100
```

- API health: http://localhost:3000/health
- Interactive OpenAPI (Swagger): http://localhost:3000/docs
- Raw spec: http://localhost:3000/openapi.json
- The simulator defaults to its own temporary database and server; it does not touch your application database.
- Building/running with Docker is also supported. Supply environment variables and a writable volume for `DB_PATH`.

## Public deployment (Azure VM, one replica)

- **Public evaluation API:** https://tomato-live-utkarsh.indiasouthcentral.cloudapp.azure.com
- **Interactive Swagger:** https://tomato-live-utkarsh.indiasouthcentral.cloudapp.azure.com/docs/
- **Health:** https://tomato-live-utkarsh.indiasouthcentral.cloudapp.azure.com/health
- **OpenAPI JSON:** https://tomato-live-utkarsh.indiasouthcentral.cloudapp.azure.com/openapi.json

The evaluation service runs the root Dockerfile (Node.js 24, locked production dependencies) on an Azure for Students Ubuntu 24.04 VM in India South Central, Standard B2als_v2 (2 vCPU, 4 GiB RAM). The tested revision is `498c15bc3979a00ae912121027bd61e583195677`; subsequent documentation-only commits do not require a redeploy. Caddy terminates public HTTPS and proxies requests to the private Docker network, without buffering SSE. Port 3000 is not exposed publicly; only HTTP/HTTPS are open for the application. The VM uses a static public IP and DNS name.

The SQLite database and certificate data are bind-mounted on the VM's managed, non-ephemeral OS disk. Docker starts on boot and both containers use `--restart unless-stopped`. VM auto-shutdown is disabled. This removes the free Render inactivity spin-down and ephemeral filesystem limitations. Hosting is funded by Azure student credits, with enough credit at provisioning ($100) for the intended evaluation window through 31 January 2027 under normal usage. Monitor the credit balance and keep the spending limit enabled; this single VM is not a high-availability SLA or an unconditional uptime guarantee.

### Live verification (26 December 2026)

The public health and Swagger endpoints worked in a signed-out incognito browser. A Windows client completed a real HTTPS simulation of **300 orders / 100 riders**, with all 300 created, ready, assigned and delivered; **0 observed double-assignment or capacity violations**, 400 location pings, 3,534 HTTP requests, P50 1,337 ms, P95 2,130 ms, maximum 2,383 ms and 17.16 s wall time. See [verification results](results/verification-2026-12-26.md). The simulator checks assignment/capacity from HTTP observations remotely; the local test suite additionally checks database invariants. Model-backed tool selection is not enabled on this deployment (no Gemini key); the real read-only tools operate through deterministic grounded routing.

### Reproduce the Azure deployment

1. Provision an always-on Ubuntu VM with a managed persistent OS disk, static public IP/DNS, inbound TCP 80 and 443, and no public access to the application port. Install Docker and Git, enable Docker at boot, clone the repository and build the root Dockerfile with `docker build -t tomato-live:eval .`.
2. Create a private environment file outside the repository (permissions 0600). Generate `JWT_SECRET` with a cryptographically random value. Set the following evaluation configuration:

| Variable | Evaluation value |
|---|---|
| NODE_ENV | production |
| PORT | 3000 |
| JWT_SECRET | Your generated random secret, minimum 32 characters |
| PAYMENT_WEBHOOK_SECRET | whsec_aiopen_r2_test (public mock test value specified in the brief) |
| EVAL_ENABLED | true |
| DEMO_ENABLED | true |
| DEMO_PASSWORD | tomato-demo-only (intentionally public synthetic demo credential) |
| DB_PATH | /app/data/tomato.db |
| DISPATCH_RADIUS_KM | 5 |
| BATCHING_ENABLED | true |
| SURGE_ENABLED | true |
| GEMINI_API_KEY | Optional private key for model-based function selection; not set on the evaluation VM |
| GEMINI_MODEL | gemini-2.5-flash (optional) |

3. Create a Docker network and run the backend with the persistent data directory bind-mounted at `/app/data`:

   ```bash
   docker network create tomato-net
   docker run -d --name tomato-api --restart unless-stopped --network tomato-net \
     --env-file /etc/tomato-live/backend.env \
     -v /var/lib/tomato-live/data:/app/data tomato-live:eval
   ```

4. Configure Caddy with the actual public DNS name and `reverse_proxy tomato-api:3000` with `flush_interval -1`. Run `caddy:2-alpine` on the same network, publish TCP ports 80 and 443, bind-mount the Caddyfile and persistent `/data` and `/config` directories, and set `--restart unless-stopped`. Ensure the DNS resolves to the VM and both public ports are accessible for certificate provisioning.
5. Verify `/health`, `/docs/`, and `/openapi.json`, and run a synthetic remote simulation using the public mock signing value. In Windows Command Prompt:

   ```cmd
   set "PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test"
   npm run simulate -- --url https://tomato-live-utkarsh.indiasouthcentral.cloudapp.azure.com --orders 300 --riders 100 --timeout 180000 --lat 19.076 --lng 72.8777
   ```

6. Monitor VM availability and student credits through the evaluation window; back up the data directory if needed. Verify persistence under a controlled restart before relying on it for real data. The live application is an evaluation sandbox, not a real customer deployment.

### Backup deployment (Render Free)

The previous deployment remains available at https://tomato-live-ujze.onrender.com (Swagger: https://tomato-live-ujze.onrender.com/docs). Free Render can spin down after inactivity and lose data on restart or redeploy. It is **not** the primary evaluation link. Its earlier full public stress test did not pass; see [verification results](results/verification-2026-12-26.md). Use the Azure URL above.

## Test logins / evaluator access

When `DEMO_ENABLED=true` at startup, these synthetic demo accounts are seeded with password **tomato-demo-only**, unless you explicitly configure another demo password.

| Role | Email |
|---|---|
| Customer | customer@tomato.demo |
| Restaurant | restaurant@tomato.demo |
| Rider | rider@tomato.demo |
| Admin | admin@tomato.demo |

Login at `POST /api/auth/login` with JSON `{"email":"customer@tomato.demo","password":"tomato-demo-only"}`. Copy the token to Swagger's **Authorize** dialog. Login as the relevant role when exercising other endpoints. The seeded demo rider is offline until its first real location ping; this prevents unattended demo accounts from consuming dispatch offers during a cold start.

For automated tests, prefer `POST /api/eval/actors` (no token required when enabled); it creates fresh actors and their signed JWTs, isolated by IDs. The demo credentials and test webhook value are public **only for evaluation**. Disable both `EVAL_ENABLED` and `DEMO_ENABLED` outside a sandbox, rotate the mock payment secret, and provision a private admin via `ADMIN_EMAIL` and `ADMIN_PASSWORD` before using real data.

## API contract and suggested acceptance flow

All authenticated calls use `Authorization: Bearer <token>` and JSON. Errors are `{"error":{"code":"...","message":"..."}}`. The required routes and exact evaluation hooks are retained.

| Method | Path | Authentication / purpose |
| --- | --- | --- |
| POST | /api/eval/actors | Flag-gated actor provisioning |
| POST | /api/auth/register | Customer, restaurant or rider registration |
| POST | /api/auth/login | Actor JWT login |
| POST | /api/orders | Customer, Idempotency-Key required |
| GET | /api/orders/:id | Authorized actor, order + tracking |
| POST | /api/orders/:id/status | Legal role-specific transition |
| POST | /api/riders/:id/location | Rider updates lat/lng |
| GET | /api/riders/:id/offers | Active offers with offer_id and order_id |
| POST | /api/riders/:id/offers/:offerId/accept | Accept a live offer |
| GET | /api/orders/:id/track | Authorized SSE |
| POST | /api/payments/webhook | Signed provider event (raw body) |
| POST | /api/support/ask | Read-only support tool orchestration |
| GET | /api/riders/:id/route | Batched route including pickup/dropoff stops |
| GET | /api/admin/delays | Admin operational reason classification |
| GET | /api/admin/metrics | Admin counts, rider load & surge zones |
| GET | /docs | Swagger interactive docs |

1. Provision actors with:
   ```json
   {"riders":2,"restaurants":1,"customers":1,"near":{"lat":22.5726,"lng":88.3639},"rider_capacity":2}
   ```
   Response shape: `{"riders":[{"id":"...","token":"...","capacity":2}],"restaurants":[{"id":"...","token":"..."}],"customers":[{"id":"...","token":"..."}]}`.
2. Each rider pings `POST /api/riders/:id/location` with `{"lat":22.5726,"lng":88.3639}`; repeat at five-second intervals.
3. Create paid intent as customer using a fresh `Idempotency-Key`, e.g.:
   ```json
   {"restaurant_id":"RESTAURANT_ID","total":250,"items":[{"name":"Meal","price":250,"quantity":1}],"dropoff":{"lat":22.5802,"lng":88.371}}
   ```
   Pickup defaults to the restaurant's position; if omitted, dropoff defaults to provisioned customer's position. Explicit numeric coordinates are validated. Totals are decimal currency units; internally integral cents/paise avoid floating point payment comparisons. Repeating the identical body and key returns the existing order; different body with the same key returns 409. Order JSON always contains `id`, `status`, `total`.
4. Pay through `POST /api/payments/webhook`:
   ```json
   {"id":"evt_unique_123","type":"payment.succeeded","data":{"order_id":"ORDER_ID","amount":250}}
   ```
   Sign the exact raw UTF-8 body with HMAC SHA-256 of `<unix seconds>.<raw body>`. Set `X-Signature: t=<unix seconds>,v1=<hex>`. For an executable command:
   ```bash
   node --env-file-if-exists=.env scripts/pay.js ORDER_ID 250
   ```
   Fake signatures and timestamps outside five minutes are rejected. Processed event IDs and duplicate payments are rejected with HTTP 409 without additional side effects.
5. Restaurant posts `{"status":"ACCEPTED"}` and then `{"status":"READY"}`. The async worker will create the nearest eligible rider's offer in the configured radius. The READY handler never dispatches inline.
6. Rider polls `GET /api/riders/:id/offers`, then accepts through the exact endpoint above within 30 seconds. The order stays READY and now has its `rider_id`. Only an assigned rider (or admin) may mark PICKED_UP then DELIVERED.
7. Customer subscribes:
   ```bash
   curl -N -H "Authorization: Bearer CUSTOMER_TOKEN" http://localhost:3000/api/orders/ORDER_ID/track
   ```
   The server emits default SSE data messages with `type`, `order_id`, `status`, `rider_id`, `rider_location`, `eta_minutes` and `eta_seconds`. Immediate snapshot, status/assignment/ping events and five-second heartbeat. Use a fetch-based SSE client when bearer headers are required, rather than putting secrets in a query string.
8. Customer asks `POST /api/support/ask` with `{"order_id":"ORDER_ID","question":"Why is my order late?"}`. Response includes answer, actual status, operational delay reason, ETA and read-only tool traces.

### State machine

```text
PLACED --payment succeeds--> PLACED (paid)
PLACED (paid) --> ACCEPTED --> READY --> PICKED_UP --> DELIVERED
   |                 |          |
   +---- CANCELLED --+----------+   (before pickup; customer only before READY)
```

The state is monotonic: no backward transitions and no transitions from terminal states. Payment does not automatically accept an order. A READY order is never picked up until an offer is accepted. Repeated same-state requests are harmless. Customer cancellation is permitted before READY; restaurant/admin cancellation is possible until pickup. Cancellation removes pending offers/jobs; delivering/cancelling frees capacity. Refunds are out of scope for the mock payment provider.

## Feature status

| Requirement | Implementation |
|---|---|
| M1 | JWT HS256 auth; actor ownership/role checks; Zod + domain input checks; one error shape; Swagger |
| M2 | Paid-order state graph, integer money, unique per-customer idempotency keys + payload hash |
| M3 | SQLite R-tree location index with upsert, indexed last seen, 60-second cutoff and exact Haversine sort |
| M4 | Persistent dispatch_jobs table, independent background worker, 30-second offers, atomic reservations/acceptance and unique offer indexes |
| M5 | Authorized SSE; live status/coordinates; route-based approximate ETA; offline event/heartbeat |
| M6 | Raw-body HMAC SHA-256, timing-safe verification, timestamp window, unique events and matching amount |
| M7 | Real order and delay tools; optional Gemini function calling; deterministic grounded fallback; admin delay classifications |
| G1 | HTTP integration tests, separate SQLite connections and independent worker-thread dispatch contention |
| G2 | Real HTTP simulator, defaults to 200 orders/100 moving riders, configurable 300-order benchmark |
| Bonus: batching | Compatible pickups/dropoffs share rider capacity; route stops enforce pickup before dropoff; ETA accounts for other active stops |
| Bonus: surge | Local demand / free capacity pressure raises job priority with aging; nearest eligible rider still wins; no dynamic pricing |
| Bonus: rate limiting | Per-actor API, rider pings, login, evaluation hook and webhook request quotas |

## Tests

`npm test` runs Node's integration test runner using a temporary database and actual HTTP requests. Tests exercise authorization, idempotency, illegal state transitions, payment signature/replay, offline and nearest rider logic, timeout failover, atomic concurrent accepting, independent dispatch workers, SSE, grounded support, route compatibility and rate limiting. See `results/` for local and live execution reports.

The simulator creates every order, signs each payment, progresses the lifecycle, continuously pings riders at five-second intervals, accepts real offers and completes deliveries. It verifies one assignment per order and capacity, and audits database invariants when running locally. Remote simulations must use the evaluator webhook secret and provision actors on your test deployment. Simulation pickup/delivery intervals are accelerated; the measured time is API test throughput, not real-world travel time or proof of 50,000 daily orders at sustained production scale.

## AI usage log (disclose accurately)

- ChatGPT was used extensively to design the architecture and generate/iterate on implementation, tests, simulator and documentation.
- Local execution was used to identify defects and verify behavior, including integration and stress tests.
- Runtime customer support uses optional Gemini function calling solely to select an authorized read-only tool; actual text is synthesized from the returned database facts. If no model key is set or the provider is unavailable, deterministic intent routing invokes the same real tools, never an invented status.
- Before submitting, the candidate should read and understand the source, review trade-offs, run tests personally, and be prepared to explain each module. See `WALKTHROUGH.md`.

## Limitations / next steps

Single-host SQLite WAL is deliberately simpler and dependable for a modest load; the service is not yet a horizontally replicated, multi-region deployment. Production expansion would add PostgreSQL with row locks, Redis GEO / TTL pings, a shared queue and distributed SSE fanout, monitoring/retries/dead-letter jobs, mapping-based traffic ETA, provider refunds and real private onboarding. ETA is an estimate using Haversine distance × road factor / assumed urban speed, not live routing data. Surge pressure is a coarse local heuristic, not a pricing system. Model-backed tool selection requires a configured valid Gemini key; the deterministic fallback is always available.

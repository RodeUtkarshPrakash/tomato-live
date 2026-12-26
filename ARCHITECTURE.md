# Tomato Live architecture

## 1. Deployment and module diagram

One Node.js 24/Express process and one SQLite database. The primary public evaluation deployment is an always-on Azure for Students Ubuntu 24.04 VM (2 vCPU, 4 GiB RAM), with a static IP/DNS, Caddy-managed HTTPS, one private Docker network and SQLite on a bind-mounted managed OS disk. Docker is enabled at boot and the containers use `--restart unless-stopped`; auto-shutdown is disabled. Render Free is a backup only because its storage is ephemeral and it can spin down when idle. This is a single VM with student-credit and host-availability limits, not a multi-replica HA system. The worker runs independently from incoming requests via a background timer. A job is persisted atomically with the READY state; the HTTP route returns without running rider matching.

```mermaid
flowchart TD
    C[Customer]
    R[Restaurant]
    D[Rider]
    P[Mock payment provider]
    O[Operations/admin]
    API[Express REST API]
    Auth[JWT + validation + rate limiting]
    S[Order and payment domain]
    L[Location ingestion]
    Q[(Durable dispatch_jobs)]
    W[Background dispatch worker]
    DB[(SQLite WAL: actors/orders/offers/payments)]
    GEO[(R-tree spatial index)]
    T[SSE gateway + route ETA]
    AI[Support tool router]
    C --> API
    R --> API
    D --> API
    P --> API
    O --> API
    API --> Auth
    Auth --> S
    Auth --> L
    Auth --> AI
    S --> DB
    S --> Q
    L --> GEO
    W --> Q
    W --> GEO
    W --> DB
    S --> T
    L --> T
    W --> DB
    T --> C
    AI --> DB
    AI --> T
```

### Source map

| File | Responsibility |
|--|--|
| src/server.js | Start HTTP server and graceful shutdown |
| src/app.js | REST routes, actor provisioning, webhook, SSE, validated input and consistent errors |
| src/db.js | SQLite migrations, indexes, constraints, transaction helper and event log |
| src/domain.js | Access rules, order lifecycle, idempotency, coordinates, Haversine, route and ETA |
| src/dispatch.js | Geospatial search, reservation, durable job scheduler, offer expiry, accept and capacity |
| src/security.js | JWT/password handling, HMAC raw-body verification, rate limit |
| src/support.js | Authorized read-only status/delay tools, model function selection and grounded results |
| src/openapi.js | OpenAPI 3.0 contract |
| scripts/simulator.js | Concurrent HTTP lifecycle simulator + invariant audit |
| test/integration.test.js | Real HTTP and independent database-worker tests |

## 2. Data model

```mermaid
erDiagram
    ACTORS ||--o{ ORDERS : customer_restaurant_rider
    ACTORS ||--o| RIDER_LOCATIONS : reports
    ACTORS ||--o{ OFFERS : receives
    ORDERS ||--o{ OFFERS : offered
    ORDERS ||--o| DISPATCH_JOBS : queued
    ORDERS ||--o{ PAYMENT_EVENTS : paid_by
    ORDERS ||--o{ ORDER_EVENTS : audit
    RIDER_LOCATIONS ||--|| RIDER_GEO : indexed
    ACTORS {
        text id PK
        text role
        int capacity
        text email UK
        text password_hash
        real lat
        real lng
    }
    ORDERS {
        text id PK
        text customer_id FK
        text restaurant_id FK
        text rider_id FK
        text status
        int total_cents
        int paid
        text idempotency_key
        text request_hash
        real pickup_lat
        real pickup_lng
        real dropoff_lat
        real dropoff_lng
    }
    OFFERS {
        text id PK
        text order_id FK
        text rider_id FK
        text status
        int expires_at
    }
    RIDER_LOCATIONS {
        int geo_id PK
        text rider_id FK
        real lat
        real lng
        int last_seen
    }
    RIDER_GEO {
        int geo_id PK
        real min_lat
        real max_lat
        real min_lng
        real max_lng
    }
    DISPATCH_JOBS {
        text order_id PK
        int due_at
        int attempts
    }
    PAYMENT_EVENTS {
        text id PK
        text order_id FK
        int amount_cents
        int received_at
    }
    ORDER_EVENTS {
        int seq PK
        text order_id FK
        text kind
        text data
        int created_at
    }
```

Important database invariants:
- `UNIQUE(customer_id, idempotency_key)` ensures one order for a customer's retry key; canonical JSON hash checks conflicting payloads.
- Partial unique index on `offers(order_id) WHERE status='PENDING'` prevents simultaneous pending offers for one order.
- Partial unique index on `offers(order_id) WHERE status='ACCEPTED'` provides defense-in-depth against two accepted offers for one order.
- One durable job per order, due_at indexed. The same transaction commits READY and inserts its job.
- Unique payment event ID, amount in integral currency units and paid flag prevent repeat processing.
- Rider load = assigned orders in READY/PICKED_UP + unexpired PENDING offers. Completed/cancelled orders and expired offers do not consume capacity.
- Logical capacity is enforced by serializable write transactions (not a SQL aggregate CHECK). All cooperating code paths use the same transaction protocol.

## 3. Dispatch sequence and race safety

```mermaid
sequenceDiagram
    participant Restaurant
    participant API
    participant DB
    participant Worker
    participant Rider
    Restaurant->>API: POST order status READY
    API->>DB: BEGIN IMMEDIATE
    API->>DB: Validate paid state; update READY; insert job
    API->>DB: COMMIT
    API-->>Restaurant: 200 READY
    Worker->>DB: Read due job; BEGIN IMMEDIATE
    Worker->>DB: Recheck READY and no assignment
    Worker->>DB: Spatial search, last_seen, capacity, route
    Worker->>DB: Create PENDING offer + next due_at at t+30s; COMMIT
    Rider->>API: GET rider offers
    Rider->>API: POST accept offer
    API->>DB: BEGIN IMMEDIATE; check offer/rider/order/deadline
    API->>DB: Convert reservation into assignment, mark accepted, remove job
    API->>DB: COMMIT
    API-->>Rider: 200 order with rider_id
```

### Why there is no double assignment

SQLite WAL allows readers while a writer serializes atomic updates. `BEGIN IMMEDIATE` acquires the writer reservation **before** reading capacity or order state. Two connections/worker threads cannot both inspect stale load and commit competing reservations. The later writer sees the earlier writer's committed offer or assignment. The worker rechecks the state and active offer inside the transaction, then checks capacity and creates the offer. Accept checks the offer deadline, actor ownership, online status, current order and existing load; `UPDATE orders ... WHERE rider_id IS NULL AND status='READY'` must affect exactly one row. Accepted offers and assigned order are committed together. Repeated accept by the *same* rider is idempotent and returns the already assigned order; another rider receives an error.

All pending offers reserve capacity. On success, one reservation becomes one active order: total load does not increase. Expiration releases reservations even before the background worker marks the offer EXPIRED, because load calculations include only unexpired offers. The worker cancels expired offer and moves to the next eligible nearest rider. Recent expired attempts are excluded for a minute, so the same rider is not immediately reoffered the order. When no rider is eligible, a persistent retry job remains.

The offer deadline is evaluated inside the accept transaction with server time. Exactly at or after expiry, the offer cannot win, even if the worker has not yet processed the timeout. A late pending offer is expired and its retry job promoted, then the endpoint returns 409; already expired offers return 409. The unique indexes are additional safeguards.

The worker polls due jobs every 150ms, in batches of up to 200. Each individual dispatch transaction is short and synchronous, containing no network or model calls. Exceptions leave the durable job available for retry. Restarting the service resumes the persisted queue.

## 4. Location pipeline and scaling

The rider location endpoint is a single row upsert keyed by rider ID. Database triggers maintain a spatial R-tree in the same write transaction. Only the latest point is stored; there is no unbounded history of 5-second pings. Last-seen is server reception time, indexed; a point older than 60 seconds is not eligible. R-tree bounding-box filtering reduces the candidate set; precise Haversine distance then verifies radius and sorts nearest first. Dispatch checks capacity and route compatibility in ranked order, stopping as soon as the nearest eligible rider is found rather than checking every candidate. The demo rider remains offline until a real location ping. This avoids scanning all historical location records. SQLite is built in to Node 24, eliminating external service setup while still providing durable indexed lookup.

At 100 riders pinging every five seconds, expected average ingestion is 20 writes/sec. At 50,000 daily orders average creation is about 0.58/sec, though peak traffic may be far higher. Both local and public Azure HTTPS benchmarks completed a 300-order burst with 100 riders and no observed assignment/capacity violations; the public run handled 3,534 requests in 17.16 s with P95 assignment latency 2,130 ms. These validate bursts, not full production scale. One host avoids cross-machine SQLite locks; Azure's managed OS disk provides a persistent data path. A controlled restart persistence test has not yet been recorded. For horizontal scaling, use Redis GEOSEARCH + ephemeral heartbeat timestamps for locations; PostgreSQL atomic assignment with ordered row-level locks and unique indexes; dedicated queue workers; shared pub/sub for SSE routing.

## 5. SSE and ETA

An authorized GET opens a long-lived `text/event-stream` response and sends an initial snapshot. An in-process map holds clients by order ID. Status updates, successful acceptance, payments and active rider pings publish fresh snapshots. Five-second heartbeat/snapshot checks detect offline location changes even when no ping arrives. Slow clients with excessive pending output are closed. Reconnect returns current state; intermediate events are not guaranteed during disconnection (not an event-history replay protocol).

ETA uses a greedy, feasible route over currently active rider orders. It adds distance between stops (Haversine × 1.3 road multiplier), divided by an assumed 22 km/h urban speed, and two minutes for pickup stops. For a picked-up order, its pickup no longer appears. Dropoff cannot precede pickup. When no online assigned rider or ETA evidence exists, ETA is null, not fabricated. Delivered ETA is zero. Live road traffic and exact routing are future improvements.

## 6. Bonus logic

**Batching:** compatible orders have pickups at most 750m apart and dropoffs at most 2km apart. A rider with a spare reservation slot may accept another compatible order. The rider route endpoint returns a shared, pickup-before-dropoff route; customers receive ETA based on their own stop in that route. Nearest *eligible* rider selection is retained. If all routes are incompatible, the new order remains queued until capacity frees or an eligible rider appears. This keeps capacity and route compatibility separate.

**Surge awareness:** divide the city into 0.025-degree cells, count READY unassigned demand, estimate online free slots, and compute pressure = demand/max(1, free_slots). Due orders are prioritized by waiting seconds + 5 × min(5, pressure). The age term is not capped, preventing continuous surge from starving older orders. This is heuristic priority (not pricing), and does not expand the maximum dispatch radius or select a farther rider over a nearer eligible one. Admin metrics expose the pressure.

**Rate limiting:** per-actor API 1200/minute; rider location 120/minute; login 50/minute/IP; registration 20/minute/IP; actor provisioning 30/minute/IP; webhooks 3000/minute/IP. Fixed-window in-memory counters are appropriate for one replica; a distributed deployment needs a shared store. A 429 returns Retry-After. Location limit is 10× the expected 12 pings/min per rider.

## 7. Payments & support

Raw payment body is received before JSON middleware. Parse the timestamp and signature, reject stale timestamps, compute HMAC-SHA256 over exact signed bytes, constant-time compare. Then validate event type, as well as order existence, cancellation, amount and event uniqueness. Transactionally record payment event and mark paid. Only then may restaurant accept. Replays have no side effects; repeated successful payment for the same order is rejected.

Support defines two read-only tools: `get_order_status` and `classify_delay`. Both enforce order ownership. A configured Gemini model selects a function with a restricted schema; without Gemini access, deterministic intent routing selects it. The live evaluation deployment uses deterministic routing (no Gemini key is configured). An actual database tool invocation always happens. The answer renderer uses only tool results; the model never produces unconstrained order facts and no order data is sent to it. Delay categories derive from actual status, payment, readiness/uptime and stored timestamps; real causes such as traffic are not asserted without evidence.

## 8. Trade-offs and operational boundaries

- Single-volume SQLite was chosen for zero infrastructure dependencies and atomic write transactions. WAL readers are concurrent, but write throughput is serialized. SQLite file must be on a supported local attached volume rather than shared network filesystem, and the service must use one replica.
- Background worker runs on the same event loop but outside HTTP handlers; synchronous transactions avoid interleaved read/check/write logic, at the cost of blocking under very expensive operations.
- Durable jobs support restarts. Heartbeats and SSE connections are ephemeral by nature; state is reconstructed on a reconnect.
- No real payment provider, route directions, traffic analytics, refunds, external push notifications, or real multi-region HA.
- Model-backed function selection is optional and should be verified with a real key on deployment. Grounded deterministic routing works without it.
- Synthetic evaluation actor creation and public demo logins are intentionally enabled only in evaluation. Disable for production, then restrict role onboarding, provision admin securely and configure rate limits at reverse proxy.
- Keep `.env`, private keys, database files and dependencies out of Git. Use environment variables and volume backups.

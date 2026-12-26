# 20-minute technical walkthrough

Use this as a study guide, not a memorized script. Run the project yourself, open each source file, understand the database statements, and be honest about the AI assistance.

## 1. 30-second project introduction

Tomato Live is a modular Node/Express order dispatch backend. It uses SQLite WAL transactions, an indexed spatial R-tree and a persistent job table for asynchronous dispatch. When a paid order reaches READY, a background worker finds the nearest online rider with compatible capacity, reserves a slot and issues a 30-second offer. Customers track live status and ETA through authenticated SSE; signed payment webhooks and read-only support tools protect order integrity.

## 2. What happens when a customer places an order?

1. JWT identifies the customer. Input, total and coordinates are checked.
2. A transaction checks the unique idempotency key for this customer.
3. Identical request hash returns the same order; conflicting key returns 409.
4. New order is PLACED and unpaid. A valid HMAC payment webhook marks it paid.
5. Restaurant accepts and prepares; READY + queue insertion commit together.
6. A background worker—not the request handler—claims the due job transactionally.
7. It searches near pickup, checks last_seen, capacity and compatible route; issues one pending offer.
8. Rider accepts, reservation converts into assigned order. Admin/assigned rider can advance pickup/delivery.
9. Customer sees snapshots and subsequent SSE events. Delivery frees the active capacity.

## 3. The three explicitly expected questions

**Q: How do you prevent double assignment?**

I start a SQLite BEGIN IMMEDIATE write transaction before reading shared order and rider state. Every competing dispatch worker must obtain the database writer lock, so the later transaction reads the earlier committed reservation. A partial unique index prevents more than one PENDING or ACCEPTED offer per order. I include active assignments plus unexpired pending offers in rider load. Accept uses a conditional update on READY with rider_id IS NULL, and marks the offer accepted and deletes the job in the same transaction. That makes accept atomic, and retrying the same offer returns the same order without incrementing capacity.

**Q: What happens if a rider accepts after the timeout?**

The deadline is checked inside the accept transaction against server time, not against the rider's device clock. At or beyond expires_at it cannot commit assignment. If the offer is still marked pending, I expire it and move its durable retry job to now, commit the change, and return 409. If the worker already expired it, accept returns 409 directly. The next eligible nearest rider gets a new offer.

**Q: How do location writes scale?**

Each rider writes just one current-location row through an indexed upsert; a trigger keeps the spatial R-tree up to date. I avoid storing all ping history. A rectangular spatial lookup gets candidate points, a 60-second last-seen filter removes offline riders and Haversine computes exact distance for ranking. At 100 riders and five-second pings the average is 20 updates/sec. The local load tests cover this scenario. SQLite supports this single-host load but has one writer; for multiple machines I would move hot locations to Redis GEO and TTL timestamps, transaction-sensitive assignment to PostgreSQL, then add shared queue/pubsub.

## 4. Other likely questions

**Why one monolith?** The task allows one deployable. It avoids cross-service failures while preserving module boundaries. API, worker, store and SSE have distinct responsibilities.

**Why not dispatch inside the HTTP request?** Request latency would depend on matching and retry behavior. I transactionally enqueue the job with READY; an independent background timer consumes it. Queue persistence prevents losing a READY order during a process restart.

**Why SQLite rather than PostgreSQL/Redis?** SQLite has a spatial R-tree, WAL and transaction locking built into Node. It eliminates external infra and is straightforward to deploy on a volume and test with independent connections. The cost is serialized writes and one shared host. I would use Postgres + Redis for scaled-out production.

**What if payment arrives twice?** HMAC proves authenticity using the raw signed body. Timestamp limits old signatures. A unique event ID and the order paid flag are tested inside a transaction. Replays return 409 and do not duplicate any state change.

**Why integer amounts?** Currency in integer cents/paise avoids binary floating-point discrepancies when validating the webhook amount.

**What if there are no online riders?** The order remains READY; the job is due again after a short retry delay. Offline riders are ignored. Expired offers are retried with the next closest eligible rider; recently expired attempts are temporarily excluded.

**How does capacity work?** Load = active READY/PICKED_UP assigned orders + valid pending offers. Reserving one slot before giving an offer prevents two workers from offering a single free slot simultaneously. Acceptance converts reservation into assignment. DELIVERED/CANCELLED and expired offers release load.

**Why SSE?** Tracking is primarily server-to-client, so one-way SSE is sufficient. It uses a single HTTP connection with an initial snapshot, event updates, heartbeat comments and reconnection support. A bearer token authorizes the order; clients cannot track others' orders. No query-token leakage.

**How do you calculate ETA?** A greedy shared route produces feasible pickup/dropoff stops. Haversine × 1.3 is an approximate road distance; I divide by assumed 22 km/h and add pickup overhead. Each update recalculates based on latest rider location. It is not real traffic information. ETA is null if there is no reliable online assignment.

**What does support AI do?** Optional Gemini function calling selects either get_order_status or classify_delay. Server-side tools fetch authorized order data; deterministic rendering uses the returned facts. If no key is configured, local intent routing runs the same tools, so the endpoint remains useful and grounded. The model never invents order facts.

**How does batching work?** A rider already assigned/reserved to another order is available only if spare capacity and route compatibility (pickups ≤750m, dropoffs ≤2km) hold. The route endpoint lists feasible stops; tracking ETA includes the customer's dropoff position in the shared route.

**How does surge work?** Group locations into coarse cells; ready demand divided by estimated free online slots gives local pressure. Job priority is age in seconds plus bounded pressure boost. The nearest eligible rider still wins; this affects which queued order is attempted first, not prices.

**What is the biggest limitation?** One host and one SQLite writer. This passes a targeted burst simulation, not proof of sustained real-city performance. Scale by separating hot location and pub/sub storage from transactional assignment and moving workers to distributed infrastructure.

## 5. Demo order

Open /docs, create one actor set using /api/eval/actors, sign in/authorize as customer, create order with fresh Idempotency-Key, use scripts/pay.js, authorize restaurant and move order ACCEPTED then READY. Authorize nearest rider, view offers, accept and subscribe to SSE using the customer's token. Send a fresh location ping (show ETA change), pick up, ask support, deliver, confirm capacity freed.

## 6. Before final submission

- Run npm ci, npm test and npm run simulate on your machine.
- Read src/db.js, src/dispatch.js and src/domain.js carefully; manually trace two races.
- Create the public GitHub repo with clean Git history and no secrets.
- Deploy with required flags and webhook test value; mount persistent volume.
- Verify /health, /docs and actual required API endpoints via deployed HTTPS.
- Keep hosting active until 31 January. Ensure account credits/billing cover it.
- Check that the README AI usage log is truthful and that you understand the implementation before accepting the competition attestation.

Suggested three-line submission description (edit to match the actual deployed build):
Tomato Live dispatches paid food orders to nearby eligible riders using a persistent queue, capacity-safe transactions and 30-second offers.
Built with Node.js/Express, SQLite WAL/R-tree, JWT, HMAC webhooks, SSE tracking, batched-route ETA, surge priority and grounded support tools.
Next: scale location storage to Redis GEO and transactional assignment to PostgreSQL, add distributed workers/pub-sub and traffic-aware routing.

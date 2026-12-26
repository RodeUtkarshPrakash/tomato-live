# Verification — 26 December 2026

## Local HTTP and database tests (final dispatch changes)

- 11/11 integration tests passed, including concurrent workers, atomic capacity reservations, expiration/late acceptance, SSE/ETA, payment integrity, routing and the demo rider eligibility regression.
- 100 riders / 300 orders, all 300 created, ready, assigned and delivered; 0 assignment/capacity violations. P50 1065 ms, P95 1884 ms, maximum 2273 ms, 4809 HTTP requests, wall 20.06 s. This is a local run, not a production benchmark.
- Earlier Windows run (before the demo rider and nearest-search optimization): 300/300, zero violations, P95 1466 ms, 4.64 s.

## Public Render deployment (free compute)

The original public smoke test completed 4/4 orders with three riders and zero observed violations. One assignment took approximately 30.8 s. The new dispatch code starts the synthetic demo rider offline until a real location ping to avoid an unattended demo account capturing an offer.

A full remote attempt using 100 riders and 300 orders aborted on a non-JSON HTTP response. The bounded-concurrency retry used 24 simultaneous HTTP requests and 1000 ms offer polling, in a separate synthetic location. It stopped on HTTP 429 with empty body at POST /api/payments/webhook. At the point of failure: 150 orders created, 125 ready, 108 assigned, 66 delivered; 2194 HTTP requests initiated (2009 HTTP 200, 151 HTTP 201, 11 HTTP 429 observed; remaining in-flight at report). This is **not** a successful 300-order public benchmark. The origin of the empty HTTP 429 is unconfirmed; app-level rate-limit errors are JSON. The free service remains subject to cold starts, ephemeral storage, and shared plan limits.

The simulator now reports HTTP status and partial progress on errors and supports `--concurrency`, `--poll-ms`, `--lat` and `--lng`. Tests do not automatically bypass or retry rate limits.

The free deployment is an evaluation sandbox. Persistent always-on hosting requires a separate plan/disk decision. Runtime support falls back to authorized deterministic tool routing if no Gemini key is configured.

## Final live functional smoke test (after clean redeploy)

**Passed:** public health and Swagger; test actor provisioning; order creation and signed payment; status READY and actual rider-offer acceptance; authenticated live SSE snapshot and rider movement with updated ETA; pickup and delivery; grounded support returned DELIVERED with both real tools and `mode=deterministic_tool_routing`. This functional smoke test is separate from the incomplete 300-order public benchmark above. No paid hosting or external model key was configured.

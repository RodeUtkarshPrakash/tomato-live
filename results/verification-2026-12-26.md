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

## Primary public Azure deployment (26 December 2026)

- Host: https://tomato-live-utkarsh.indiasouthcentral.cloudapp.azure.com; Ubuntu 24.04, Standard B2als_v2 (2 vCPU, 4 GiB RAM), India South Central; Docker backend and Caddy HTTPS proxy. Deployed revision: `498c15bc3979a00ae912121027bd61e583195677`.
- User-provided Azure Run Command output: both containers running; backend health returned `{"status":"ok","dispatch_worker":"running"}`. User's incognito screenshots confirmed public HTTPS health and Swagger accessibility. SQLite bind mount points to the managed OS disk; restart policy configured. Persistence across a deliberate restart was not tested in this record. VM auto-shutdown disabled; student credits fund the evaluation window, subject to remaining balance and Azure availability.
- Final Windows local integration test: **11/11 passed**. Local simulation: 300/300 delivered with zero assignment/capacity violations; 200 location pings, 3,232 requests, 460 ms P50, 1,488 ms P95, 1,572 ms maximum assignment latency, 4.73 s wall time.

### Public HTTPS benchmark (user's Windows client, synthetic Mumbai coordinates)

```json
{
  "riders": 100,
  "orders": 300,
  "created": 300,
  "ready": 300,
  "assigned": 300,
  "delivered": 300,
  "location_pings": 400,
  "http_requests": 3534,
  "double_assignment_or_capacity_violations": 0,
  "assignment_p50_ms": 1337,
  "assignment_p95_ms": 2130,
  "max_assignment_ms": 2383,
  "wall_seconds": 17.16,
  "passed": true
}
```

The simulator used the deployed public HTTPS endpoint with default remote concurrency/poll cadence (24 simultaneous requests, 1000 ms poll interval), a 180-second timeout and synthetic location `19.076,72.8777`. All 300 orders completed through signed payment, READY, rider acceptance, pickup and delivery via real HTTP requests. This is the successful public load run, superseding the earlier incomplete Render attempt as evaluation evidence. Remote invariant observations are made by the HTTP simulator; they are not a separate direct database audit. Timing reflects this accelerated test, not real delivery or guaranteed sustained daily throughput. The earlier full functional smoke test was on Render; Azure's public health, documentation and order lifecycle/load were verified separately. Gemini was not configured, so model-backed function selection is not verified.

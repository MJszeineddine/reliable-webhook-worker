# When a webhook is acknowledged but the job does not exist
Engineering demonstration — December 26, 2026. Not a client incident or production deployment.

A signed event reached a TypeScript/Fastify handler. The handler reserved its idempotency key before writing to a queue. If that write failed, the reservation survived. A retry could receive a duplicate acknowledgement even though no job existed.

## What I verified
I injected a queue failure into the actual handler from the public Reliable Webhook Worker sample, commit 1dcc011, using mock Redis and queue dependencies. First request returned HTTP 500. Retrying after recovery returned HTTP 202 with duplicate=true, with zero jobs stored. This reproduces a concrete failure mode rather than a theoretical claim.

## Isolated repair candidate
I removed the separate reservation from the acceptance path, using the queue and deterministic job ID as the acceptance authority. Existing jobs are checked before enqueueing; a stable queue ID handles overlapping submissions. The sample's completed-job age limit was increased to seven days and the count cap removed. In the fault-injection harness, failed pre-write retry stored one job; a lost acknowledgement after a successful write was recognized on retry; 20 concurrent mock requests mapped to one job identity. The two modified source files were typechecked; six existing unit tests and three new mock-backed handler tests passed.

| Scenario | Observed result |
|---|---|
| Original handler: queue failure then retry | 500 -> 202 duplicate, 0 jobs |
| Candidate: queue fails before write | 500 -> 202, 1 stored mock job |
| Candidate: lost acknowledgement after write | 500 -> 202 duplicate, 1 stored mock job |
| Candidate: concurrent mock requests | 20 requests, 1 mock job identity |
| Candidate: test and type check | 9/9 tests, TypeScript pass |

## Boundaries
This is a local repair candidate, not an applied production fix or an exactly-once delivery guarantee. Redis/BullMQ were mocked for the new tests, and no live Redis integration run was completed today. Under concurrent requests, the informational duplicate flag may not distinguish which request first enqueued. Retention and Redis durability must be validated, including replay after job removal, memory budget, downstream side-effect idempotency, and queue failover. A production rollout requires real integration tests and an agreed retention/durability policy. No customer data or customer results are included.

## Scope of a paid repair engagement
Reproduce one existing failure, trace the acceptance boundary, agree the invariant, implement the smallest safe patch, validate on the actual stack, and deliver tests and handoff notes. No speculative rewrite or unsupported reliability promises.

Public baseline: https://github.com/MJszeineddine/reliable-webhook-worker (main baseline; experimental candidate is on branch authority-proof-20261226).

Publication note: remote main at 04216478778990a4b716ed65928d87f840eef146 was checked against the original local source and test files before publishing. No change is made to main.

## December 28 verification and dependency update

The first public CI run executed the three additional recovery tests against actual Redis/BullMQ: 16 tests passed, one Redis-unavailable fallback was intentionally skipped. The injected failures occurred before and after a real queue write, and twenty simultaneous signed requests produced a single waiting job. [Inspect CI run 52292775907](https://github.com/MJszeineddine/reliable-webhook-worker/actions/runs/52292775907). That run failed its separate dependency security audit; it was not a green overall build.

The experimental branch upgrades affected dependencies, requires Node 22.12+, and was checked with a full dependency audit locally. The existing CI workflow retains its production dependency audit. Local full audit returned zero known vulnerabilities; local TypeScript lint and build passed. The Mac's Node 20 runtime is below the updated test runner requirement, so the complete updated compatibility suite must be verified on GitHub CI. The experimental branch is not approved for production and has not been merged.

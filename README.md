# lettings-ops-agent

Multi-service UK lettings workflow automation prototype built with a **TypeScript / Node.js (`Fastify`)** orchestration layer, **PostgreSQL 16** idempotency and concurrency state store, a **Python / `FastAPI`** confidence, prompt-injection, and UK lettings policy risk-gate service, and a **`pytest`** golden dataset & contract evaluation harness.

## Request & Guardrail Architecture

```text
Client Request (POST /v1/lettings/workflows/execute + Idempotency-Key + X-Tenant-Scope)
       │
       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ TypeScript / Fastify Orchestrator (src/server.ts, src/routes/workflow.ts)│
│  1. Fail-fast payload validation (before touching PostgreSQL)            │
│  2. Canonical deep-sorted SHA-256 request hashing                       │
│  3. PostgreSQL 16 atomic claim (INSERT ON CONFLICT + SELECT FOR UPDATE) │
│     • Completed match  ──► 200 Replay (X-Idempotency-Replayed: true)    │
│     • Payload mismatch ──► 409 Conflict                                 │
│     • Fresh in_progress ─► 409 Conflict (active worker lock)            │
│     • Stale in_progress ─► Atomic lease takeover (crash recovery)       │
└────────────────────────────────────┬────────────────────────────────────┘
                                     │    HTTP POST /v1/risk-gate/evaluate
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Python / FastAPI Risk-Gate Service (eval_guardrail_service/risk_gate.py)│
│  1. Pre-sanitize ASCII control chars (blocks obfuscated injection)      │
│  2. Regex prompt-injection & exfiltration/bypass detection              │
│  3. UK lettings policy & confidence thresholds ──► allow | hitl | block │
└─────────────────────────────────────────────────────────────────────────┘
```

## Core Components

* **TypeScript / Fastify Orchestrator (`src/server.ts`, `src/routes/workflow.ts`, `src/router/deterministicRouter.ts`):** Validates incoming workflow payloads fail-fast, enforces `Idempotency-Key` and `X-Tenant-Scope` headers, calls the risk-gate service with an `AbortController` timeout, and executes deterministic UK lettings workflow outcomes (`completed`, `queued_for_human_review`, `blocked`).

* **PostgreSQL 16 Idempotency Store (`db/migrations/005_idempotency_and_concurrency.sql`, `src/db/idempotencyRepo.ts`):** Computes order-invariant SHA-256 request hashes, claims keys atomically with `INSERT ... ON CONFLICT DO NOTHING` + `SELECT ... FOR UPDATE`, returns `409 Conflict` on payload drift or active `in_progress` collisions, reclaims stale `in_progress` leases (`staleLeaseSeconds`) after worker crashes, and replays cached `JSONB` responses on completed duplicates.

* **Python / FastAPI Risk-Gate Service (`eval_guardrail_service/risk_gate.py`):** Pre-strips control characters (`\x00-\x1f`) prior to regex evaluation so obfuscated injection attempts cannot bypass detection, blocks prompt-injection attempts on high-impact workflows, and enforces human-in-the-loop (HITL) escalation thresholds.

* **Golden & Contract Evaluation Harness (`tests/golden/lettings_golden.json`, `tests/test_milestone5_risk_gate.py`):** Runs **16 `pytest` checks** covering UK lettings golden cases, control-character injection obfuscation, high-impact HITL confidence boundaries, canonical hash order invariance, PostgreSQL schema constraints, and orchestrator stale-lease/validation contracts.

## Risk-Gate Policy Matrix

| Scenario / Workflow Rule | Injection Detected | Confidence Condition | Decision | Orchestrator Status |
| :--- | :---: | :---: | :---: | :---: |
| High-impact (`deposit_action`, `eviction_notice`, `rent_increase_notice`) | Yes | Any | `block` | `blocked` |
| Standard workflow (`viewing_booking`, `maintenance_triage`, `tenancy_query`) | Yes | Any | `require_human_review` | `queued_for_human_review` |
| High-impact workflow (`deposit_action`, `eviction_notice`, `rent_increase_notice`) | No | `< 0.90` | `require_human_review` | `queued_for_human_review` |
| Standard workflow | No | `< threshold` (`0.75`) | `require_human_review` | `queued_for_human_review` |
| Clean policy & confidence pass | No | `>= threshold` | `allow` | `completed` |

## Running Tests & Stack

```bash
# 1. Run golden dataset, guardrail & schema contract tests (16 tests)
pytest -v

# 2. Type-check the Fastify / TypeScript orchestrator
npm install
npm run typecheck

# 3. Start PostgreSQL 16, FastAPI risk-gate, and Fastify orchestrator via Docker Compose
docker compose up --build
```

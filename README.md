# lettings-ops-agent

Multi-service UK lettings workflow automation prototype built with a TypeScript / Node.js (Fastify) orchestration layer, PostgreSQL 16 idempotency and concurrency state store, a Python / FastAPI confidence, prompt-injection, and UK lettings policy risk-gate service, and a pytest golden dataset evaluation harness.

## Architecture Overview

- TypeScript / Fastify Orchestrator (src/server.ts, src/routes/workflow.ts, src/router/deterministicRouter.ts): Handles POST /v1/lettings/workflows/execute, enforces Idempotency-Key and x-tenant-scope, calls the risk-gate service over HTTP, and executes deterministic UK lettings workflow outcomes (allow, require_human_review, block).
- PostgreSQL 16 Idempotency Store (db/migrations/005_idempotency_and_concurrency.sql, src/db/idempotencyRepo.ts): Computes canonical SHA-256 request hashes, claims keys atomically with INSERT ... ON CONFLICT DO NOTHING + SELECT ... FOR UPDATE, returns 409 Conflict on payload drift or active in_progress collisions, and replays cached JSONB responses on completed duplicates.
- Python / FastAPI Risk-Gate Service (eval_guardrail_service/risk_gate.py): Sanitizes control characters, detects prompt-injection attempts, and applies UK lettings high-impact policy rules (deposit_action, eviction_notice, rent_increase_notice).
- Golden Evaluation Harness (tests/golden/lettings_golden.json, tests/test_milestone5_risk_gate.py): Runs pytest checks across UK lettings edge cases, sanitization, and canonical payload hash invariance.

## Running Tests

pytest -v

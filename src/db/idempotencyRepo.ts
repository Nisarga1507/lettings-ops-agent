import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";

export type IdempotencyStatus = "in_progress" | "completed" | "failed";

export interface IdempotencyRecord {
  id: string;
  tenant_scope: string;
  idempotency_key: string;
  request_hash: string;
  status: IdempotencyStatus;
  http_status: number | null;
  response_payload: unknown;
  locked_at: string | null;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    const sorted: Record<string, unknown> = {};
    for (const [key, val] of entries) {
      sorted[key] = sortKeysDeep(val);
    }
    return sorted;
  }
  return value;
}

export function canonicalizeAndHash(method: string, path: string, body: unknown): string {
  const canonical = JSON.stringify({
    method: method.toUpperCase(),
    path,
    body: sortKeysDeep(body ?? null),
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export type AcquireIdempotencyResult =
  | { kind: "acquired"; recordId: string; reclaimedStaleLease?: boolean }
  | { kind: "replay"; httpStatus: number; payload: unknown }
  | { kind: "conflict"; statusCode: number; reason: string };

export async function beginIdempotentAction(
  pool: Pool,
  params: {
    tenantScope: string;
    idempotencyKey: string;
    requestHash: string;
    workerId: string;
    staleLeaseSeconds?: number;
  }
): Promise<AcquireIdempotencyResult> {
  const staleLeaseMs = Math.max(1, params.staleLeaseSeconds ?? 30) * 1000;
  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");

    const inserted = await client.query<IdempotencyRecord>(
      `
      INSERT INTO idempotency_keys (
        tenant_scope, idempotency_key, request_hash, status, locked_by, locked_at
      )
      VALUES ($1, $2, $3, 'in_progress', $4, NOW())
      ON CONFLICT (tenant_scope, idempotency_key) DO NOTHING
      RETURNING id, tenant_scope, idempotency_key, request_hash, status, http_status, response_payload, locked_at
      `,
      [params.tenantScope, params.idempotencyKey, params.requestHash, params.workerId]
    );

    if (inserted.rows.length > 0) {
      await client.query("COMMIT");
      return { kind: "acquired", recordId: inserted.rows[0].id };
    }

    const locked = await client.query<IdempotencyRecord>(
      `
      SELECT id, tenant_scope, idempotency_key, request_hash, status, http_status, response_payload, locked_at
      FROM idempotency_keys
      WHERE tenant_scope = $1 AND idempotency_key = $2
      FOR UPDATE
      `,
      [params.tenantScope, params.idempotencyKey]
    );

    const existing = locked.rows[0];
    if (!existing) {
      await client.query("ROLLBACK");
      return { kind: "conflict", statusCode: 409, reason: "Idempotency record not found." };
    }

    if (existing.request_hash !== params.requestHash) {
      await client.query("COMMIT");
      return {
        kind: "conflict",
        statusCode: 409,
        reason: "Idempotency-Key reused with a different request payload.",
      };
    }

    if (existing.status === "completed") {
      await client.query("COMMIT");
      return {
        kind: "replay",
        httpStatus: existing.http_status ?? 200,
        payload: existing.response_payload,
      };
    }

    if (existing.status === "in_progress") {
      const lockedAtMs = existing.locked_at ? Date.parse(existing.locked_at) : Number.NaN;
      const isStaleLease =
        Number.isFinite(lockedAtMs) && Date.now() - lockedAtMs >= staleLeaseMs;

      if (!isStaleLease) {
        await client.query("COMMIT");
        return {
          kind: "conflict",
          statusCode: 409,
          reason: "A workflow request with this Idempotency-Key is already in progress.",
        };
      }

      await client.query(
        `
        UPDATE idempotency_keys
        SET status = 'in_progress',
            locked_by = $2,
            locked_at = NOW(),
            error_detail = NULL,
            updated_at = NOW()
        WHERE id = $1
        `,
        [existing.id, params.workerId]
      );
      await client.query("COMMIT");
      return { kind: "acquired", recordId: existing.id, reclaimedStaleLease: true };
    }

    await client.query(
      `
      UPDATE idempotency_keys
      SET status = 'in_progress',
          locked_by = $2,
          locked_at = NOW(),
          error_detail = NULL,
          updated_at = NOW()
      WHERE id = $1
      `,
      [existing.id, params.workerId]
    );
    await client.query("COMMIT");
    return { kind: "acquired", recordId: existing.id };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function markIdempotentCompleted(
  pool: Pool,
  recordId: string,
  httpStatus: number,
  responsePayload: unknown
): Promise<void> {
  await pool.query(
    `
    UPDATE idempotency_keys
    SET status = 'completed',
        http_status = $2,
        response_payload = $3::jsonb,
        updated_at = NOW()
    WHERE id = $1
    `,
    [recordId, httpStatus, JSON.stringify(responsePayload)]
  );
}

export async function markIdempotentFailed(
  pool: Pool,
  recordId: string,
  errorDetail: string
): Promise<void> {
  await pool.query(
    `
    UPDATE idempotency_keys
    SET status = 'failed',
        error_detail = $2,
        updated_at = NOW()
    WHERE id = $1
    `,
    [recordId, errorDetail]
  );
}

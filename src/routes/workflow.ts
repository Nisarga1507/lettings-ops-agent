import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  beginIdempotentAction,
  canonicalizeAndHash,
  markIdempotentCompleted,
  markIdempotentFailed,
} from "../db/idempotencyRepo.js";

export interface LettingsWorkflowRequest {
  workflow_type: "viewing_booking" | "maintenance_triage" | "tenancy_query" | "deposit_action";
  property_id: string;
  tenancy_id?: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export interface WorkflowRouteDeps {
  pgPool: Pool;
  executeWorkflow: (
    payload: LettingsWorkflowRequest,
    context: { tenantScope: string; idempotencyKey: string }
  ) => Promise<Record<string, unknown>>;
}

export async function registerWorkflowRoutes(
  app: FastifyInstance,
  deps: WorkflowRouteDeps
): Promise<void> {
  app.post<{ Body: LettingsWorkflowRequest }>(
    "/v1/lettings/workflows/execute",
    async (request: FastifyRequest<{ Body: LettingsWorkflowRequest }>, reply: FastifyReply) => {
      const rawKey = request.headers["idempotency-key"];
      const idempotencyKey = typeof rawKey === "string" ? rawKey.trim() : "";
      if (!idempotencyKey) {
        return reply.code(400).send({
          error: "missing_idempotency_key",
          message: "Idempotency-Key header is required for workflow execution.",
        });
      }

      const rawTenant = request.headers["x-tenant-scope"];
      const tenantScope =
        typeof rawTenant === "string" && rawTenant.trim()
          ? rawTenant.trim()
          : "uk_lettings_default";

      const requestHash = canonicalizeAndHash(
        request.method,
        request.url,
        request.body
      );

      const claim = await beginIdempotentAction(deps.pgPool, {
        tenantScope,
        idempotencyKey,
        requestHash,
        workerId: `fastify-${process.pid}`,
      });

      if (claim.kind === "conflict") {
        return reply.code(claim.statusCode).send({
          error: "idempotency_conflict",
          message: claim.reason,
        });
      }

      if (claim.kind === "replay") {
        reply.header("X-Idempotency-Replayed", "true");
        return reply.code(claim.httpStatus).send(claim.payload);
      }

      try {
        const result = await deps.executeWorkflow(request.body, {
          tenantScope,
          idempotencyKey,
        });
        await markIdempotentCompleted(deps.pgPool, claim.recordId, 200, result);
        reply.header("X-Idempotency-Replayed", "false");
        return reply.code(200).send(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unhandled workflow execution error";
        await markIdempotentFailed(deps.pgPool, claim.recordId, message).catch(() => {});
        request.log.error({ err, idempotencyKey, tenantScope }, "Lettings workflow execution failed");
        return reply.code(500).send({
          error: "workflow_execution_failed",
          message,
        });
      }
    }
  );
}

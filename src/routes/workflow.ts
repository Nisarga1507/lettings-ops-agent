import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  beginIdempotentAction,
  canonicalizeAndHash,
  markIdempotentCompleted,
  markIdempotentFailed,
} from "../db/idempotencyRepo.js";

const ALLOWED_WORKFLOW_TYPES = new Set([
  "viewing_booking",
  "maintenance_triage",
  "tenancy_query",
  "deposit_action",
]);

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

export function validateWorkflowRequest(body: unknown): string | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return "Request body must be a JSON object.";
  }
  const candidate = body as Record<string, unknown>;
  if (
    typeof candidate.workflow_type !== "string" ||
    !ALLOWED_WORKFLOW_TYPES.has(candidate.workflow_type)
  ) {
    return "workflow_type must be one of viewing_booking, maintenance_triage, tenancy_query, deposit_action.";
  }
  if (typeof candidate.property_id !== "string" || candidate.property_id.trim().length === 0) {
    return "property_id must be a non-empty string.";
  }
  if (typeof candidate.message !== "string" || candidate.message.trim().length === 0) {
    return "message must be a non-empty string.";
  }
  if (
    candidate.tenancy_id !== undefined &&
    candidate.tenancy_id !== null &&
    typeof candidate.tenancy_id !== "string"
  ) {
    return "tenancy_id must be a string when provided.";
  }
  if (
    candidate.metadata !== undefined &&
    (candidate.metadata === null ||
      typeof candidate.metadata !== "object" ||
      Array.isArray(candidate.metadata))
  ) {
    return "metadata must be a plain JSON object when provided.";
  }
  return null;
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

      const validationError = validateWorkflowRequest(request.body);
      if (validationError) {
        return reply.code(400).send({
          error: "invalid_workflow_request",
          message: validationError,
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

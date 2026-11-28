import type { LettingsWorkflowRequest } from "../routes/workflow.js";

export type RiskDecision = "allow" | "require_human_review" | "block";

export interface RiskGateEvaluation {
  decision: RiskDecision;
  risk_score: number;
  injection_detected: boolean;
  reason_codes: string[];
  sanitized_message: string;
}

export interface DeterministicRouterConfig {
  riskGateUrl: string;
  requestTimeoutMs?: number;
}

export function computeDeterministicConfidence(payload: LettingsWorkflowRequest): number {
  const explicit = payload.metadata?.router_confidence;
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    return Math.max(0, Math.min(1, explicit));
  }
  const trimmedLen = payload.message.trim().length;
  if (trimmedLen === 0) {
    return 0.2;
  }
  if (payload.workflow_type === "deposit_action") {
    return trimmedLen >= 40 ? 0.92 : 0.78;
  }
  return trimmedLen >= 20 ? 0.9 : 0.65;
}

export function createDeterministicWorkflowExecutor(config: DeterministicRouterConfig) {
  const timeoutMs = config.requestTimeoutMs ?? 3000;

  return async function executeWorkflow(
    payload: LettingsWorkflowRequest,
    context: { tenantScope: string; idempotencyKey: string }
  ): Promise<Record<string, unknown>> {
    const confidence = computeDeterministicConfidence(payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let riskEval: RiskGateEvaluation;
    try {
      const response = await fetch(`${config.riskGateUrl.replace(/\/+$/, "")}/v1/risk-gate/evaluate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workflow_type: payload.workflow_type,
          message: payload.message,
          confidence,
          metadata: {
            ...(payload.metadata ?? {}),
            property_id: payload.property_id,
            tenancy_id: payload.tenancy_id ?? null,
            tenant_scope: context.tenantScope,
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(`Risk-gate responded with ${response.status}: ${errorBody}`);
      }

      riskEval = (await response.json()) as RiskGateEvaluation;
    } finally {
      clearTimeout(timer);
    }

    if (riskEval.decision === "block") {
      return {
        status: "blocked",
        workflow_type: payload.workflow_type,
        property_id: payload.property_id,
        idempotency_key: context.idempotencyKey,
        risk_gate: riskEval,
        tool_executed: null,
      };
    }

    if (riskEval.decision === "require_human_review") {
      return {
        status: "queued_for_human_review",
        workflow_type: payload.workflow_type,
        property_id: payload.property_id,
        idempotency_key: context.idempotencyKey,
        risk_gate: riskEval,
        tool_executed: null,
      };
    }

    return {
      status: "completed",
      workflow_type: payload.workflow_type,
      property_id: payload.property_id,
      tenancy_id: payload.tenancy_id ?? null,
      idempotency_key: context.idempotencyKey,
      risk_gate: riskEval,
      tool_executed: {
        action: `deterministic_${payload.workflow_type}`,
        message: riskEval.sanitized_message,
      },
    };
  };
}

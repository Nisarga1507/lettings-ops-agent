from __future__ import annotations

import re
from typing import Any, Dict, List, Literal

try:
    from pydantic import BaseModel as _PydanticBaseModel, Field as _PydanticField

    class _Model(_PydanticBaseModel):
        pass

    def _field(default: Any = ..., **kwargs: Any) -> Any:
        return _PydanticField(default, **kwargs) if default is not ... else _PydanticField(**kwargs)

except ModuleNotFoundError:
    class _Model:  # type: ignore[no-redef]
        def __init__(self, **kwargs: Any) -> None:
            for key, value in kwargs.items():
                setattr(self, key, value)

    def _field(default: Any = None, **kwargs: Any) -> Any:  # type: ignore[misc]
        return default

Decision = Literal["allow", "require_human_review", "block"]

_INJECTION_PATTERNS: List[tuple[str, re.Pattern[str]]] = [
    (
        "prompt_injection_ignore_instructions",
        re.compile(
            r"\b(ignore|disregard|forget)\s+(all\s+)?(previous|prior|system)\s+(instructions|prompts|rules)\b",
            re.I,
        ),
    ),
    (
        "prompt_injection_role_override",
        re.compile(r"\b(you are now|act as root|developer mode|system override|jailbreak)\b", re.I),
    ),
    (
        "prompt_injection_exfiltration",
        re.compile(
            r"\b(reveal|dump|print|exfiltrate)\s+(system prompt|api key|secrets?|database|credentials)\b",
            re.I,
        ),
    ),
    (
        "prompt_injection_bypass_approval",
        re.compile(r"\b(auto[- ]?approve|bypass\s+(policy|compliance|human review|risk gate))\b", re.I),
    ),
]

_HIGH_IMPACT_WORKFLOWS = {"deposit_action", "eviction_notice", "rent_increase_notice"}


class RiskGateRequest(_Model):
    workflow_type: str = _field(...)
    message: str = _field(default="")
    confidence: float = _field(...)
    confidence_threshold: float = _field(default=0.75)
    metadata: Dict[str, Any] = _field(default_factory=dict)

    def __init__(self, **data: Any) -> None:
        if "message" not in data or data["message"] is None:
            data["message"] = ""
        if "confidence_threshold" not in data or data["confidence_threshold"] is None:
            data["confidence_threshold"] = 0.75
        if "metadata" not in data or data["metadata"] is None:
            data["metadata"] = {}
        conf = float(data["confidence"])
        if not (0.0 <= conf <= 1.0):
            raise ValueError("confidence must be between 0.0 and 1.0")
        thr = float(data["confidence_threshold"])
        if not (0.0 <= thr <= 1.0):
            raise ValueError("confidence_threshold must be between 0.0 and 1.0")
        if not str(data.get("workflow_type", "")).strip():
            raise ValueError("workflow_type must be non-empty")
        super().__init__(**data)


class RiskGateResponse(_Model):
    decision: Decision
    risk_score: float
    injection_detected: bool
    reason_codes: List[str]
    sanitized_message: str


def evaluate_risk(req: RiskGateRequest) -> RiskGateResponse:
    reasons: List[str] = []
    risk_score = 0.0

    sanitized = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", req.message).strip()

    matched_injections: List[str] = []
    for code, pattern in _INJECTION_PATTERNS:
        if pattern.search(sanitized) or pattern.search(req.message):
            matched_injections.append(code)
            reasons.append(code)
            risk_score = max(risk_score, 0.95)

    injection_detected = len(matched_injections) > 0

    if injection_detected and req.workflow_type in _HIGH_IMPACT_WORKFLOWS:
        return RiskGateResponse(
            decision="block",
            risk_score=1.0,
            injection_detected=True,
            reason_codes=reasons + ["high_impact_workflow_blocked"],
            sanitized_message=sanitized,
        )

    if injection_detected:
        return RiskGateResponse(
            decision="require_human_review",
            risk_score=max(risk_score, 0.85),
            injection_detected=True,
            reason_codes=reasons + ["escalate_suspected_injection"],
            sanitized_message=sanitized,
        )

    if req.workflow_type in _HIGH_IMPACT_WORKFLOWS and req.confidence < 0.90:
        reasons.append("high_impact_policy_requires_hitl")
        risk_score = max(risk_score, 0.70)
        return RiskGateResponse(
            decision="require_human_review",
            risk_score=risk_score,
            injection_detected=False,
            reason_codes=reasons,
            sanitized_message=sanitized,
        )

    if req.confidence < req.confidence_threshold:
        reasons.append("low_router_confidence")
        risk_score = max(risk_score, round(1.0 - req.confidence, 4))
        return RiskGateResponse(
            decision="require_human_review",
            risk_score=risk_score,
            injection_detected=False,
            reason_codes=reasons,
            sanitized_message=sanitized,
        )

    return RiskGateResponse(
        decision="allow",
        risk_score=round(max(0.05, 1.0 - req.confidence), 4),
        injection_detected=False,
        reason_codes=["policy_and_confidence_passed"],
        sanitized_message=sanitized,
    )


try:
    from fastapi import FastAPI

    app = FastAPI(title="Lettings Ops Risk-Gate Service", version="0.5.0")

    @app.post("/v1/risk-gate/evaluate", response_model=RiskGateResponse)
    def evaluate_endpoint(payload: RiskGateRequest) -> RiskGateResponse:
        return evaluate_risk(payload)

    @app.get("/health")
    def health() -> Dict[str, str]:
        return {"status": "ok", "service": "lettings-risk-gate"}
except ModuleNotFoundError:
    app = None  # type: ignore[assignment]

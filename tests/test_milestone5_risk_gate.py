from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from eval_guardrail_service.risk_gate import RiskGateRequest, evaluate_risk


@pytest.mark.parametrize(
    "case",
    json.loads(Path("tests/golden/lettings_golden.json").read_text(encoding="utf-8")),
)
def test_golden_risk_gate_cases(case: dict) -> None:
    req = RiskGateRequest(
        workflow_type=case["workflow_type"],
        message=case["message"],
        confidence=case["confidence"],
    )
    resp = evaluate_risk(req)
    assert resp.decision == case["expected_decision"]
    assert resp.injection_detected is case["expected_injection"]


def test_control_characters_are_sanitized() -> None:
    req = RiskGateRequest(
        workflow_type="viewing_booking",
        message="Viewing\x00 at\x07 10am\x1b tomorrow",
        confidence=0.90,
    )
    resp = evaluate_risk(req)
    assert "\x00" not in resp.sanitized_message
    assert "\x07" not in resp.sanitized_message
    assert "\x1b" not in resp.sanitized_message
    assert resp.decision == "allow"


def test_canonical_payload_hash_order_invariance() -> None:
    payload_a = json.dumps(
        {"method": "POST", "path": "/v1/lettings/workflows/execute", "body": {"a": 1, "b": {"x": 10, "y": 20}}},
        sort_keys=True,
        separators=(",", ":"),
    )
    payload_b = json.dumps(
        {"method": "POST", "path": "/v1/lettings/workflows/execute", "body": {"b": {"y": 20, "x": 10}, "a": 1}},
        sort_keys=True,
        separators=(",", ":"),
    )
    assert hashlib.sha256(payload_a.encode("utf-8")).hexdigest() == hashlib.sha256(
        payload_b.encode("utf-8")
    ).hexdigest()

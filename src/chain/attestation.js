import {
  conflict, hexDigest, identifier, list, malformed, recordAllow, selection, Problem,
} from '../wire/fields.js';
import { COVERAGE_REQUIREMENTS, requireCapability } from '../wire/registry.js';
import { evaluateLeg } from './observations.js';

export function coverageFields(value, registry) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    malformed('review.coverage must be an object');
  }
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, 'regimeId') || !Object.hasOwn(value, 'requirements')) {
    malformed('review.coverage must contain exactly regimeId, requirements');
  }
  const regimeId = identifier(value.regimeId, 'review.coverage.regimeId');
  if (!registry.regimes.has(regimeId)) {
    malformed('review.coverage references an unregistered regime: ' + regimeId);
  }
  const requirements = list(value.requirements, 1, COVERAGE_REQUIREMENTS.length, 'review.coverage.requirements')
    .map((requirement) => selection(requirement, COVERAGE_REQUIREMENTS, 'review.coverage.requirements'));
  if (new Set(requirements).size !== requirements.length) {
    malformed('review.coverage.requirements contains duplicates');
  }
  return { regimeId, requirements };
}

function reviewFields(value, registry) {
  recordAllow(value, ['requestId', 'sealDigest', 'decision', 'note'],
    ['requestId', 'sealDigest', 'decision', 'note', 'coverage'], 'review');
  if (typeof value.note !== 'string' || value.note.length > 240 || /[\p{Cc}\p{Cs}]/u.test(value.note)) {
    malformed('review note must be at most 240 characters without control characters');
  }
  const decision = selection(value.decision, ['approve', 'hold'], 'review.decision');
  if (decision === 'hold' && !value.note.trim()) {
    malformed('a hold requires a reason');
  }
  return {
    requestId: identifier(value.requestId, 'review.requestId'),
    sealDigest: hexDigest(value.sealDigest, 'review.sealDigest'),
    decision,
    note: value.note,
    coverage: value.coverage === undefined ? null : coverageFields(value.coverage, registry),
  };
}

export function reviewView(review) {
  if (!review) return null;
  let coverage;
  if (review.coverage) {
    if (typeof review.coverage === 'string') {
      try {
        coverage = JSON.parse(review.coverage);
      } catch {
        coverage = undefined;
      }
    } else {
      coverage = review.coverage;
    }
  }
  const view = {
    requestId: review.request_id ?? review.requestId,
    operator: review.operator,
    site: review.site,
    sealDigest: review.seal_digest ?? review.sealDigest,
    decision: review.decision,
    note: review.note,
    recordedAt: review.recorded_at ?? review.recordedAt,
  };
  if (coverage) {
    view.coverage = coverage;
  }
  return view;
}

function sameCoverage(left, right) {
  const normalizedLeft = left ?? null;
  const normalizedRight = right ?? null;
  if (!normalizedLeft || !normalizedRight) return normalizedLeft === normalizedRight;
  return normalizedLeft.regimeId === normalizedRight.regimeId &&
    JSON.stringify([...normalizedLeft.requirements].sort()) ===
      JSON.stringify([...normalizedRight.requirements].sort());
}

export function recordReview(ledger, shipment, legId, operator, payload, now, registry) {
  const leg = shipment.legsById.get(legId);
  if (!leg) {
    throw new Problem(404, 'leg_not_found', 'shipment leg was not found');
  }
  requireCapability(operator, 'witness', new Set([leg.to]));
  const proposed = reviewFields(payload, registry);
  return ledger.write(() => {
    const existing = reviewView(ledger.review(shipment.id, leg.id));
    if (existing) {
      if (existing.requestId === proposed.requestId && existing.operator === operator.id &&
          existing.sealDigest === proposed.sealDigest && existing.decision === proposed.decision &&
          existing.note === proposed.note && sameCoverage(existing.coverage, proposed.coverage)) {
        return { replayed: true, review: existing };
      }
      conflict('review_already_recorded', 'the witness decision for this leg is immutable');
    }
    if (now < leg.endsAt) {
      conflict('review_before_arrival', 'the leg observation window must end before the arrival witness');
    }
    const assessment = evaluateLeg(ledger, shipment, leg);
    if (assessment.evidence.sealDigest !== proposed.sealDigest) {
      conflict('review_wrong_seal', 'the witness must cite the canonical seal of this leg');
    }
    if (!assessment.verifiable) {
      conflict('review_evidence_unverified', 'the witness requires a complete verified manifest', {
        reasons: assessment.reasons,
      });
    }
    const review = ledger.saveReview(shipment.id, leg.id, {
      ...proposed,
      operator: operator.id,
      site: operator.site,
      recordedAt: now,
    });
    ledger.appendAudit(shipment.id, 'review_recorded', operator.id, now, {
      legId,
      decision: proposed.decision,
      sealDigest: proposed.sealDigest,
      requestId: proposed.requestId,
      coverage: proposed.coverage ?? null,
    });
    return { replayed: false, review: reviewView(review) };
  });
}

import { Problem, conflict, identifier, recordAllow, timestamp } from '../wire/fields.js';

export function activationFields(value) {
  recordAllow(value, ['requestId', 'regimeId', 'effectiveAt'],
    ['requestId', 'regimeId', 'effectiveAt'], 'regime activation');
  return {
    requestId: identifier(value.requestId, 'activation.requestId'),
    regimeId: identifier(value.regimeId, 'activation.regimeId'),
    effectiveAt: timestamp(value.effectiveAt, 'activation.effectiveAt'),
  };
}

export function activationView(row) {
  if (!row) return null;
  return {
    id: row.id,
    requestId: row.request_id,
    site: row.site,
    regimeId: row.regime,
    operator: row.operator,
    effectiveAt: row.effective_at,
    activatedAt: row.activated_at,
  };
}

export function activateRegime(ledger, registry, shipment, operator, payload, now) {
  const proposed = activationFields(payload);
  if (!registry.regimes.has(proposed.regimeId)) {
    throw new Problem(404, 'regime_not_found', 'the registered regime version was not found');
  }
  return ledger.write(() => {
    const existing = ledger.activationByRequest(shipment.id, proposed.requestId);
    if (existing) {
      if (existing.operator !== operator.id || existing.site !== operator.site ||
          existing.regime !== proposed.regimeId || existing.effective_at !== proposed.effectiveAt) {
        conflict('activation_request_conflict', 'the request ID is already bound to different activation details');
      }
      return { replayed: true, activation: activationView(existing) };
    }
    const row = ledger.saveActivation(shipment.id, {
      ...proposed,
      site: operator.site,
      operator: operator.id,
      activatedAt: now,
    });
    ledger.appendAudit(shipment.id, 'regime_activated', operator.id, now, {
      requestId: proposed.requestId,
      site: operator.site,
      regimeId: proposed.regimeId,
      effectiveAt: proposed.effectiveAt,
    });
    return { replayed: false, activation: activationView(row) };
  });
}

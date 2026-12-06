import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGateway } from '../src/gateway.js';
import { readRegistry } from '../src/wire/registry.js';
import { verifyHistoricalEvidence } from '../src/release/verify.js';
import { statementDigest } from '../src/wire/envelope.js';
import { requestGateway, listenLocally, closeServer } from '../samples/client.js';
import { gatewayServer } from '../src/local/http.js';
import {
  CLOCK_START, CONFLICT_SHIPMENT, DEST_EFFECTIVE_AT, DEST_REGIME, OK_SHIPMENT,
  ORIGIN_EFFECTIVE_AT, ORIGIN_REGIME, SEGMENT_REGIME, syntheticRegimeRoute,
} from '../samples/regime-route.js';
import { hasProblem } from './support.js';

function setupRegime(t, adjust) {
  const scenario = syntheticRegimeRoute();
  adjust?.(scenario.config);
  const folder = mkdtempSync(join(tmpdir(), 'regime-gateway-'));
  let now = CLOCK_START;
  const clock = () => now;
  const database = join(folder, 'ledger.sqlite');
  let gateway = createGateway({ config: scenario.config, database, clock });
  t.after(() => {
    gateway?.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return {
    ...scenario,
    folder,
    database,
    clock,
    get gateway() { return gateway; },
    advance: (ms) => { now += ms; },
    setNow: (value) => { now = value; },
    restart(config = scenario.config) {
      gateway.close();
      gateway = createGateway({ config, database, clock });
      return gateway;
    },
    originAuth: scenario.auth['origin-desk'],
    borderAuth: scenario.auth['border-desk'],
    arrivalAuth: scenario.auth['arrival-desk'],
    reliefAuth: scenario.auth['relief-desk'],
    otherAuth: scenario.auth['other-desk'],
    activate(auth, shipmentId, regimeId, requestId, effectiveAt) {
      return gateway.activateRegime(auth, shipmentId, {
        requestId, regimeId, effectiveAt: effectiveAt ?? CLOCK_START,
      });
    },
  };
}

function ingestLeg(ctx, shipmentId, legId, pattern = 'tight') {
  const { samples, seal } = ctx.messages(shipmentId, legId, pattern);
  for (const envelope of [seal, ...samples.toReversed()]) {
    assert.equal(ctx.gateway.ingest(envelope).disposition, 'accepted');
  }
  return seal;
}

function witnessLeg(ctx, shipmentId, legId, seal, fields = {}) {
  const leg = ctx.leg(shipmentId, legId);
  return ctx.gateway.review(ctx.auth[leg.to + '-desk'], shipmentId, legId, {
    requestId: 'review-' + shipmentId + '-' + legId,
    sealDigest: statementDigest(seal.statement),
    decision: 'approve',
    note: '',
    coverage: { regimeId: ORIGIN_REGIME, requirements: ['seal_integrity'] },
    ...fields,
  });
}

function prepareEvidence(ctx, shipmentId, patternByLeg = {}) {
  const seals = {};
  for (const legId of ['west', 'east']) {
    seals[legId] = ingestLeg(ctx, shipmentId, legId, patternByLeg[legId] ?? 'tight');
    witnessLeg(ctx, shipmentId, legId, seals[legId]);
  }
  return seals;
}

function prepareOkFlow(ctx) {
  prepareEvidence(ctx, OK_SHIPMENT);
  ctx.activate(ctx.originAuth, OK_SHIPMENT, ORIGIN_REGIME, 'act-ok-origin', ORIGIN_EFFECTIVE_AT);
  ctx.activate(ctx.arrivalAuth, OK_SHIPMENT, DEST_REGIME, 'act-ok-dest', DEST_EFFECTIVE_AT);
}

test('the registry catalogs versioned regimes with rule limits and applicability lists', (t) => {
  const ctx = setupRegime(t);
  const registry = readRegistry(ctx.config);
  assert.equal(registry.regimes.size, 3);
  assert.deepEqual([...registry.regimes.keys()], [ORIGIN_REGIME, DEST_REGIME, SEGMENT_REGIME]);
  const dest = registry.regimes.get(DEST_REGIME);
  assert.equal(dest.maxGapMs, 45_000);
  assert.equal(dest.maxExcursionMs, 20_000);
  assert.equal(ctx.config.shipments[0].category, 'frozen-meat');

  const change = (modify) => {
    const copy = structuredClone(ctx.config);
    modify(copy);
    return () => readRegistry(copy);
  };
  assert.throws(change((config) => { config.regimes[1].maxExcursionMs = -1; }), hasProblem('invalid_input', 400));
  assert.throws(change((config) => { config.regimes[0].maxGapMs = 0; }), hasProblem('invalid_input', 400));
  assert.throws(change((config) => { config.regimes[0].maxTemperatureMilliC = 10_000; }),
    hasProblem('invalid_input', 400));
  assert.throws(change((config) => { config.regimes[0].id = DEST_REGIME; }), hasProblem('invalid_input', 400));
  assert.throws(change((config) => { config.regimes[0].witnessRequirements = ['not-a-code']; }),
    hasProblem('invalid_input', 400));
  assert.throws(change((config) => { config.shipments[0].category = 'bad category!'; }),
    hasProblem('invalid_input', 400));
  assert.throws(change((config) => { delete config.regimes[1]; config.regimes[0].standard = 'bad:code!'; }),
    hasProblem('invalid_input', 400));
});

test('regime activation is a scoped, idempotent station act with replay and restart persistence', (t) => {
  const ctx = setupRegime(t);
  assert.throws(
    () => ctx.activate(ctx.reliefAuth, CONFLICT_SHIPMENT, ORIGIN_REGIME, 'act-1', ORIGIN_EFFECTIVE_AT),
    hasProblem('operator_scope_denied', 403),
  );
  assert.throws(
    () => ctx.activate(ctx.otherAuth, CONFLICT_SHIPMENT, ORIGIN_REGIME, 'act-1', ORIGIN_EFFECTIVE_AT),
    hasProblem('operator_scope_denied', 403),
  );
  assert.throws(
    () => ctx.activate(ctx.originAuth, CONFLICT_SHIPMENT, 'reg-missing', 'act-x', ORIGIN_EFFECTIVE_AT),
    hasProblem('regime_not_found', 404),
  );

  const first = ctx.activate(ctx.originAuth, CONFLICT_SHIPMENT, ORIGIN_REGIME, 'act-origin-1', ORIGIN_EFFECTIVE_AT);
  assert.equal(first.replayed, false);
  assert.equal(first.activation.site, 'origin');
  assert.equal(first.activation.regimeId, ORIGIN_REGIME);
  assert.equal(first.activation.operator, 'origin-desk');
  assert.equal(first.activation.effectiveAt, ORIGIN_EFFECTIVE_AT);
  assert.equal(first.activation.activatedAt, CLOCK_START);

  const replay = ctx.activate(ctx.originAuth, CONFLICT_SHIPMENT, ORIGIN_REGIME, 'act-origin-1', ORIGIN_EFFECTIVE_AT);
  assert.deepEqual(replay, { replayed: true, activation: first.activation });

  assert.throws(
    () => ctx.activate(ctx.originAuth, CONFLICT_SHIPMENT, DEST_REGIME, 'act-origin-1', ORIGIN_EFFECTIVE_AT),
    hasProblem('activation_request_conflict', 409),
  );

  // A station may confirm a newer version later; selection follows effective time.
  ctx.activate(ctx.originAuth, CONFLICT_SHIPMENT, ORIGIN_REGIME, 'act-origin-old', ORIGIN_EFFECTIVE_AT);
  ctx.activate(ctx.originAuth, CONFLICT_SHIPMENT, DEST_REGIME, 'act-origin-new', CLOCK_START - 1_000);
  let report = ctx.gateway.regimeChecks(ctx.originAuth, CONFLICT_SHIPMENT, 'origin');
  assert.equal(report.stations[0].activation.requestId, 'act-origin-new');
  assert.equal(report.stations[0].regime.id, DEST_REGIME);
  ctx.setNow(ORIGIN_EFFECTIVE_AT + 1_000);
  report = ctx.gateway.regimeChecks(ctx.originAuth, CONFLICT_SHIPMENT, 'origin');
  assert.equal(report.stations[0].activation.requestId, 'act-origin-old');

  ctx.restart();
  const afterRestart = ctx.gateway.regimeChecks(ctx.originAuth, CONFLICT_SHIPMENT, 'origin');
  assert.equal(afterRestart.stations[0].activations.length, 3);
  const events = ctx.gateway.audit(ctx.originAuth, CONFLICT_SHIPMENT, 0, 100).entries;
  assert.equal(events.filter(({ event }) => event === 'regime_activated').length, 3);
});

test('the two stations get separated conclusions from the same signed evidence', (t) => {
  const ctx = setupRegime(t);
  prepareEvidence(ctx, CONFLICT_SHIPMENT, { east: 'conflict-east' });
  ctx.activate(ctx.originAuth, CONFLICT_SHIPMENT, ORIGIN_REGIME, 'act-origin', ORIGIN_EFFECTIVE_AT);

  const all = ctx.gateway.regimeChecks(ctx.originAuth, CONFLICT_SHIPMENT);
  assert.deepEqual(all.stations.map(({ site }) => site), ['origin', 'border', 'arrival']);
  const bySite = Object.fromEntries(all.stations.map((report) => [report.site, report]));
  assert.equal(bySite.origin.conclusion, 'compliant');
  assert.deepEqual(bySite.origin.satisfiedSegments, ['west', 'east']);
  assert.equal(bySite.border.conclusion, 'not_activated');
  assert.equal(bySite.arrival.conclusion, 'not_activated');

  const originEast = bySite.origin.segments.find(({ legId }) => legId === 'east');
  assert.equal(originEast.conclusion, 'compliant');
  const tempEpisode = originEast.conditions.excursions.temperature[0];
  assert.equal(tempEpisode.durationMs, 30_000);
  assert.equal(tempEpisode.limitMs, 90_000);
  assert.equal(tempEpisode.accepted, true);
  assert.equal(originEast.conditions.largestGapMs, 70_000);
  assert.equal(originEast.findings.length, 0);

  ctx.activate(ctx.arrivalAuth, CONFLICT_SHIPMENT, DEST_REGIME, 'act-dest', DEST_EFFECTIVE_AT);
  const dest = ctx.gateway.regimeChecks(ctx.arrivalAuth, CONFLICT_SHIPMENT, 'arrival').stations[0];
  assert.equal(dest.conclusion, 'non_compliant');
  assert.deepEqual(dest.satisfiedSegments, ['west']);
  assert.equal(dest.blockers.length, 1);
  assert.equal(dest.blockers[0].legId, 'east');
  const codes = dest.issues.map(({ code }) => code);
  assert.deepEqual(codes, ['observation_gap', 'temperature_excursion_too_long']);
  const gap = dest.issues.find(({ code }) => code === 'observation_gap');
  assert.equal(gap.afterSlot, 2);
  assert.equal(gap.gapMs, 70_000);
  assert.equal(gap.limitMs, 45_000);
  const excursion = dest.issues.find(({ code }) => code === 'temperature_excursion_too_long');
  assert.equal(excursion.startSlot, 1);
  assert.equal(excursion.endSlot, 2);
  assert.equal(excursion.durationMs, 30_000);
  assert.equal(excursion.limitMs, 20_000);
  assert.equal(excursion.peakValue, 14_300);

  // The origin conclusion is unchanged when the destination station re-queries.
  const originAgain = ctx.gateway.regimeChecks(ctx.arrivalAuth, CONFLICT_SHIPMENT, 'origin').stations[0];
  assert.equal(originAgain.conclusion, 'compliant');
  assert.equal(originAgain.regime.id, ORIGIN_REGIME);

  assert.throws(() => ctx.gateway.regimeChecks(undefined, CONFLICT_SHIPMENT), hasProblem('operator_auth_required', 401));
  assert.throws(() => ctx.gateway.regimeChecks(ctx.otherAuth, CONFLICT_SHIPMENT),
    hasProblem('operator_scope_denied', 403));
  assert.throws(() => ctx.gateway.regimeChecks(ctx.originAuth, CONFLICT_SHIPMENT, 'nowhere'),
    hasProblem('site_not_on_route', 404));
});

test('origin issuance freezes the standards used; destination redemption is blocked with the exact gap list', (t) => {
  const ctx = setupRegime(t);
  prepareEvidence(ctx, CONFLICT_SHIPMENT, { east: 'conflict-east' });
  ctx.activate(ctx.originAuth, CONFLICT_SHIPMENT, ORIGIN_REGIME, 'act-origin', ORIGIN_EFFECTIVE_AT);
  ctx.activate(ctx.arrivalAuth, CONFLICT_SHIPMENT, DEST_REGIME, 'act-dest', DEST_EFFECTIVE_AT);

  const issued = ctx.gateway.issue(ctx.originAuth, CONFLICT_SHIPMENT, {
    requestId: 'issue-conflict', ttlMs: 60_000,
  });
  assert.equal(issued.replayed, false);
  assert.equal(issued.permit.status, 'active');
  assert.deepEqual(issued.permit.standards.map(({ kind, id, standard, version }) => [kind, id, standard, version]), [
    ['transport_policy', 'transport-policy', 'registered-transport-policy', '1'],
    ['regime', ORIGIN_REGIME, 'GB/T 30134-2013', '2024-amd1'],
  ]);
  assert.equal(issued.regimeBasis.version, 'coldchain.regime-basis.v1');
  assert.equal(issued.regimeBasis.origin.conclusion, 'compliant');

  const permitId = issued.permit.id;
  const replayedIssue = ctx.gateway.issue(ctx.originAuth, CONFLICT_SHIPMENT, {
    requestId: 'issue-conflict', ttlMs: 60_000,
  });
  assert.equal(replayedIssue.replayed, true);
  assert.equal(replayedIssue.permit.id, permitId);
  assert.equal(replayedIssue.regimeBasis.origin.regime.id, ORIGIN_REGIME);

  const review = ctx.gateway.proof(ctx.arrivalAuth, CONFLICT_SHIPMENT, permitId);
  assert.equal(review.proof.digest, issued.permit.proofDigest);
  assert.equal(review.regimeBasis.standards[1].rules.maxExcursionMs, 90_000);
  assert.equal(review.usability.redeemable, false);
  const regimeCondition = review.usability.conditions.find(({ code }) => code === 'destination_regime_conditions');
  assert.equal(regimeCondition.ok, false);
  assert.equal(regimeCondition.conclusion, 'non_compliant');
  assert.equal(regimeCondition.issues.length, 2);

  let failure;
  try {
    ctx.gateway.redeem(ctx.arrivalAuth, CONFLICT_SHIPMENT, permitId, { requestId: 'redeem-conflict' });
  } catch (error) {
    failure = error;
  }
  assert.equal(failure.code, 'destination_regime_unmet');
  assert.equal(failure.status, 409);
  assert.equal(failure.properties.report.site, 'arrival');
  assert.equal(failure.properties.report.conclusion, 'non_compliant');
  assert.deepEqual(failure.properties.report.issues.map(({ code }) => code),
    ['observation_gap', 'temperature_excursion_too_long']);

  // The upstream credential stays a verifiable active result; it is not a release.
  const afterBlock = ctx.gateway.proof(ctx.originAuth, CONFLICT_SHIPMENT, permitId);
  assert.equal(afterBlock.permit.status, 'active');
  const status = ctx.gateway.status(ctx.originAuth, CONFLICT_SHIPMENT);
  assert.equal(status.operationalState, 'eligible');
  assert.equal(status.releasedPermitId, null);
  const arrivalOverview = status.regime.stations.find(({ site }) => site === 'arrival');
  assert.equal(arrivalOverview.conclusion, 'non_compliant');

  // The compliant shipment under both regimes completes the whole handover.
  prepareOkFlow(ctx);
  const okIssued = ctx.gateway.issue(ctx.originAuth, OK_SHIPMENT, { requestId: 'issue-ok', ttlMs: 60_000 });
  assert.equal(okIssued.replayed, false);
  assert.equal(okIssued.permit.standards.at(-1).id, ORIGIN_REGIME);
  const okReceipt = ctx.gateway.redeem(ctx.arrivalAuth, OK_SHIPMENT, okIssued.permit.id, {
    requestId: 'redeem-ok',
  });
  assert.equal(okReceipt.replayed, false);
  assert.equal(okReceipt.permit.status, 'redeemed');
  assert.equal(okReceipt.redemption.site, 'arrival');
  const okReplay = ctx.gateway.redeem(ctx.arrivalAuth, OK_SHIPMENT, okIssued.permit.id, {
    requestId: 'redeem-ok',
  });
  assert.equal(okReplay.replayed, true);
  assert.throws(
    () => ctx.gateway.redeem(ctx.reliefAuth, OK_SHIPMENT, okIssued.permit.id, { requestId: 'redeem-other' }),
    hasProblem('permit_already_redeemed', 409),
  );

  // The blocked conflict permit is independent and still cannot be redeemed.
  assert.throws(
    () => ctx.gateway.redeem(ctx.arrivalAuth, CONFLICT_SHIPMENT, permitId, { requestId: 'redeem-conflict-2' }),
    hasProblem('destination_regime_unmet', 409),
  );
});

test('a regime that only covers named segments excludes other legs from its verdict', (t) => {
  const ctx = setupRegime(t);
  prepareEvidence(ctx, OK_SHIPMENT);
  ctx.activate(ctx.originAuth, OK_SHIPMENT, ORIGIN_REGIME, 'act-origin', ORIGIN_EFFECTIVE_AT);
  ctx.activate(ctx.arrivalAuth, OK_SHIPMENT, SEGMENT_REGIME, 'act-east-only', DEST_EFFECTIVE_AT + 5_000);

  const dest = ctx.gateway.regimeChecks(ctx.arrivalAuth, OK_SHIPMENT, 'arrival').stations[0];
  assert.equal(dest.regime.id, SEGMENT_REGIME);
  const west = dest.segments.find(({ legId }) => legId === 'west');
  const east = dest.segments.find(({ legId }) => legId === 'east');
  assert.equal(west.applicable, false);
  assert.equal(west.conclusion, 'not_applicable');
  assert.equal(east.applicable, true);
  assert.equal(east.conclusion, 'compliant');
  assert.deepEqual(dest.satisfiedSegments, ['east']);
  assert.equal(dest.conclusion, 'compliant');

  const issued = ctx.gateway.issue(ctx.originAuth, OK_SHIPMENT, { requestId: 'issue-segment', ttlMs: 60_000 });
  const receipt = ctx.gateway.redeem(ctx.arrivalAuth, OK_SHIPMENT, issued.permit.id, { requestId: 'redeem-segment' });
  assert.equal(receipt.permit.status, 'redeemed');
});

test('a future-effective activation is reported not_effective and blocks redemption precisely', (t) => {
  const ctx = setupRegime(t);
  prepareEvidence(ctx, OK_SHIPMENT);
  ctx.activate(ctx.originAuth, OK_SHIPMENT, ORIGIN_REGIME, 'act-origin', ORIGIN_EFFECTIVE_AT);
  ctx.activate(ctx.arrivalAuth, OK_SHIPMENT, DEST_REGIME, 'act-dest-future', CLOCK_START + 120_000);

  const report = ctx.gateway.regimeChecks(ctx.arrivalAuth, OK_SHIPMENT, 'arrival').stations[0];
  assert.equal(report.conclusion, 'not_effective');
  assert.equal(report.activation, null);
  assert.equal(report.activations.length, 1);

  const issued = ctx.gateway.issue(ctx.originAuth, OK_SHIPMENT, { requestId: 'issue-future', ttlMs: 600_000 });
  assert.throws(
    () => ctx.gateway.redeem(ctx.arrivalAuth, OK_SHIPMENT, issued.permit.id, { requestId: 'redeem-future' }),
    hasProblem('regime_not_effective', 409),
  );

  // Once the clock reaches the effective time, the same activation admits redemption.
  ctx.advance(120_000);
  const receipt = ctx.gateway.redeem(ctx.arrivalAuth, OK_SHIPMENT, issued.permit.id, { requestId: 'redeem-future' });
  assert.equal(receipt.permit.status, 'redeemed');
});

test('a regime scoped to another cargo kind is out of scope and does not bind redemption', (t) => {
  const ctx = setupRegime(t, (config) => {
    config.regimes.push({
      id: 'reg-beef-only',
      standard: 'BEEF-ONLY-RULE',
      version: '1',
      name: 'beef-only-regime',
      minTemperatureMilliC: 12_000,
      maxTemperatureMilliC: 14_000,
      minHumidityMilliPct: 60_000,
      maxHumidityMilliPct: 95_000,
      maxGapMs: 45_000,
      maxExcursionMs: 20_000,
      categories: ['beef'],
      segments: [],
      witnessRequirements: [],
    });
  });
  prepareEvidence(ctx, OK_SHIPMENT);
  ctx.activate(ctx.originAuth, OK_SHIPMENT, ORIGIN_REGIME, 'act-origin', ORIGIN_EFFECTIVE_AT);
  ctx.activate(ctx.arrivalAuth, OK_SHIPMENT, 'reg-beef-only', 'act-beef', DEST_EFFECTIVE_AT);

  const dest = ctx.gateway.regimeChecks(ctx.arrivalAuth, OK_SHIPMENT, 'arrival').stations[0];
  assert.equal(dest.regime.id, 'reg-beef-only');
  assert.equal(dest.conclusion, 'out_of_scope');
  assert.equal(dest.segments.every((segment) => segment.applicable === false), true);

  const issued = ctx.gateway.issue(ctx.originAuth, OK_SHIPMENT, { requestId: 'issue-beef-scope', ttlMs: 60_000 });
  const receipt = ctx.gateway.redeem(ctx.arrivalAuth, OK_SHIPMENT, issued.permit.id, { requestId: 'redeem-beef' });
  assert.equal(receipt.permit.status, 'redeemed');
});

test('explicit witness coverage decides whether the preserved witness supports a stricter regime', (t) => {
  const ctx = setupRegime(t, (config) => {
    config.regimes.push({
      id: 'reg-coverage-strict',
      standard: 'COVERAGE-RULE',
      version: '1',
      name: 'coverage-strict-regime',
      minTemperatureMilliC: 12_000,
      maxTemperatureMilliC: 14_000,
      minHumidityMilliPct: 60_000,
      maxHumidityMilliPct: 95_000,
      maxGapMs: 45_000,
      maxExcursionMs: 20_000,
      categories: ['frozen-meat'],
      segments: [],
      witnessRequirements: ['excursion_duration', 'gap_window'],
    });
  });
  prepareEvidence(ctx, OK_SHIPMENT);
  ctx.activate(ctx.originAuth, OK_SHIPMENT, ORIGIN_REGIME, 'act-origin', ORIGIN_EFFECTIVE_AT);
  ctx.activate(ctx.arrivalAuth, OK_SHIPMENT, 'reg-coverage-strict', 'act-cov', DEST_EFFECTIVE_AT);

  const report = ctx.gateway.regimeChecks(ctx.arrivalAuth, OK_SHIPMENT, 'arrival').stations[0];
  assert.equal(report.conclusion, 'incomplete');
  const coverageFindings = report.issues.filter(({ code }) => code === 'witness_coverage_not_explicit');
  assert.equal(coverageFindings.length, 2);
  for (const finding of coverageFindings) {
    assert.deepEqual(finding.required, ['excursion_duration', 'gap_window']);
    assert.deepEqual(finding.covered, ['seal_integrity']);
    assert.equal(finding.coveredRegimeId, ORIGIN_REGIME);
  }
  const issued = ctx.gateway.issue(ctx.originAuth, OK_SHIPMENT, { requestId: 'issue-cov', ttlMs: 60_000 });
  assert.throws(
    () => ctx.gateway.redeem(ctx.arrivalAuth, OK_SHIPMENT, issued.permit.id, { requestId: 'redeem-cov' }),
    hasProblem('destination_regime_unmet', 409),
  );

  // The original review stays immutable and still carries its original coverage.
  const westReview = ctx.gateway.status(ctx.borderAuth, OK_SHIPMENT).legs[0].review;
  assert.equal(westReview.coverage.regimeId, ORIGIN_REGIME);
  assert.deepEqual(westReview.coverage.requirements, ['seal_integrity']);
  assert.throws(
    () => witnessLeg(ctx, OK_SHIPMENT, 'west', ctx.messages(OK_SHIPMENT, 'west').seal, {
      requestId: 'review-again',
    }),
    hasProblem('review_already_recorded', 409),
  );
});

test('credential re-review reports issuance standards and time/evidence usability conditions', (t) => {
  const ctx = setupRegime(t);
  prepareOkFlow(ctx);
  const issued = ctx.gateway.issue(ctx.originAuth, OK_SHIPMENT, { requestId: 'issue-review', ttlMs: 1_000 });
  const id = issued.permit.id;

  let pkg = ctx.gateway.proof(ctx.arrivalAuth, OK_SHIPMENT, id);
  assert.equal(pkg.permit.status, 'active');
  assert.equal(pkg.usability.redeemable, true);
  assert.ok(pkg.usability.conditions.every((condition) => condition.ok));

  ctx.advance(1_000);
  pkg = ctx.gateway.proof(ctx.arrivalAuth, OK_SHIPMENT, id);
  assert.equal(pkg.permit.status, 'expired');
  assert.equal(pkg.usability.redeemable, false);
  const windowCondition = pkg.usability.conditions.find(({ code }) => code === 'validity_window');
  assert.equal(windowCondition.ok, false);
  assert.equal(windowCondition.reason, 'expired');
  assert.throws(
    () => ctx.gateway.redeem(ctx.arrivalAuth, OK_SHIPMENT, id, { requestId: 'redeem-late' }),
    hasProblem('permit_unavailable', 409, { status: 'expired' }),
  );

  // A later authenticated contradiction revokes the credential but leaves the
  // issued standards and proof digest reviewable.
  const ctx2 = setupRegime(t);
  prepareOkFlow(ctx2);
  const issued2 = ctx2.gateway.issue(ctx2.originAuth, OK_SHIPMENT, { requestId: 'issue-dispute', ttlMs: 60_000 });
  const contradictory = ctx2.sample(OK_SHIPMENT, ctx2.leg(OK_SHIPMENT, 'east'), 1, 50_000, { temperature: 15_000 });
  assert.equal(ctx2.gateway.ingest(contradictory).disposition, 'quarantined');
  const reviewed = ctx2.gateway.proof(ctx2.arrivalAuth, OK_SHIPMENT, issued2.permit.id);
  assert.equal(reviewed.permit.status, 'revoked');
  assert.equal(reviewed.permit.proofDigest, issued2.permit.proofDigest);
  assert.equal(reviewed.regimeBasis.standards[1].standard, 'GB/T 30134-2013');
  assert.equal(reviewed.usability.destinationReport.regime.standard, 'EN 12830:2018');
  assert.equal(reviewed.usability.redeemable, false);
  const stateCondition = reviewed.usability.conditions.find(({ code }) => code === 'permit_state');
  assert.equal(stateCondition.status, 'revoked');
  assert.equal(
    reviewed.usability.conditions.find(({ code }) => code === 'issued_evidence_basis_intact').ok,
    false,
  );
  assert.throws(
    () => ctx2.gateway.redeem(ctx2.arrivalAuth, OK_SHIPMENT, issued2.permit.id, { requestId: 'redeem-revoked' }),
    hasProblem('permit_unavailable', 409, { status: 'revoked' }),
  );
});

test('an exported regime proof still verifies offline with the trusted registry', (t) => {
  const ctx = setupRegime(t);
  prepareOkFlow(ctx);
  const issued = ctx.gateway.issue(ctx.originAuth, OK_SHIPMENT, { requestId: 'issue-offline', ttlMs: 60_000 });
  const proof = ctx.gateway.proof(ctx.arrivalAuth, OK_SHIPMENT, issued.permit.id).proof;
  const evidence = Object.fromEntries(['west', 'east'].map((legId) =>
    [legId, ctx.gateway.canonical(ctx.arrivalAuth, OK_SHIPMENT, legId, -2, 20).evidence]));
  const bundle = { permit: issued.permit, proof, evidence };
  const result = verifyHistoricalEvidence(ctx.config, bundle);
  assert.deepEqual(result, { shipmentId: OK_SHIPMENT, proofDigest: proof.digest, verifiedLegs: 2 });

  // A coverage declaration naming a regime absent from the trusted registry is rejected.
  const ghost = structuredClone(bundle);
  ghost.proof.body.legs[0].review.coverage.regimeId = 'reg-ghost';
  ghost.proof.digest = createHash('sha256').update(JSON.stringify(ghost.proof.body)).digest('hex');
  ghost.permit.proofDigest = ghost.proof.digest;
  assert.throws(() => verifyHistoricalEvidence(ctx.config, ghost), /unregistered regime/);

  // Removing a signed sample breaks manifest/sequence verification.
  const incomplete = structuredClone(bundle);
  incomplete.evidence.west.pop();
  assert.throws(() => verifyHistoricalEvidence(ctx.config, incomplete), /awaiting_samples/);
});

test('regime reports distinguish unverifiable windows and missing witnesses from rule breaches', (t) => {
  const ctx = setupRegime(t);
  // Only the west seal and its first sample arrive; east has nothing.
  const west = ctx.leg(CONFLICT_SHIPMENT, 'west');
  const westMessages = ctx.messages(CONFLICT_SHIPMENT, 'west', 'tight');
  assert.equal(ctx.gateway.ingest(westMessages.seal).disposition, 'accepted');
  assert.equal(ctx.gateway.ingest(westMessages.samples[0]).disposition, 'accepted');
  ctx.activate(ctx.originAuth, CONFLICT_SHIPMENT, ORIGIN_REGIME, 'act-origin', ORIGIN_EFFECTIVE_AT);
  ctx.activate(ctx.arrivalAuth, CONFLICT_SHIPMENT, DEST_REGIME, 'act-dest', DEST_EFFECTIVE_AT);

  const report = ctx.gateway.regimeChecks(ctx.arrivalAuth, CONFLICT_SHIPMENT, 'arrival').stations[0];
  assert.equal(report.conclusion, 'incomplete');
  const westReport = report.segments.find(({ legId }) => legId === 'west');
  const eastReport = report.segments.find(({ legId }) => legId === 'east');
  assert.equal(westReport.conclusion, 'incomplete');
  assert.ok(westReport.findings.some(({ code }) => code === 'awaiting_samples'));
  assert.deepEqual(westReport.evidence.missing[0], { from: 1, through: 4 });
  assert.ok(westReport.findings.some(({ code }) => code === 'awaiting_review'));
  assert.equal(eastReport.conclusion, 'incomplete');
  assert.ok(eastReport.findings.some(({ code }) => code === 'awaiting_seal'));
  assert.ok(eastReport.findings.some(({ code }) => code === 'awaiting_review'));

  // Origin cannot issue either: the baseline shipment assessment is not eligible.
  assert.throws(
    () => ctx.gateway.issue(ctx.originAuth, CONFLICT_SHIPMENT, { requestId: 'issue-incomplete', ttlMs: 60_000 }),
    hasProblem('shipment_on_hold', 409),
  );
});

test('regime activation and separated checks are available over the HTTP entry point', async (t) => {
  const ctx = setupRegime(t);
  prepareEvidence(ctx, CONFLICT_SHIPMENT, { east: 'conflict-east' });
  const warnings = [];
  const server = gatewayServer(ctx.gateway, (error) => warnings.push(error));
  const baseUrl = await listenLocally(server);
  t.after(async () => {
    await closeServer(server);
    assert.deepEqual(warnings, []);
  });
  const client = requestGateway(baseUrl);
  const path = '/v1/shipments/' + CONFLICT_SHIPMENT;

  const unauth = await client(path + '/regime-checks');
  assert.equal(unauth.status, 401);

  const denied = await client(path + '/regime-activations', {
    method: 'POST', auth: ctx.reliefAuth,
    data: { requestId: 'http-act', regimeId: ORIGIN_REGIME, effectiveAt: ORIGIN_EFFECTIVE_AT },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, 'operator_scope_denied');

  const activation = await client(path + '/regime-activations', {
    method: 'POST', auth: ctx.originAuth,
    data: { requestId: 'http-act', regimeId: ORIGIN_REGIME, effectiveAt: ORIGIN_EFFECTIVE_AT },
  });
  assert.equal(activation.status, 201);
  assert.equal(activation.body.activation.regimeId, ORIGIN_REGIME);
  const retry = await client(path + '/regime-activations', {
    method: 'POST', auth: ctx.originAuth,
    data: { requestId: 'http-act', regimeId: ORIGIN_REGIME, effectiveAt: ORIGIN_EFFECTIVE_AT },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.replayed, true);

  const checks = await client(path + '/regime-checks', { auth: ctx.arrivalAuth });
  assert.equal(checks.status, 200);
  assert.deepEqual(checks.body.stations.map(({ site }) => site), ['origin', 'border', 'arrival']);
  const originOnly = await client(path + '/regime-checks/origin', { auth: ctx.originAuth });
  assert.equal(originOnly.status, 200);
  assert.equal(originOnly.body.stations[0].site, 'origin');
  assert.equal(originOnly.body.stations[0].conclusion, 'compliant');

  const arrivalOnly = await client(path + '/regime-checks/arrival', { auth: ctx.arrivalAuth });
  assert.equal(arrivalOnly.body.stations[0].conclusion, 'not_activated');

  const badQuery = await client(path + '/regime-checks?after=0', { auth: ctx.originAuth });
  assert.equal(badQuery.status, 400);
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestGateway, listenLocally, closeServer } from '../samples/client.js';
import {
  CLOCK_START, CONFLICT_SHIPMENT, DEST_EFFECTIVE_AT, DEST_REGIME, OK_SHIPMENT,
  ORIGIN_EFFECTIVE_AT, ORIGIN_REGIME, syntheticRegimeRoute,
} from '../samples/regime-route.js';
import { createGateway } from '../src/gateway.js';
import { gatewayServer } from '../src/local/http.js';
import { statementDigest } from '../src/wire/envelope.js';

const fixtures = syntheticRegimeRoute();
const folder = await mkdtemp(join(tmpdir(), 'coldchain-regime-demo-'));
let gateway;
let server;
const summary = {};

try {
  gateway = createGateway({
    config: fixtures.config,
    database: join(folder, 'ledger.sqlite'),
    clock: () => CLOCK_START,
  });
  server = gatewayServer(gateway);
  const api = requestGateway(await listenLocally(server));

  async function post(path, data, expected, auth) {
    const response = await api(path, { method: 'POST', data, auth });
    assert.equal(response.status, expected, path + ' -> ' + response.status + ' ' + JSON.stringify(response.body));
    return response.body;
  }

  async function completeLeg(shipmentId, legId, pattern, reviewRequestId) {
    const leg = fixtures.leg(shipmentId, legId);
    const { samples, seal } = fixtures.messages(shipmentId, legId, pattern);
    await post('/v1/messages', seal, 201);
    for (const sample of samples.toReversed()) {
      await post('/v1/messages', sample, 201);
    }
    const review = await post(
      '/v1/shipments/' + shipmentId + '/legs/' + legId + '/review',
      {
        requestId: reviewRequestId,
        sealDigest: statementDigest(seal.statement),
        decision: 'approve',
        note: '',
        coverage: { regimeId: ORIGIN_REGIME, requirements: ['seal_integrity'] },
      },
      201,
      fixtures.auth[leg.to + '-desk'],
    );
    return review.review;
  }

  // --- Scenario 1: same evidence, two rule sets, destination refuses with the gap list.
  const conflictPath = '/v1/shipments/' + CONFLICT_SHIPMENT;
  await completeLeg(CONFLICT_SHIPMENT, 'west', 'tight', 'witness-conflict-west');
  await completeLeg(CONFLICT_SHIPMENT, 'east', 'conflict-east', 'witness-conflict-east');

  const forbidden = await api(conflictPath + '/regime-activations', {
    method: 'POST',
    auth: fixtures.auth['relief-desk'],
    data: { requestId: 'act-forbidden', regimeId: ORIGIN_REGIME, effectiveAt: ORIGIN_EFFECTIVE_AT },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error, 'operator_scope_denied');

  const originActivation = await post(
    conflictPath + '/regime-activations',
    { requestId: 'act-conflict-origin', regimeId: ORIGIN_REGIME, effectiveAt: ORIGIN_EFFECTIVE_AT },
    201,
    fixtures.auth['origin-desk'],
  );
  assert.equal(originActivation.activation.site, 'origin');
  const originReplay = await post(
    conflictPath + '/regime-activations',
    { requestId: 'act-conflict-origin', regimeId: ORIGIN_REGIME, effectiveAt: ORIGIN_EFFECTIVE_AT },
    200,
    fixtures.auth['origin-desk'],
  );
  assert.equal(originReplay.replayed, true);

  const destActivation = await post(
    conflictPath + '/regime-activations',
    { requestId: 'act-conflict-dest', regimeId: DEST_REGIME, effectiveAt: DEST_EFFECTIVE_AT },
    201,
    fixtures.auth['arrival-desk'],
  );
  assert.equal(destActivation.activation.effectiveAt, DEST_EFFECTIVE_AT);

  const checks = await api(conflictPath + '/regime-checks', { auth: fixtures.auth['arrival-desk'] });
  assert.equal(checks.status, 200);
  const reports = Object.fromEntries(checks.body.stations.map((station) => [station.site, station]));
  assert.equal(reports.origin.conclusion, 'compliant');
  assert.deepEqual(reports.origin.satisfiedSegments, ['west', 'east']);
  assert.equal(reports.arrival.conclusion, 'non_compliant');
  summary.conflict = {
    originConclusion: reports.origin.conclusion,
    originStandard: reports.origin.regime.standard,
    destinationConclusion: reports.arrival.conclusion,
    destinationStandard: reports.arrival.regime.standard,
    destinationIssues: reports.arrival.issues.map(({ legId, code, ...detail }) => ({ legId, code, ...detail })),
  };
  assert.deepEqual(reports.arrival.issues.map(({ code }) => code),
    ['observation_gap', 'temperature_excursion_too_long']);

  const issuedConflict = await post(
    conflictPath + '/permits',
    { requestId: 'issue-conflict', ttlMs: 60_000 },
    201,
    fixtures.auth['origin-desk'],
  );
  const conflictPermitPath = conflictPath + '/permits/' + issuedConflict.permit.id;
  const credential = await api(conflictPermitPath, { auth: fixtures.auth['arrival-desk'] });
  assert.equal(credential.status, 200);
  summary.conflict.issuedStandards = credential.body.permit.standards
    .map(({ kind, standard, version }) => ({ kind, standard, version }));
  assert.equal(credential.body.usability.redeemable, false);

  const blockedRedeem = await api(conflictPermitPath + '/redeem', {
    method: 'POST',
    auth: fixtures.auth['arrival-desk'],
    data: { requestId: 'redeem-conflict' },
  });
  assert.equal(blockedRedeem.status, 409);
  assert.equal(blockedRedeem.body.error, 'destination_regime_unmet');
  assert.equal(blockedRedeem.body.report.conclusion, 'non_compliant');
  summary.conflict.redemption = {
    status: blockedRedeem.status,
    error: blockedRedeem.body.error,
    missingCodes: blockedRedeem.body.report.issues.map(({ code }) => code),
  };

  const waybill = await api(conflictPath, { auth: fixtures.auth['origin-desk'] });
  assert.equal(waybill.status, 200);
  assert.equal(waybill.body.latestPermit.id, issuedConflict.permit.id);
  assert.equal(waybill.body.releasedPermitId, null);
  summary.conflict.waybillState = waybill.body.operationalState;
  summary.conflict.permitStillActive = waybill.body.latestPermit.status;

  // --- Scenario 2: evidence satisfies both regimes; both stations complete the handover.
  const okPath = '/v1/shipments/' + OK_SHIPMENT;
  await completeLeg(OK_SHIPMENT, 'west', 'tight', 'witness-ok-west');
  await completeLeg(OK_SHIPMENT, 'east', 'tight', 'witness-ok-east');
  await post(okPath + '/regime-activations',
    { requestId: 'act-ok-origin', regimeId: ORIGIN_REGIME, effectiveAt: ORIGIN_EFFECTIVE_AT },
    201, fixtures.auth['origin-desk']);
  await post(okPath + '/regime-activations',
    { requestId: 'act-ok-dest', regimeId: DEST_REGIME, effectiveAt: DEST_EFFECTIVE_AT },
    201, fixtures.auth['arrival-desk']);

  const okChecks = await api(okPath + '/regime-checks', { auth: fixtures.auth['origin-desk'] });
  const okReports = Object.fromEntries(okChecks.body.stations.map((station) => [station.site, station]));
  assert.equal(okReports.origin.conclusion, 'compliant');
  assert.equal(okReports.arrival.conclusion, 'compliant');

  const issuedOk = await post(okPath + '/permits',
    { requestId: 'issue-ok', ttlMs: 60_000 }, 201, fixtures.auth['origin-desk']);
  const okPermitPath = okPath + '/permits/' + issuedOk.permit.id;
  const redeemed = await post(okPermitPath + '/redeem',
    { requestId: 'redeem-ok' }, 201, fixtures.auth['arrival-desk']);
  assert.equal(redeemed.permit.status, 'redeemed');
  assert.equal(redeemed.redemption.site, 'arrival');
  const redeemReplay = await post(okPermitPath + '/redeem',
    { requestId: 'redeem-ok' }, 200, fixtures.auth['arrival-desk']);
  assert.equal(redeemReplay.replayed, true);

  const okCredential = await api(okPermitPath, { auth: fixtures.auth['arrival-desk'] });
  assert.equal(okCredential.body.permit.status, 'redeemed');
  assert.equal(okCredential.body.usability.redeemable, false);
  summary.compliant = {
    originConclusion: okReports.origin.conclusion,
    destinationConclusion: okReports.arrival.conclusion,
    permitStatus: redeemed.permit.status,
    redemptionSite: redeemed.redemption.site,
    replayedRedemption: redeemReplay.replayed,
    standardsAtIssue: issuedOk.permit.standards.map(({ standard, version }) => ({ standard, version })),
  };

  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (server?.listening) await closeServer(server);
  gateway?.close();
  await rm(folder, { recursive: true, force: true });
}

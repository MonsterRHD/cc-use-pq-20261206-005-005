import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { manifestDigest, PROTOCOL, signingBytes, statementDigest } from '../src/wire/envelope.js';
import { sha256 } from '../src/wire/fields.js';

export const REGIME_EPOCH = 1_790_000_000_000;
export const CONFLICT_SHIPMENT = 'cross-border-conflict';
export const OK_SHIPMENT = 'cross-border-ok';
export const ORIGIN_REGIME = 'reg-origin-2024';
export const DEST_REGIME = 'reg-dest-2025';
export const SEGMENT_REGIME = 'reg-east-only';

export const ORIGIN_EFFECTIVE_AT = REGIME_EPOCH + 300_000;
export const DEST_EFFECTIVE_AT = REGIME_EPOCH + 390_000;
export const CLOCK_START = REGIME_EPOCH + 400_000;

export function regimeCatalog() {
  return [
    {
      id: ORIGIN_REGIME,
      standard: 'GB/T 30134-2013',
      version: '2024-amd1',
      name: 'origin-cold-chain-regime-lenient-duration',
      minTemperatureMilliC: 12_000,
      maxTemperatureMilliC: 14_000,
      minHumidityMilliPct: 60_000,
      maxHumidityMilliPct: 95_000,
      maxGapMs: 120_000,
      maxExcursionMs: 90_000,
      categories: ['frozen-meat'],
      segments: [],
      witnessRequirements: ['seal_integrity'],
    },
    {
      id: DEST_REGIME,
      standard: 'EN 12830:2018',
      version: '2025',
      name: 'destination-cold-chain-regime-strict-window',
      minTemperatureMilliC: 12_000,
      maxTemperatureMilliC: 14_000,
      minHumidityMilliPct: 60_000,
      maxHumidityMilliPct: 95_000,
      maxGapMs: 45_000,
      maxExcursionMs: 20_000,
      categories: ['frozen-meat'],
      segments: [],
      witnessRequirements: ['seal_integrity'],
    },
    {
      id: SEGMENT_REGIME,
      standard: 'LOCAL-EAST-RULE',
      version: '1',
      name: 'segment-scoped-east-regime',
      minTemperatureMilliC: 12_000,
      maxTemperatureMilliC: 14_000,
      minHumidityMilliPct: 60_000,
      maxHumidityMilliPct: 95_000,
      maxGapMs: 45_000,
      maxExcursionMs: 20_000,
      categories: [],
      segments: ['east'],
      witnessRequirements: [],
    },
  ];
}

function basePolicy() {
  return {
    minTemperatureMilliC: 10_000,
    maxTemperatureMilliC: 16_000,
    minHumidityMilliPct: 50_000,
    maxHumidityMilliPct: 100_000,
    maxGapMs: 180_000,
  };
}

function routeLegs() {
  return [
    {
      id: 'west', deviceId: 'probe-cold-a', from: 'origin', to: 'border',
      startsAt: REGIME_EPOCH, endsAt: REGIME_EPOCH + 180_000,
    },
    {
      id: 'east', deviceId: 'probe-cold-b', from: 'border', to: 'arrival',
      startsAt: REGIME_EPOCH + 180_000, endsAt: REGIME_EPOCH + 360_000,
    },
  ];
}

export function syntheticRegimeRoute() {
  const keys = new Map([
    ['probe-cold-a', generateKeyPairSync('ed25519')],
    ['probe-cold-b', generateKeyPairSync('ed25519')],
  ]);
  const operators = [
    { id: 'origin-desk', site: 'origin', capabilities: ['issue', 'inspect', 'regime'] },
    { id: 'border-desk', site: 'border', capabilities: ['witness', 'inspect'] },
    { id: 'arrival-desk', site: 'arrival', capabilities: ['witness', 'redeem', 'inspect', 'regime'] },
    { id: 'relief-desk', site: 'arrival', capabilities: ['witness', 'redeem', 'inspect'] },
    { id: 'other-desk', site: 'other', capabilities: ['inspect', 'witness'] },
  ];
  const auth = Object.fromEntries(operators.map(({ id }) => [id, 'Bearer ' + randomBytes(24).toString('base64url')]));
  const config = {
    version: 1,
    futureSkewMs: 60_000,
    maxPermitTtlMs: 600_000,
    sites: ['origin', 'border', 'arrival', 'other'],
    devices: [...keys].map(([id, { publicKey }]) => ({
      id,
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    })),
    operators: operators.map((operator) => ({ ...operator, tokenHash: sha256(auth[operator.id].slice(7)) })),
    regimes: regimeCatalog(),
    shipments: [CONFLICT_SHIPMENT, OK_SHIPMENT].map((id) => ({
      id,
      category: 'frozen-meat',
      policy: basePolicy(),
      legs: routeLegs(),
    })),
  };

  const shipmentsById = new Map(config.shipments.map((shipment) => [shipment.id, shipment]));

  function signBytes(deviceId, bytes) {
    return sign(null, bytes, keys.get(deviceId).privateKey).toString('base64url');
  }

  function signed(statement, signer = statement.deviceId) {
    return { statement, signature: signBytes(signer, signingBytes(statement)) };
  }

  function sample(shipmentId, leg, seq, offset, options = {}) {
    return signed({
      protocol: PROTOCOL,
      shipmentId,
      legId: leg.id,
      deviceId: options.deviceId ?? leg.deviceId,
      capturedAt: leg.startsAt + offset,
      kind: 'sample',
      payload: {
        seq,
        temperatureMilliC: options.temperature ?? 13_000,
        humidityMilliPct: options.humidity ?? 80_000,
      },
    }, options.signer ?? options.deviceId ?? leg.deviceId);
  }

  function seal(shipmentId, leg, samples, options = {}) {
    return signed({
      protocol: PROTOCOL,
      shipmentId,
      legId: leg.id,
      deviceId: leg.deviceId,
      capturedAt: options.capturedAt ?? leg.endsAt,
      kind: 'seal',
      payload: {
        sampleCount: options.sampleCount ?? samples.length,
        manifest: options.manifest ?? manifestDigest(samples.map(({ statement }) => statementDigest(statement))),
      },
    });
  }

  // Five tight samples: every gap is at most 35–40 ms*1000 and all values sit
  // inside every regime band, so the evidence satisfies both rule sets.
  function tightSamples(shipmentId, leg) {
    const offsets = [10_000, 45_000, 80_000, 115_000, 150_000];
    return offsets.map((offset, seq) => sample(shipmentId, leg, seq, offset));
  }

  // West leg of the conflict shipment is tight even under the strict regime.
  // East leg carries a 70 s gap after slot 2 and a 30 s over-temperature run
  // across slots 1–2: tolerated by the origin regime, rejected by the dest one.
  function conflictEastSamples(shipmentId, leg) {
    return [
      sample(shipmentId, leg, 0, 10_000, { temperature: 13_000 }),
      sample(shipmentId, leg, 1, 50_000, { temperature: 14_200 }),
      sample(shipmentId, leg, 2, 80_000, { temperature: 14_300 }),
      sample(shipmentId, leg, 3, 150_000, { temperature: 13_000 }),
    ];
  }

  function messages(shipmentId, legId, pattern = 'tight') {
    const shipment = shipmentsById.get(shipmentId);
    const leg = shipment.legs.find((candidate) => candidate.id === legId);
    const samples = pattern === 'conflict-east'
      ? conflictEastSamples(shipmentId, leg)
      : tightSamples(shipmentId, leg);
    return { samples, seal: seal(shipmentId, leg, samples) };
  }

  function leg(shipmentId, legId) {
    return shipmentsById.get(shipmentId).legs.find((candidate) => candidate.id === legId);
  }

  return {
    config, auth, keys,
    shipments: shipmentsById,
    leg,
    sample, seal, messages, signed, signBytes,
  };
}

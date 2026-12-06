import { Problem } from '../wire/fields.js';
import { evaluateRegimeShipment } from './evaluate.js';
import { activationView } from './activation.js';

export const REGIME_BASIS_VERSION = 'coldchain.regime-basis.v1';

function selectActivation(rows, now) {
  const effective = rows.filter((row) => row.effective_at <= now);
  return effective.length ? effective.at(-1) : null;
}

export function stationRegimeReport(registry, ledger, shipment, site, now) {
  const rows = ledger.activationsForSite(shipment.id, site);
  const report = {
    shipmentId: shipment.id,
    site,
    category: shipment.category,
    at: now,
    activated: rows.length > 0,
    activations: rows.map(activationView),
    activation: null,
    regime: null,
    conclusion: 'not_activated',
    segments: [],
    satisfiedSegments: [],
    blockers: [],
    issues: [],
  };
  if (!rows.length) {
    report.issues.push({
      requirement: 'regime_activation',
      code: 'regime_not_activated',
      status: 'missing',
      site,
    });
    return report;
  }
  const selected = selectActivation(rows, now);
  if (!selected) {
    report.conclusion = 'not_effective';
    report.issues.push({
      requirement: 'regime_activation',
      code: 'regime_not_effective_at',
      status: 'missing',
      site,
      earliestEffectiveAt: rows[0].effective_at,
      at: now,
    });
    return report;
  }
  const regime = registry.regimes.get(selected.regime);
  report.activation = activationView(selected);
  report.regime = regime ? { ...regime } : null;
  if (!regime) {
    report.conclusion = 'regime_catalog_missing';
    report.issues.push({
      requirement: 'regime_catalog',
      code: 'regime_not_registered',
      status: 'unverifiable',
      regimeId: selected.regime,
    });
    return report;
  }
  const segments = evaluateRegimeShipment(registry, ledger, shipment, regime, now);
  report.segments = segments;
  const applicable = segments.filter((segment) => segment.applicable);
  report.satisfiedSegments = applicable
    .filter((segment) => segment.conclusion === 'compliant')
    .map((segment) => segment.legId);
  report.blockers = applicable
    .filter((segment) => segment.conclusion !== 'compliant')
    .map((segment) => ({
      legId: segment.legId,
      conclusion: segment.conclusion,
      findings: segment.findings,
    }));
  report.issues = report.blockers.flatMap((blocker) =>
    blocker.findings.map((finding) => ({ legId: blocker.legId, ...finding })));
  report.conclusion = applicable.length === 0
    ? 'out_of_scope'
    : report.blockers.some((blocker) => blocker.conclusion === 'non_compliant')
      ? 'non_compliant'
      : report.blockers.length > 0 ? 'incomplete' : 'compliant';
  return report;
}

export function regimeChecks(registry, ledger, shipment, site, now) {
  if (site !== undefined && site !== null && !shipment.sites.has(site)) {
    throw new Problem(404, 'site_not_on_route', 'the station is not part of this shipment route');
  }
  const sites = site ? [site] : shipment.siteOrder;
  return {
    shipmentId: shipment.id,
    category: shipment.category,
    at: now,
    regimes: [...registry.regimes.values()].map((regime) => ({ ...regime })),
    stations: sites.map((station) => stationRegimeReport(registry, ledger, shipment, station, now)),
  };
}

export function captureRegimeBasis(registry, shipment, originReport, now) {
  if (!originReport?.regime) return null;
  return {
    version: REGIME_BASIS_VERSION,
    shipmentId: shipment.id,
    capturedAt: now,
    originSite: shipment.origin,
    standards: [
      {
        kind: 'transport_policy',
        id: 'transport-policy',
        standard: 'registered-transport-policy',
        version: '1',
        rules: { ...shipment.policy },
      },
      {
        kind: 'regime',
        id: originReport.regime.id,
        standard: originReport.regime.standard,
        version: originReport.regime.version,
        rules: {
          minTemperatureMilliC: originReport.regime.minTemperatureMilliC,
          maxTemperatureMilliC: originReport.regime.maxTemperatureMilliC,
          minHumidityMilliPct: originReport.regime.minHumidityMilliPct,
          maxHumidityMilliPct: originReport.regime.maxHumidityMilliPct,
          maxGapMs: originReport.regime.maxGapMs,
          maxExcursionMs: originReport.regime.maxExcursionMs,
          categories: originReport.regime.categories,
          segments: originReport.regime.segments,
          witnessRequirements: originReport.regime.witnessRequirements,
        },
      },
    ],
    origin: originReport,
  };
}

import { MAX_SAMPLES, manifestDigest } from '../wire/envelope.js';
import { SEAL_SLOT, sealCount } from '../chain/intake.js';
import { missingRanges } from '../chain/observations.js';
import { reviewView } from '../chain/attestation.js';

function parseSample(row) {
  return JSON.parse(row.wire).statement;
}

function gapIntervals(leg, samples) {
  const intervals = [];
  let previousTime = leg.startsAt;
  let previousSlot = null;
  for (const sample of samples) {
    const { capturedAt } = parseSample(sample);
    intervals.push({
      afterSlot: previousSlot,
      fromAt: previousTime,
      toAt: capturedAt,
      gapMs: capturedAt - previousTime,
    });
    previousTime = capturedAt;
    previousSlot = sample.slot;
  }
  intervals.push({
    afterSlot: samples.length ? samples.at(-1).slot : null,
    fromAt: previousTime,
    toAt: leg.endsAt,
    gapMs: leg.endsAt - previousTime,
  });
  return intervals;
}

function episodeDuration(episode) {
  return episode.lastCapturedAt - episode.firstCapturedAt;
}

function excursionEpisodes(dimension, samples, regime) {
  const lower = dimension === 'temperature' ? regime.minTemperatureMilliC : regime.minHumidityMilliPct;
  const upper = dimension === 'temperature' ? regime.maxTemperatureMilliC : regime.maxHumidityMilliPct;
  const valueKey = dimension === 'temperature' ? 'temperatureMilliC' : 'humidityMilliPct';
  const episodes = [];
  let run = null;
  const finish = (current) => {
    const durationMs = episodeDuration(current);
    return {
      dimension,
      direction: current.direction,
      startSlot: current.startSlot,
      endSlot: current.endSlot,
      sampleSlots: current.sampleSlots,
      firstCapturedAt: current.firstCapturedAt,
      lastCapturedAt: current.lastCapturedAt,
      durationMs,
      limitMs: regime.maxExcursionMs,
      peakValue: current.peakValue,
      pointRule: regime.maxExcursionMs === 0,
      accepted: regime.maxExcursionMs === 0 ? false : durationMs <= regime.maxExcursionMs,
    };
  };
  for (const sample of samples) {
    const statement = parseSample(sample);
    const value = statement.payload[valueKey];
    const outside = value < lower || value > upper;
    if (!outside) {
      if (run) {
        episodes.push(finish(run));
        run = null;
      }
      continue;
    }
    const direction = value < lower ? 'below' : 'above';
    if (!run) {
      run = {
        direction,
        startSlot: sample.slot,
        endSlot: sample.slot,
        sampleSlots: [sample.slot],
        firstCapturedAt: statement.capturedAt,
        lastCapturedAt: statement.capturedAt,
        peakValue: value,
      };
    } else {
      run.endSlot = sample.slot;
      run.sampleSlots.push(sample.slot);
      run.lastCapturedAt = statement.capturedAt;
      if (direction === 'above' ? value > run.peakValue : value < run.peakValue) {
        run.peakValue = value;
      }
    }
  }
  if (run) episodes.push(finish(run));
  return episodes;
}

function summarizeRegime(leg, regime, samples) {
  let minimumTemperature = null;
  let maximumTemperature = null;
  let minimumHumidity = null;
  let maximumHumidity = null;
  let reversedAtSlot = null;
  let previousCaptureAt = leg.startsAt;
  for (const sample of samples) {
    const { capturedAt, payload } = parseSample(sample);
    const { temperatureMilliC: temperature, humidityMilliPct: humidity } = payload;
    minimumTemperature = minimumTemperature === null ? temperature : Math.min(minimumTemperature, temperature);
    maximumTemperature = maximumTemperature === null ? temperature : Math.max(maximumTemperature, temperature);
    minimumHumidity = minimumHumidity === null ? humidity : Math.min(minimumHumidity, humidity);
    maximumHumidity = maximumHumidity === null ? humidity : Math.max(maximumHumidity, humidity);
    if (capturedAt < previousCaptureAt && reversedAtSlot === null) {
      reversedAtSlot = sample.slot;
    }
    previousCaptureAt = capturedAt;
  }
  const gaps = gapIntervals(leg, samples);
  const largestGapMs = gaps.reduce((largest, interval) => Math.max(largest, interval.gapMs), 0);
  return {
    limits: {
      minTemperatureMilliC: regime.minTemperatureMilliC,
      maxTemperatureMilliC: regime.maxTemperatureMilliC,
      minHumidityMilliPct: regime.minHumidityMilliPct,
      maxHumidityMilliPct: regime.maxHumidityMilliPct,
      maxGapMs: regime.maxGapMs,
      maxExcursionMs: regime.maxExcursionMs,
    },
    minimumTemperature,
    maximumTemperature,
    minimumHumidity,
    maximumHumidity,
    largestGapMs,
    gaps,
    reversedAtSlot,
    excursions: {
      temperature: excursionEpisodes('temperature', samples, regime),
      humidity: excursionEpisodes('humidity', samples, regime),
    },
  };
}

export function regimeApplies(regime, shipment, leg) {
  const categoryState = regime.categories.length === 0
    ? 'unrestricted'
    : regime.categories.includes(shipment.category) ? 'match' : 'mismatch';
  const segmentState = regime.segments.length === 0
    ? 'unrestricted'
    : regime.segments.includes(leg.id) ? 'match' : 'mismatch';
  return {
    applicable: categoryState !== 'mismatch' && segmentState !== 'mismatch',
    category: categoryState,
    segment: segmentState,
    categories: regime.categories,
    segments: regime.segments,
  };
}

function finding(requirement, code, status, details = {}) {
  return { requirement, code, status, ...details };
}

export function evaluateRegimeLeg({ regime, leg, seal, samples, review, quarantined }) {
  const declaredCount = sealCount(seal);
  const missing = declaredCount === null ? [] : missingRanges(declaredCount, samples);
  const complete = declaredCount !== null && !missing.length && samples.length === declaredCount;
  const declaredManifest = seal ? JSON.parse(seal.wire).statement.payload.manifest : null;
  const actualManifest = complete ? manifestDigest(samples.map((sample) => sample.digest)) : null;
  const manifestMatches = complete ? actualManifest === declaredManifest : null;
  const conditions = complete && manifestMatches ? summarizeRegime(leg, regime, samples) : null;
  const findings = [];

  if (quarantined) {
    findings.push(finding('evidence_integrity', quarantined.code, 'breach', {
      digest: quarantined.triggering_digest,
      recordedAt: quarantined.recorded_at,
    }));
  }
  if (!seal) {
    findings.push(finding('seal', 'awaiting_seal', 'unverifiable'));
  }
  if (seal && !complete) {
    findings.push(finding('sample_completeness', 'awaiting_samples', 'unverifiable', { missing }));
  }
  if (manifestMatches === false) {
    findings.push(finding('manifest', 'manifest_mismatch', 'unverifiable', {
      declaredManifest,
      actualManifest,
    }));
  }

  if (conditions) {
    if (conditions.reversedAtSlot !== null) {
      findings.push(finding('capture_order', 'non_monotonic_capture', 'breach', {
        slot: conditions.reversedAtSlot,
      }));
    }
    for (const interval of conditions.gaps) {
      if (interval.gapMs > regime.maxGapMs) {
        findings.push(finding('gap_window', 'observation_gap', 'breach', {
          afterSlot: interval.afterSlot,
          fromAt: interval.fromAt,
          toAt: interval.toAt,
          gapMs: interval.gapMs,
          limitMs: regime.maxGapMs,
        }));
      }
    }
    for (const dimension of ['temperature', 'humidity']) {
      for (const episode of conditions.excursions[dimension]) {
        if (!episode.accepted) {
          const code = episode.pointRule
            ? dimension + '_outside_regime'
            : dimension + '_excursion_too_long';
          findings.push(finding('excursion_duration', code, 'breach', { ...episode }));
        }
      }
    }
  }

  if (!review) {
    findings.push(finding('station_witness', 'awaiting_review', 'missing'));
  } else if (review.decision === 'hold') {
    findings.push(finding('station_witness', 'review_hold', 'breach', {
      operator: review.operator,
      site: review.site,
      note: review.note,
    }));
  } else if (regime.witnessRequirements.length > 0) {
    const covered = review.coverage?.requirements ?? [];
    const absent = regime.witnessRequirements.filter((requirement) => !covered.includes(requirement));
    if (absent.length > 0) {
      findings.push(finding('witness_coverage', 'witness_coverage_not_explicit', 'missing', {
        required: regime.witnessRequirements,
        covered,
        coveredRegimeId: review.coverage?.regimeId ?? null,
        operator: review.operator,
        site: review.site,
        recordedAt: review.recordedAt,
      }));
    }
  }

  const conclusion = findings.some((item) => item.status === 'breach')
    ? 'non_compliant'
    : findings.some((item) => item.status !== 'satisfied')
      ? 'incomplete'
      : 'compliant';

  return {
    legId: leg.id,
    from: leg.from,
    to: leg.to,
    regimeId: regime.id,
    evidence: {
      sealDigest: seal?.digest ?? null,
      sampleCount: samples.length,
      declaredCount,
      missing,
      declaredManifest,
      actualManifest,
      manifestMatches,
    },
    conditions,
    review,
    findings,
    conclusion,
  };
}

export function evaluateRegimeShipment(registry, ledger, shipment, regime, now) {
  const segments = shipment.legs.map((leg) => {
    const scope = regimeApplies(regime, shipment, leg);
    if (!scope.applicable) {
      return {
        legId: leg.id,
        from: leg.from,
        to: leg.to,
        regimeId: regime.id,
        applicable: false,
        applicability: scope,
        evidence: null,
        conditions: null,
        review: null,
        findings: [],
        conclusion: 'not_applicable',
      };
    }
    const seal = ledger.canonicalAt(shipment.id, leg.id, SEAL_SLOT);
    const samples = ledger.canonicalThrough(shipment.id, leg.id, 0, MAX_SAMPLES - 1);
    const reviewRow = ledger.review(shipment.id, leg.id);
    const quarantined = ledger.quarantine(shipment.id, leg.id);
    const report = evaluateRegimeLeg({
      regime,
      leg,
      seal,
      samples,
      review: reviewRow ? reviewView(reviewRow) : null,
      quarantined,
    });
    return { ...report, applicable: true, applicability: scope };
  });
  return segments;
}

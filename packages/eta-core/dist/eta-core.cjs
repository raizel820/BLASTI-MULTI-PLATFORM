var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};

// src/index.ts
var exports_src = {};
__export(exports_src, {
  slotMultiplierForKey: () => slotMultiplierForKey,
  slotMultiplier: () => slotMultiplier,
  slotKeyFrom: () => slotKeyFrom,
  slotKeyFor: () => slotKeyFor,
  slotForMinuteOfDay: () => slotForMinuteOfDay,
  shrinkageBlend: () => shrinkageBlend,
  runSimulation: () => runSimulation,
  round1: () => round1,
  recordObservation: () => recordObservation,
  predictNewJoiner: () => predictNewJoiner,
  percentileSorted: () => percentileSorted,
  passesHardBounds: () => passesHardBounds,
  mulberry32: () => mulberry32,
  medianOf: () => median,
  median: () => median,
  makeDurationProvider: () => makeDurationProvider,
  madOutlierFlags: () => madOutlierFlags,
  legacyRangeFromPrediction: () => legacyRangeFromPrediction,
  estimateWithLadder: () => estimateWithLadder,
  estimateMinutes: () => estimateMinutes,
  effectivePriority: () => effectivePriority,
  conditionalRemainingMinutes: () => conditionalRemainingMinutes,
  cleanSamples: () => cleanSamples,
  clamp: () => clamp,
  buildComponents: () => buildComponents,
  baselineMinutes: () => baselineMinutes,
  attachStatsToProvider: () => attachStatsToProvider,
  assembleEngine: () => assembleEngine,
  EMPTY_DURATION_STATS: () => EMPTY_DURATION_STATS,
  DEFAULT_ENGINE_CONFIG: () => DEFAULT_ENGINE_CONFIG
});
module.exports = __toCommonJS(exports_src);

// src/types.ts
var EMPTY_DURATION_STATS = {
  ewmaMeanMinutes: 0,
  logMean: 0,
  logStd: 0,
  sampleCount: 0,
  excludedCount: 0,
  ringBuffer: [],
  slotStats: {}
};
var DEFAULT_ENGINE_CONFIG = {
  alpha: 0.25,
  priorStrengthK: 10,
  madThreshold: 3.5,
  minDurationSeconds: 20,
  maxDurationMinutes: 180,
  ringSize: 60,
  iterations: 80,
  turnaroundBufferMinutes: 1.5,
  suppressTurnaroundBuffer: false,
  minRemainingMinutes: 2,
  conditionalMinSamples: 5,
  abandonmentEnabled: false,
  abandonmentHalfLifeMinutes: 60,
  abandonmentCap: 0.35,
  mode: "probabilistic"
};
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
function round1(value) {
  return Math.round(value * 10) / 10;
}
function percentileSorted(sortedAsc, p) {
  if (sortedAsc.length === 0)
    return 0;
  if (sortedAsc.length === 1)
    return sortedAsc[0];
  const idx = clamp(p / 100 * (sortedAsc.length - 1), 0, sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sortedAsc[lo] * (1 - frac) + sortedAsc[hi] * frac;
}
// src/stats.ts
function passesHardBounds(durationMinutes, businessDefaultMinutes, config = {}) {
  const minSeconds = config.minDurationSeconds ?? 20;
  const hardMax = Math.max(4 * (businessDefaultMinutes > 0 ? businessDefaultMinutes : 10), config.maxDurationMinutes ?? 180);
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0)
    return false;
  if (durationMinutes * 60 < minSeconds)
    return false;
  if (durationMinutes > hardMax)
    return false;
  return true;
}
function median(values) {
  if (values.length === 0)
    return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function madOutlierFlags(samples, config = {}) {
  const threshold = config.madThreshold ?? 3.5;
  const n = samples.length;
  if (n < 15)
    return samples.map(() => false);
  const med = median(samples);
  const absDeviations = samples.map((d) => Math.abs(d - med));
  const mad = median(absDeviations);
  if (mad <= 0) {
    return samples.map(() => false);
  }
  const scaled = threshold * 1.4826 * mad;
  return absDeviations.map((dev) => dev > scaled);
}
function cleanSamples(stats, config = {}) {
  const flags = madOutlierFlags(stats.ringBuffer, config);
  return stats.ringBuffer.filter((_, i) => !flags[i]);
}
function slotForMinuteOfDay(minuteOfDay) {
  const h = Math.floor((minuteOfDay % 1440 + 1440) % 1440 / 60);
  if (h >= 5 && h < 11)
    return "morning";
  if (h >= 11 && h < 14)
    return "noon";
  if (h >= 14 && h < 18)
    return "afternoon";
  if (h >= 18 && h < 23)
    return "evening";
  return "night";
}
function slotKeyFor(date, minuteOfDayOverride, tzOffsetMinutes = 60) {
  let minuteOfDay;
  let day;
  if (minuteOfDayOverride !== undefined) {
    minuteOfDay = (Math.floor(minuteOfDayOverride) % 1440 + 1440) % 1440;
    const shifted = new Date(date.getTime() + tzOffsetMinutes * 60000);
    day = shifted.getUTCDay();
  } else {
    minuteOfDay = date.getHours() * 60 + date.getMinutes();
    day = date.getDay();
  }
  const weekend = day === 5 || day === 6;
  return `${slotForMinuteOfDay(minuteOfDay)}-${weekend ? "weekend" : "weekday"}`;
}
function slotKeyFrom(minuteOfDay, weekend) {
  const norm = (Math.floor(minuteOfDay) % 1440 + 1440) % 1440;
  return `${slotForMinuteOfDay(norm)}-${weekend ? "weekend" : "weekday"}`;
}
function slotMultiplierForKey(stats, key) {
  let totalCount = 0;
  let totalSum = 0;
  for (const stat of Object.values(stats.slotStats)) {
    if (!stat)
      continue;
    totalCount += stat.count;
    totalSum += stat.sumMinutes;
  }
  if (totalCount < 20)
    return 1;
  const overallMean = totalSum / totalCount;
  if (overallMean <= 0)
    return 1;
  const slot = stats.slotStats[key];
  if (!slot || slot.count < 8)
    return 1;
  const raw = slot.sumMinutes / slot.count / overallMean;
  return clamp(raw, 0.5, 2);
}
function slotMultiplier(stats, at, minuteOfDayOverride) {
  const key = slotKeyFor(at, minuteOfDayOverride);
  return slotMultiplierForKey(stats, key);
}
function updateLogEwma(prevMean, prevStd, sampleMinutes, alpha) {
  const ln = Math.log(Math.max(sampleMinutes, 0.01));
  if (prevMean <= 0 || !Number.isFinite(prevMean)) {
    return { mean: ln, std: 0 };
  }
  const mean = alpha * ln + (1 - alpha) * prevMean;
  const prevVar = prevStd * prevStd;
  const variance = alpha * (ln - prevMean) * (ln - mean) + (1 - alpha) * prevVar;
  return { mean, std: Math.sqrt(Math.max(variance, 0)) };
}
var SLOT_DECAY = 0.985;
function recordObservation(stats, durationMinutes, observedAt, config = {}, observedAtMinuteOfDay) {
  const alpha = config.alpha ?? 0.25;
  const ringSize = config.ringSize ?? 60;
  const mSlot = slotMultiplier(stats, observedAt, observedAtMinuteOfDay);
  const dNorm = durationMinutes / mSlot;
  const nextRing = [...stats.ringBuffer, dNorm].slice(-ringSize);
  const flags = madOutlierFlags(nextRing, config);
  const cleanRing = nextRing.filter((_, i) => !flags[i]);
  const isOutlier = flags[flags.length - 1] === true;
  const nextEwma = isOutlier ? stats.ewmaMeanMinutes : stats.ewmaMeanMinutes > 0 && stats.sampleCount > 0 ? alpha * dNorm + (1 - alpha) * stats.ewmaMeanMinutes : dNorm;
  const log = isOutlier ? { mean: stats.logMean, std: stats.logStd } : updateLogEwma(stats.logMean, stats.logStd, dNorm, alpha);
  const nextSlotStats = {};
  for (const [k, stat] of Object.entries(stats.slotStats)) {
    if (!stat)
      continue;
    nextSlotStats[k] = {
      count: stat.count * (isOutlier ? 1 : SLOT_DECAY),
      sumMinutes: stat.sumMinutes * (isOutlier ? 1 : SLOT_DECAY)
    };
  }
  if (!isOutlier) {
    const key = slotKeyFor(observedAt, observedAtMinuteOfDay);
    const prevSlot = nextSlotStats[key] ?? { count: 0, sumMinutes: 0 };
    nextSlotStats[key] = {
      count: prevSlot.count + 1,
      sumMinutes: prevSlot.sumMinutes + durationMinutes
    };
  }
  return {
    ewmaMeanMinutes: nextEwma,
    logMean: log.mean,
    logStd: log.std,
    sampleCount: stats.sampleCount + 1,
    excludedCount: stats.excludedCount + (isOutlier ? 1 : 0),
    ringBuffer: nextRing,
    slotStats: nextSlotStats
  };
}
function estimateMinutes(stats, at, config = {}) {
  return baselineMinutes(stats) * slotMultiplier(stats, at);
}
function baselineMinutes(stats) {
  if (stats.ewmaMeanMinutes > 0)
    return stats.ewmaMeanMinutes;
  if (stats.logMean > 0)
    return Math.exp(stats.logMean + stats.logStd * stats.logStd / 2);
  return 0;
}
function shrinkageBlend(local, parent, config = {}) {
  const k = config.priorStrengthK ?? 10;
  if (local.sampleCount <= 0 && local.avgMinutes <= 0)
    return parent;
  if (parent.sampleCount <= 0 && parent.avgMinutes <= 0)
    return local;
  const n = Math.max(0, local.sampleCount);
  const w = n / (n + k);
  const avgMinutes = w * local.avgMinutes + (1 - w) * parent.avgMinutes;
  return {
    avgMinutes,
    sampleCount: local.sampleCount,
    name: local.name ?? parent.name
  };
}
function estimateWithLadder(tiers, config = {}) {
  const usable = tiers.filter((t) => t && (t.sampleCount > 0 || t.avgMinutes > 0));
  if (usable.length === 0)
    return { avgMinutes: 0, sampleCount: 0, name: "none" };
  let blended = usable[0];
  const seenColdValues = [];
  for (let i = 1;i < usable.length; i++) {
    const tier = usable[i];
    if (blended.name === "owner-default" && blended.sampleCount <= 0 && tier.sampleCount <= 0) {
      continue;
    }
    if (tier.sampleCount <= 0) {
      const duplicate = seenColdValues.some((v) => Math.abs(v - tier.avgMinutes) < 0.000000001) || Math.abs(blended.avgMinutes - tier.avgMinutes) < 0.000000001;
      if (duplicate)
        continue;
      seenColdValues.push(tier.avgMinutes);
    }
    blended = shrinkageBlend(blended, tier, config);
  }
  return blended;
}
function conditionalRemainingMinutes(buffer, elapsedMinutes, dhatMinutes, config = {}, rng = Math.random, deterministic = false) {
  const tMin = config.minRemainingMinutes ?? 2;
  const minSamples = config.conditionalMinSamples ?? 5;
  const survivors = buffer.filter((d) => d > elapsedMinutes);
  if (survivors.length >= minSamples) {
    const remainders = survivors.map((d) => d - elapsedMinutes);
    if (deterministic)
      return Math.max(tMin, median(remainders));
    const pick = remainders[Math.min(remainders.length - 1, Math.floor(rng() * remainders.length))];
    return Math.max(tMin, pick);
  }
  return Math.max(tMin, 0.25 * Math.max(dhatMinutes, 1));
}
function legacyRangeFromPrediction(p10, p50, p90, sampleCount) {
  const confidence = sampleCount >= 50 ? "high" : sampleCount >= 10 ? "medium" : "low";
  return {
    minMinutes: Math.max(0, Math.round(p10)),
    maxMinutes: Math.max(1, Math.round(p90)),
    confidence
  };
}
// src/simulate.ts
function mulberry32(seed) {
  let a = seed >>> 0;
  return function() {
    a |= 0;
    a = a + 1831565813 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function buildComponents(services, counters) {
  const boundServiceIds = new Set;
  for (const counter of counters) {
    for (const sid of counter.serviceIds)
      boundServiceIds.add(sid);
  }
  const freeServiceIds = services.map((s) => s.id).filter((sid) => !boundServiceIds.has(sid));
  const freeCounterIds = counters.filter((c) => c.serviceIds.length === 0).map((c) => c.id);
  const parent = new Map;
  const find = (x) => {
    let root = x;
    while (parent.get(root) !== root)
      root = parent.get(root);
    let cur = x;
    while (parent.get(cur) !== cur) {
      const next = parent.get(cur);
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb)
      parent.set(ra, rb);
  };
  for (const s of services)
    parent.set(`s:${s.id}`, `s:${s.id}`);
  for (const c of counters)
    parent.set(`c:${c.id}`, `c:${c.id}`);
  for (const counter of counters) {
    if (counter.serviceIds.length === 0) {
      for (const sid of freeServiceIds)
        union(`c:${counter.id}`, `s:${sid}`);
    } else {
      for (const sid of counter.serviceIds)
        union(`c:${counter.id}`, `s:${sid}`);
    }
  }
  const groups = new Map;
  const touch = (root) => {
    let g = groups.get(root);
    if (!g) {
      g = { serviceIds: [], counterIds: [] };
      groups.set(root, g);
    }
    return g;
  };
  for (const s of services)
    touch(find(`s:${s.id}`)).serviceIds.push(s.id);
  for (const c of counters)
    touch(find(`c:${c.id}`)).counterIds.push(c.id);
  return [...groups.values()];
}
function effectivePriority(ticket) {
  const aged = ticket.priorityBase + ticket.agingRatePerMin * Math.max(0, ticket.waitedMinutes);
  return Math.min(Math.max(ticket.priorityCap, ticket.priorityBase), aged);
}
function pushPastBreaks(counter, candidateMin) {
  let start = candidateMin;
  for (const [from, to] of counter.breakWindows ?? []) {
    if (start >= from && start < to)
      start = to;
  }
  return start;
}
function leastVersatileCounter(ready) {
  if (ready.length === 0)
    return null;
  let best = ready[0];
  for (const candidate of ready.slice(1)) {
    const bestVersatility = best.counter.serviceIds.length;
    const candVersatility = candidate.counter.serviceIds.length;
    if (candVersatility < bestVersatility) {
      best = candidate;
    } else if (candVersatility === bestVersatility) {
      if (candidate.freeAtMin < best.freeAtMin)
        best = candidate;
      else if (candidate.freeAtMin === best.freeAtMin && candidate.counter.speedFactor < best.counter.speedFactor)
        best = candidate;
    }
  }
  return best;
}
function makeDurationProvider(statsByService, estimateByService, config = {}) {
  const alpha = config.alpha ?? DEFAULT_ENGINE_CONFIG.alpha;
  return (serviceId, atMin, iterationIndex, iterationCount, rng, weekend = false) => {
    const stats = statsByService[serviceId];
    const point = estimateByService[serviceId] > 0 ? estimateByService[serviceId] : DEFAULT_FALLBACK_MINUTES;
    if (config.mode === "deterministic")
      return point;
    const mSlot = stats ? slotMultiplierForKey(stats, slotKeyFrom(atMin, weekend)) : 1;
    const buffer = stats ? cleanSamples(stats, config) : [];
    if (buffer.length >= 8) {
      const base = (iterationIndex + rng()) / Math.max(1, iterationCount);
      const idx = clamp(Math.floor(base * buffer.length), 0, buffer.length - 1);
      return Math.max(0.5, buffer[idx] * mSlot);
    }
    if (stats && stats.logMean > 0 && stats.logStd > 0) {
      const u1 = (iterationIndex + rng()) / Math.max(1, iterationCount);
      const u2 = rng();
      const z = Math.sqrt(-2 * Math.log(Math.max(u1, 0.000000001))) * Math.cos(2 * Math.PI * u2);
      return Math.max(0.5, Math.exp(stats.logMean + stats.logStd * z) * mSlot);
    }
    return Math.max(0.5, point * mSlot * (0.8 + 0.4 * rng()));
  };
}
var DEFAULT_FALLBACK_MINUTES = 10;
function simulatePass(tickets, counters, nowMin, closingAtMin, startCutoffMin, durationOf, config, rng, iterationIndex, iterationCount, weekend) {
  const results = new Map;
  const ready = counters.filter((c) => c.status === "AVAILABLE" || c.status === "BUSY" && Number.isFinite(c.busyUntilMin ?? NaN)).map((c) => ({
    counter: c,
    freeAtMin: Math.max(nowMin, pushPastBreaks(c, c.busyUntilMin ?? nowMin))
  }));
  const readyById = new Map(ready.map((r) => [r.counter.id, r]));
  const ordered = tickets;
  for (const ticket of ordered) {
    if (ticket.attendanceProb < 1 && rng() > ticket.attendanceProb)
      continue;
    if (config.abandonmentEnabled && ticket.activeElapsedMin === undefined && ticket.waitedMinutes > 0) {
      const hazard = config.abandonmentCap * (1 - Math.exp(-ticket.waitedMinutes / Math.max(1, config.abandonmentHalfLifeMinutes)));
      if (rng() < hazard)
        continue;
    }
    const compatible = [...readyById.values()].filter((r) => r.counter.serviceIds.length === 0 ? false : r.counter.serviceIds.includes(ticket.serviceId));
    const pool = compatible.length > 0 ? compatible : [...readyById.values()];
    const chosen = leastVersatileCounter(pool);
    if (!chosen)
      break;
    const arrivalFloor = ticket.arriveAtMin !== undefined ? Math.max(chosen.freeAtMin, ticket.arriveAtMin) : chosen.freeAtMin;
    if (startCutoffMin !== null && arrivalFloor > startCutoffMin) {
      results.set(ticket.id, {
        startAtMin: arrivalFloor,
        completeAtMin: arrivalFloor,
        waitMin: Math.max(0, arrivalFloor - nowMin),
        counterId: chosen.counter.id
      });
      continue;
    }
    const startAtMin = Math.max(nowMin, arrivalFloor);
    const durationMin = ticket.activeElapsedMin !== undefined ? (() => {
      const stats = probeStats(durationOf, ticket.serviceId);
      if (!stats) {
        return conditionalRemainingMinutes([], ticket.activeElapsedMin, DEFAULT_FALLBACK_MINUTES, config, rng, config.mode === "deterministic");
      }
      const mSlot = slotMultiplierForKey(stats, slotKeyFrom(startAtMin, weekend));
      const remNorm = conditionalRemainingMinutes(cleanSamples(stats, config), ticket.activeElapsedMin / mSlot, baselineMinutes(stats), config, rng, config.mode === "deterministic");
      return remNorm * mSlot;
    })() : durationOf(ticket.serviceId, startAtMin, iterationIndex, iterationCount, rng, weekend) * chosen.counter.speedFactor;
    const buffer = ticket.suppressBuffer || config.suppressTurnaroundBuffer ? 0 : config.turnaroundBufferMinutes;
    const completeAtMin = startAtMin + durationMin;
    chosen.freeAtMin = pushPastBreaks(chosen.counter, completeAtMin + buffer);
    results.set(ticket.id, {
      startAtMin,
      completeAtMin,
      waitMin: Math.max(0, startAtMin - nowMin),
      counterId: chosen.counter.id
    });
  }
  return results;
}
function probeStats(durationOf, serviceId) {
  const carrier = durationOf.__stats;
  return carrier?.[serviceId] ?? null;
}
function runSimulation(input, durationOf) {
  const config = { ...DEFAULT_ENGINE_CONFIG, ...input.config ?? {} };
  const deterministic = config.mode === "deterministic";
  const iterations = deterministic ? 1 : clamp(Math.round(config.iterations), 20, 200);
  const closingAtMin = input.closingAtMin ?? null;
  const startCutoffMin = input.startCutoffMin ?? (closingAtMin !== null ? closingAtMin : null);
  const weekend = input.weekend ?? false;
  const orderedTickets = [...input.tickets].sort((a, b) => {
    const pa = effectivePriority(a);
    const pb = effectivePriority(b);
    if (pb !== pa)
      return pb - pa;
    if (a.queueNumber !== b.queueNumber)
      return a.queueNumber - b.queueNumber;
    return a.waitedMinutes - b.waitedMinutes;
  });
  const perIteration = [];
  const baseSeed = config.seed ?? Date.now() & 4294967295;
  for (let i = 0;i < iterations; i++) {
    const rng = mulberry32(baseSeed + i * 7919);
    perIteration.push(simulatePass(orderedTickets, input.counters, input.nowMin, closingAtMin, startCutoffMin, durationOf, config, rng, i, iterations, weekend));
  }
  const ticketIds = new Set;
  for (const map of perIteration)
    for (const id of map.keys())
      ticketIds.add(id);
  const ticketsOut = {};
  for (const ticketId of ticketIds) {
    const starts = [];
    const completes = [];
    const waits = [];
    const counterVotes = new Map;
    let servedCount = 0;
    for (const map of perIteration) {
      const r = map.get(ticketId);
      if (!r)
        continue;
      servedCount++;
      starts.push(r.startAtMin);
      completes.push(r.completeAtMin);
      waits.push(r.waitMin);
      counterVotes.set(r.counterId ?? "?", (counterVotes.get(r.counterId ?? "?") ?? 0) + 1);
    }
    if (servedCount === 0) {
      ticketsOut[ticketId] = {
        ticketId,
        estimatedWaitMin: { p10: -1, p50: -1, p90: -1 },
        estimatedStartAtMin: { p10: -1, p50: -1, p90: -1 },
        estimatedCompleteAtMin: { p10: -1, p50: -1, p90: -1 },
        feasibility: "AFTER_CLOSING",
        spillover: true,
        counterId: null
      };
      continue;
    }
    starts.sort((a, b) => a - b);
    completes.sort((a, b) => a - b);
    waits.sort((a, b) => a - b);
    const startP10 = percentileSorted(starts, 10);
    const startP50 = percentileSorted(starts, 50);
    const startP90 = percentileSorted(starts, 90);
    let feasibility = "WITHIN_SHIFT";
    let spillover = false;
    const cutoff = closingAtMin;
    if (cutoff !== null) {
      if (startP10 > cutoff) {
        feasibility = "AFTER_CLOSING";
        spillover = true;
      } else if (startP90 > cutoff) {
        feasibility = "AT_RISK_OF_CUTOFF";
      }
    }
    let bestCounter = null;
    let bestVotes = -1;
    for (const [cid, votes] of counterVotes) {
      if (votes > bestVotes && cid !== "?") {
        bestVotes = votes;
        bestCounter = cid;
      }
    }
    ticketsOut[ticketId] = {
      ticketId,
      estimatedWaitMin: {
        p10: percentileSorted(waits, 10),
        p50: percentileSorted(waits, 50),
        p90: percentileSorted(waits, 90)
      },
      estimatedStartAtMin: { p10: startP10, p50: startP50, p90: startP90 },
      estimatedCompleteAtMin: {
        p10: percentileSorted(completes, 10),
        p50: percentileSorted(completes, 50),
        p90: percentileSorted(completes, 90)
      },
      feasibility,
      spillover,
      counterId: bestCounter
    };
  }
  return {
    tickets: ticketsOut,
    iterations,
    mode: deterministic ? "deterministic" : "probabilistic",
    quality: deterministic ? "low" : servedQuality(input.tickets.length, input.counters.length, iterations)
  };
}
function servedQuality(ticketCount, counterCount, iterations) {
  if (ticketCount > 300 || counterCount > 40)
    return iterations >= 40 ? "medium" : "low";
  return iterations >= 40 ? "high" : "medium";
}
function predictNewJoiner(input, durationOf, serviceId) {
  const virtualId = `__joiner__${serviceId}`;
  const maxQueue = input.tickets.filter((t) => t.serviceId === serviceId).reduce((max, t) => Math.max(max, t.queueNumber), 0);
  const virtual = {
    id: virtualId,
    serviceId,
    queueNumber: maxQueue + 1,
    priorityBase: 0,
    priorityCap: 3,
    agingRatePerMin: 0.01,
    waitedMinutes: 0,
    attendanceProb: 1
  };
  const serviceIds = new Set(input.tickets.map((t) => t.serviceId));
  serviceIds.add(serviceId);
  const components = buildComponents([...serviceIds].map((id) => ({ id })), input.counters);
  const component = components.find((c) => c.serviceIds.includes(serviceId)) ?? { serviceIds: [serviceId], counterIds: input.counters.map((c) => c.id) };
  const compTicketSet = new Set(component.serviceIds);
  const compCounterSet = new Set(component.counterIds);
  const result = runSimulation({
    ...input,
    tickets: [...input.tickets.filter((t) => compTicketSet.has(t.serviceId)), virtual],
    counters: input.counters.filter((c) => compCounterSet.has(c.id))
  }, durationOf);
  return result.tickets[virtualId] ?? null;
}
function attachStatsToProvider(durationOf, statsByService, estimateByService) {
  const wrapped = durationOf;
  wrapped.__stats = statsByService;
  wrapped.__estimate = estimateByService;
  return wrapped;
}
// src/index.ts
function assembleEngine(services, counters, tiers, now, config = {}) {
  const businessDefault = tiers.businessDefaultMinutes > 0 ? tiers.businessDefaultMinutes : 10;
  const agencyTier = tiers.agencyAggregate ?? (() => {
    let count = 0;
    let sum = 0;
    for (const stats2 of Object.values(tiers.serviceStats)) {
      const clean = cleanSamples(stats2, config);
      if (clean.length > 0) {
        count += clean.length;
        sum += median(clean) * clean.length;
      }
    }
    return count > 0 ? { avgMinutes: sum / count, sampleCount: count, name: "agency-aggregate" } : { avgMinutes: businessDefault, sampleCount: 0, name: "business-default" };
  })();
  const estimateByService = {};
  const tierByService = {};
  for (const service of services) {
    const sid = service.id;
    const ladder = [];
    for (const [key, stats2] of Object.entries(tiers.staffStats ?? {})) {
      if (!key.startsWith(`${sid}:`))
        continue;
      const est = baselineMinutes(stats2);
      if (est > 0)
        ladder.push({ avgMinutes: est, sampleCount: stats2.sampleCount, name: `staff:${key}` });
    }
    const svcStats = tiers.serviceStats[sid];
    if (svcStats) {
      const est = baselineMinutes(svcStats);
      if (est > 0)
        ladder.push({ avgMinutes: est, sampleCount: svcStats.sampleCount, name: "service" });
    }
    const ownerMinutes = tiers.serviceDefaultMinutes?.[sid];
    if (ownerMinutes != null && ownerMinutes > 0) {
      ladder.push({ avgMinutes: ownerMinutes, sampleCount: 0, name: "owner-default" });
    } else {
      ladder.push(agencyTier);
      ladder.push({ avgMinutes: businessDefault, sampleCount: 0, name: "business-default" });
    }
    const blended = estimateWithLadder(ladder, config);
    tierByService[sid] = blended;
    const svcStatsForSlot = svcStats ?? null;
    const mSlot = svcStatsForSlot ? slotMultiplier(svcStatsForSlot, now) : 1;
    estimateByService[sid] = Math.round(blended.avgMinutes * mSlot * 10) / 10;
  }
  const durationOf = attachStatsToProvider(makeDurationProvider(tiers.serviceStats, estimateByService, config), tiers.serviceStats, estimateByService);
  return {
    estimateByService,
    tierByService,
    run: (input) => runSimulation(input, durationOf),
    predictJoiner: (input, serviceId) => predictNewJoiner(input, durationOf, serviceId),
    predictJoiners: (input, serviceIds) => {
      const maxByService = new Map;
      for (const sid of serviceIds) {
        const max = input.tickets.filter((t) => t.serviceId === sid).reduce((m, t) => Math.max(m, t.queueNumber), 0);
        maxByService.set(sid, max);
      }
      const joiners = serviceIds.map((sid) => ({
        id: `__joiner__${sid}`,
        serviceId: sid,
        queueNumber: (maxByService.get(sid) ?? 0) + 1,
        priorityBase: 0,
        priorityCap: 3,
        agingRatePerMin: 0.01,
        waitedMinutes: 0,
        attendanceProb: 1
      }));
      const result = runSimulation({ ...input, tickets: [...input.tickets, ...joiners] }, durationOf);
      const out = new Map;
      for (const sid of serviceIds)
        out.set(sid, result.tickets[`__joiner__${sid}`] ?? null);
      return out;
    }
  };
}

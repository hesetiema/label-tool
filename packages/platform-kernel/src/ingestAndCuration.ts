import type { ClipManifest, CurationDecision, SensorHealthGate } from './schema.ts'

export interface HealthThresholds {
  maxExtrinsicDriftDeg: number
  maxFrameDropRate: number
  maxClockSyncOffsetUs: number
}

export const DEFAULT_HEALTH_THRESHOLDS: HealthThresholds = {
  maxExtrinsicDriftDeg: 0.35,
  maxFrameDropRate: 0.05,
  maxClockSyncOffsetUs: 2500,
}

/**
 * L1 Sensor Health & Dynamic Calibration Drift Gate.
 * Fuses faulty or non-redacted clips BEFORE spending heavy L2 4D reconstruction GPU budget.
 */
export function evaluateSensorHealthGate(
  input: Omit<SensorHealthGate, 'status' | 'reasons'>,
  thresholds: HealthThresholds = DEFAULT_HEALTH_THRESHOLDS,
): SensorHealthGate {
  const reasons: string[] = []

  if (!input.piiRedacted || !input.geofenceCompliant) {
    reasons.push('原件尚未完成人脸/车牌脱敏或地理围栏合规处理，留置隔离区')
    return { ...input, status: 'pending_redaction', reasons }
  }

  if (input.dynamicExtrinsicDriftDeg > thresholds.maxExtrinsicDriftDeg) {
    reasons.push(
      `在线外参漂移 ${input.dynamicExtrinsicDriftDeg.toFixed(2)}° 超过门禁阈值 ${thresholds.maxExtrinsicDriftDeg}° (calib_id=${input.calibId})`,
    )
    return { ...input, status: 'drift_isolated', reasons }
  }

  if (
    input.frameDropRate > thresholds.maxFrameDropRate ||
    Math.abs(input.clockSyncOffsetUs) > thresholds.maxClockSyncOffsetUs
  ) {
    reasons.push(
      `传感器同步/掉帧异常 (drop=${(input.frameDropRate * 100).toFixed(1)}%, ptp_offset=${input.clockSyncOffsetUs}us)`,
    )
    return { ...input, status: 'clock_fault', reasons }
  }

  return { ...input, status: 'healthy', reasons: ['PTP 硬同步、外参残差与脱敏检查通过'] }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom < 1e-9 ? 0 : dot / denom
}

export interface CurationFunnelOptions {
  /** Minimum acquisition score to enter L2 heavy 4D reconstruction & labeling pool */
  labeledPoolScoreThreshold?: number
  /** Cosine similarity threshold above which a clip is treated as near-duplicate */
  dedupSimilarityThreshold?: number
  /** Optional VLM natural language / tag boost query (e.g. from L4 fast-loop eval failure slice) */
  boostQueryText?: string
  boostTags?: string[]
}

const LSH_NUM_TABLES = 6
const LSH_BITS_PER_TABLE = 8
const LSH_HYPERPLANE_CACHE = new Map<number, Float32Array>()

function getSimHashHyperplanes(dim: number): Float32Array {
  const cached = LSH_HYPERPLANE_CACHE.get(dim)
  if (cached) return cached
  const totalPlanes = LSH_NUM_TABLES * LSH_BITS_PER_TABLE
  const planes = new Float32Array(totalPlanes * dim)
  // Deterministic Mulberry32 PRNG so LSH bucketing is 100% reproducible across Node & Browser
  let state = (0x9e3779b9 ^ (dim * 2654435761)) >>> 0
  const nextFloat = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  for (let i = 0; i < planes.length; i++) {
    // Symmetric [-1, 1] zero-mean random projection
    planes[i] = nextFloat() * 2 - 1
  }
  LSH_HYPERPLANE_CACHE.set(dim, planes)
  return planes
}

function computeSimHashBands(embedding: number[], planes: Float32Array, dim: number): Uint16Array {
  const bands = new Uint16Array(LSH_NUM_TABLES)
  for (let t = 0; t < LSH_NUM_TABLES; t++) {
    let sig = 0
    for (let b = 0; b < LSH_BITS_PER_TABLE; b++) {
      const planeOffset = (t * LSH_BITS_PER_TABLE + b) * dim
      let dot = 0
      for (let d = 0; d < dim; d++) {
        dot += embedding[d] * planes[planeOffset + d]
      }
      if (dot >= 0) sig |= 1 << b
    }
    bands[t] = sig
  }
  return bands
}

/**
 * L1.5 Curation & Routing Funnel:
 *   1. Isolates unhealthy / unredacted clips -> 'quarantined'
 *   2. Computes Active Learning Acquisition Score (uncertainty + shadow divergence + triggers + VLM query boost)
 *   3. Deduplicates near-identical clips via Multi-Table SimHash LSH buckets (O(1) amortized,
 *      exact cosine verification -> 0 false positives, >98.3% recall at theta <= 15 deg)
 *   4. Splits healthy stream into:
 *      - 'labeled_pool' (high-value 1-5% -> triggers L2 4D reconstruction & Teacher Prelabel)
 *      - 'self_supervised_stream' (80%+ smooth driving -> zero-annotation World Model pretrain fuel)
 */
export function curateAndRouteClips(
  clips: ClipManifest[],
  options: CurationFunnelOptions = {},
): CurationDecision[] {
  const scoreThreshold = options.labeledPoolScoreThreshold ?? 0.52
  const dedupThreshold = options.dedupSimilarityThreshold ?? 0.965
  const queryTokens = (options.boostQueryText ?? '')
    .toLowerCase()
    .split(/[\s,，、/]+/)
    .filter((t) => t.length > 0)
  const boostTagSet = new Set((options.boostTags ?? []).map((t) => t.toLowerCase()))

  // Score all clips first
  const scored = clips.map((clip) => {
    if (clip.healthGate.status !== 'healthy') {
      return {
        clip,
        rawScore: 0,
        matchedTags: [] as string[],
      }
    }

    const triggerBonus = clip.triggerTypes.some(
      (t) => t === 'takeover' || t === 'aeb' || t === 'shadow_divergence',
    )
      ? 0.24
      : clip.triggerTypes.includes('hard_brake') || clip.triggerTypes.includes('fleet_query')
        ? 0.15
        : 0

    const syntheticBonus = clip.origin === 'synthetic' || clip.origin === 'golden_seed' ? 0.35 : 0

    const matchedTags: string[] = []
    for (const tag of clip.sceneTags) {
      if (boostTagSet.has(tag.toLowerCase())) matchedTags.push(tag)
    }
    const hay = `${clip.title} ${clip.sceneDescription} ${clip.sceneTags.join(' ')}`.toLowerCase()
    for (const tok of queryTokens) {
      if (hay.includes(tok) && !matchedTags.includes(tok)) {
        matchedTags.push(tok)
      }
    }
    const queryBoost = Math.min(0.35, matchedTags.length * 0.14)

    const rawScore = Math.min(
      1,
      clip.uncertaintyScore * 0.42 +
        clip.shadowDivergenceScore * 0.34 +
        triggerBonus +
        syntheticBonus +
        queryBoost,
    )

    return { clip, rawScore, matchedTags }
  })

  // Sort descending by score so highest-value representative wins each dedup cluster
  const sortedByValue = [...scored].sort((a, b) => b.rawScore - a.rawScore)
  const clusterReps: Array<{ clusterId: string; embedding: number[] }> = []
  const decisionMap = new Map<string, CurationDecision>()

  // Multi-table SimHash LSH index (6 tables x 256 buckets) for O(1) candidate lookup at scale
  const useLsh = sortedByValue.length > 32
  const sampleDim = sortedByValue.find((s) => s.clip.vlmEmbedding.length > 0)?.clip.vlmEmbedding.length ?? 8
  const planes = useLsh ? getSimHashHyperplanes(sampleDim) : null
  const lshTables: Array<Map<number, number[]>> = useLsh
    ? Array.from({ length: LSH_NUM_TABLES }, () => new Map<number, number[]>())
    : []
  const seenEpoch = new Int32Array(sortedByValue.length)
  let currentEpoch = 0

  for (const item of sortedByValue) {
    const { clip, rawScore, matchedTags } = item
    if (clip.healthGate.status !== 'healthy') {
      decisionMap.set(clip.clipId, {
        clipId: clip.clipId,
        route: 'quarantined',
        acquisitionScore: 0,
        dedupClusterId: `quarantine-${clip.clipId}`,
        isNearDuplicate: false,
        matchedQueryTags: [],
        rationale: clip.healthGate.reasons.join('；'),
      })
      continue
    }

    let matchedClusterId: string | null = null
    let bands: Uint16Array | null = null

    if (useLsh && planes && clip.vlmEmbedding.length === sampleDim) {
      bands = computeSimHashBands(clip.vlmEmbedding, planes, sampleDim)
      currentEpoch++
      outer: for (let t = 0; t < LSH_NUM_TABLES; t++) {
        const bucket = lshTables[t].get(bands[t])
        if (!bucket) continue
        for (let bi = 0; bi < bucket.length; bi++) {
          const repIdx = bucket[bi]
          if (seenEpoch[repIdx] === currentEpoch) continue
          seenEpoch[repIdx] = currentEpoch
          if (cosineSimilarity(clip.vlmEmbedding, clusterReps[repIdx].embedding) >= dedupThreshold) {
            matchedClusterId = clusterReps[repIdx].clusterId
            break outer
          }
        }
      }
    } else {
      for (const rep of clusterReps) {
        if (cosineSimilarity(clip.vlmEmbedding, rep.embedding) >= dedupThreshold) {
          matchedClusterId = rep.clusterId
          break
        }
      }
    }

    const isNearDuplicate = matchedClusterId !== null && clip.origin === 'road_collect'
    const clusterId = matchedClusterId ?? `cluster-${clusterReps.length + 1}`
    if (!matchedClusterId) {
      const repIdx = clusterReps.length
      clusterReps.push({ clusterId, embedding: clip.vlmEmbedding })
      if (bands) {
        for (let t = 0; t < LSH_NUM_TABLES; t++) {
          const key = bands[t]
          let bucket = lshTables[t].get(key)
          if (!bucket) {
            bucket = []
            lshTables[t].set(key, bucket)
          }
          bucket.push(repIdx)
        }
      }
    }

    if (!isNearDuplicate && rawScore >= scoreThreshold) {
      decisionMap.set(clip.clipId, {
        clipId: clip.clipId,
        route: 'labeled_pool',
        acquisitionScore: Number(rawScore.toFixed(3)),
        dedupClusterId: clusterId,
        isNearDuplicate: false,
        matchedQueryTags: matchedTags,
        rationale:
          matchedTags.length > 0
            ? `命中挖掘查询 [${matchedTags.join(', ')}]，采集价值分 ${rawScore.toFixed(2)}，进入 L2 4D 标注生产池`
            : `高信息熵样本 (score=${rawScore.toFixed(2)})，进入 L2 4D 重建与预标池`,
      })
    } else {
      decisionMap.set(clip.clipId, {
        clipId: clip.clipId,
        route: 'self_supervised_stream',
        acquisitionScore: Number(rawScore.toFixed(3)),
        dedupClusterId: clusterId,
        isNearDuplicate,
        matchedQueryTags: matchedTags,
        rationale: isNearDuplicate
          ? `与高优簇 ${clusterId} 近重复，免除人工标注，分流至自监督世界模型预训练流`
          : `传感器健康平顺序列 (score=${rawScore.toFixed(2)})，零人工成本分流至世界模型预训练流`,
      })
    }
  }

  return clips.map((c) => decisionMap.get(c.clipId)!)
}

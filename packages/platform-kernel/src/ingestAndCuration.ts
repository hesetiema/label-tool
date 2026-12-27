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

/**
 * L1.5 Curation & Routing Funnel:
 *   1. Isolates unhealthy / unredacted clips -> 'quarantined'
 *   2. Computes Active Learning Acquisition Score (uncertainty + shadow divergence + triggers + VLM query boost)
 *   3. Deduplicates near-identical clips via VLM embedding cosine similarity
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
    for (const rep of clusterReps) {
      if (cosineSimilarity(clip.vlmEmbedding, rep.embedding) >= dedupThreshold) {
        matchedClusterId = rep.clusterId
        break
      }
    }

    const isNearDuplicate = matchedClusterId !== null && clip.origin === 'road_collect'
    const clusterId = matchedClusterId ?? `cluster-${clusterReps.length + 1}`
    if (!matchedClusterId) {
      clusterReps.push({ clusterId, embedding: clip.vlmEmbedding })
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

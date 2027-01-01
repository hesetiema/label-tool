import { DEFAULT_ONTOLOGY_V2_1 } from './ontology.ts'
import type {
  AnnotationSnapshot,
  CommandOp,
  DynamicTrack4D,
  MaterializedBox4D,
  TrackKeyframe,
  Vec3,
  VisibilitySpan,
  VisibilityState,
  WorldState4D,
} from './schema.ts'

export function normalizeAngleRad(rad: number): number {
  let a = rad
  while (a > Math.PI) a -= Math.PI * 2
  while (a <= -Math.PI) a += Math.PI * 2
  return a
}

export function lerpAngleRad(a: number, b: number, t: number): number {
  const delta = normalizeAngleRad(b - a)
  return normalizeAngleRad(a + delta * t)
}

export function lerpVec3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

export function visibilityAtTimestamp(
  spans: VisibilitySpan[],
  timestampMs: number,
  keyframes: TrackKeyframe[],
): VisibilityState {
  for (const span of spans) {
    if (timestampMs >= span.startMs && timestampMs <= span.endMs) {
      return span.state
    }
  }
  if (keyframes.length === 0) return 'out_of_range'
  const first = keyframes[0].timestampMs
  const last = keyframes[keyframes.length - 1].timestampMs
  if (timestampMs < first || timestampMs > last) return 'out_of_range'
  return 'visible'
}

/**
 * Materialize 4D continuous tracks into Z-up 3D oriented bounding boxes at `timestampMs`.
 */
export function materializeFrameBoxes(
  world: WorldState4D,
  timestampMs: number,
  includeRejected = false,
): MaterializedBox4D[] {
  const out: MaterializedBox4D[] = []

  for (const track of Object.values(world.dynamicTracks)) {
    if (!includeRejected && track.reviewState === 'rejected') continue
    const kfs = [...track.keyframes].sort((a, b) => a.timestampMs - b.timestampMs)
    if (kfs.length === 0) continue

    const first = kfs[0]
    const last = kfs[kfs.length - 1]
    if (timestampMs < first.timestampMs || timestampMs > last.timestampMs) continue

    const visibility = visibilityAtTimestamp(track.visibilitySpans, timestampMs, kfs)
    if (visibility === 'out_of_range') continue

    // Exact keyframe hit
    const exact = kfs.find((k) => Math.abs(k.timestampMs - timestampMs) <= 1)
    if (exact) {
      const vel = exact.velocityWorld ?? estimateVelocityAt(kfs, timestampMs)
      const speed = Math.hypot(vel[0], vel[1], vel[2])
      out.push({
        trackId: track.trackId,
        category: track.category,
        center: [...exact.poseWorld.position],
        size: track.isRigid ? [...track.canonicalSize] : [...exact.size],
        yaw: normalizeAngleRad(exact.poseWorld.yaw),
        isKeyframe: true,
        visibility,
        confidence: exact.confidence,
        source: exact.source,
        reviewState: track.reviewState ?? exact.reviewState,
        velocityMps: Number(speed.toFixed(2)),
        velocityVec: vel,
        attributes: { ...exact.attributes },
        observedPoints: exact.observedPoints,
      })
      continue
    }

    // Find bracketing keyframes for continuous 4D interpolation
    let prev = first
    let next = last
    for (let i = 0; i < kfs.length - 1; i++) {
      if (kfs[i].timestampMs <= timestampMs && timestampMs <= kfs[i + 1].timestampMs) {
        prev = kfs[i]
        next = kfs[i + 1]
        break
      }
    }

    const spanMs = Math.max(1, next.timestampMs - prev.timestampMs)
    const t = (timestampMs - prev.timestampMs) / spanMs
    const center = lerpVec3(prev.poseWorld.position, next.poseWorld.position, t)
    const yaw = lerpAngleRad(prev.poseWorld.yaw, next.poseWorld.yaw, t)
    const size = track.isRigid ? [...track.canonicalSize] : lerpVec3(prev.size, next.size, t)
    const dtSec = spanMs / 1000
    const velocityVec: Vec3 = [
      (next.poseWorld.position[0] - prev.poseWorld.position[0]) / dtSec,
      (next.poseWorld.position[1] - prev.poseWorld.position[1]) / dtSec,
      (next.poseWorld.position[2] - prev.poseWorld.position[2]) / dtSec,
    ]
    const speed = Math.hypot(velocityVec[0], velocityVec[1], velocityVec[2])

    out.push({
      trackId: track.trackId,
      category: track.category,
      center,
      size: size as Vec3,
      yaw,
      isKeyframe: false,
      visibility,
      confidence: Number((prev.confidence * (1 - t) + next.confidence * t).toFixed(3)),
      source: 'interpolated',
      reviewState: track.reviewState,
      velocityMps: Number(speed.toFixed(2)),
      velocityVec,
      attributes: t < 0.5 ? { ...prev.attributes } : { ...next.attributes },
    })
  }

  return out
}

function estimateVelocityAt(sortedKfs: TrackKeyframe[], timestampMs: number): Vec3 {
  if (sortedKfs.length < 2) return [0, 0, 0]
  let idx = sortedKfs.findIndex((k) => k.timestampMs >= timestampMs)
  if (idx <= 0) idx = 1
  const a = sortedKfs[idx - 1]
  const b = sortedKfs[idx]
  const dt = Math.max(0.001, (b.timestampMs - a.timestampMs) / 1000)
  return [
    (b.poseWorld.position[0] - a.poseWorld.position[0]) / dt,
    (b.poseWorld.position[1] - a.poseWorld.position[1]) / dt,
    (b.poseWorld.position[2] - a.poseWorld.position[2]) / dt,
  ]
}

export interface TrackTrajectoryPolyline {
  trackId: string
  category: string
  points: Array<{ timestampMs: number; position: Vec3; isKeyframe: boolean }>
}

function ensureSortedKeyframes(kfs: TrackKeyframe[]): TrackKeyframe[] {
  for (let i = 1; i < kfs.length; i++) {
    if (kfs[i].timestampMs < kfs[i - 1].timestampMs) {
      return [...kfs].sort((a, b) => a.timestampMs - b.timestampMs)
    }
  }
  return kfs
}

/**
 * Monotonic two-pointer 4D trajectory extraction (O(Tracks * (K + T)), zero temp WorldState4D).
 */
export function extractTrackTrajectories(
  world: WorldState4D,
  sampleTimestampsMs?: number[],
): TrackTrajectoryPolyline[] {
  const result: TrackTrajectoryPolyline[] = []

  let sortedSamples: number[] | undefined
  if (sampleTimestampsMs && sampleTimestampsMs.length > 0) {
    let isSorted = true
    for (let i = 1; i < sampleTimestampsMs.length; i++) {
      if (sampleTimestampsMs[i] < sampleTimestampsMs[i - 1]) {
        isSorted = false
        break
      }
    }
    sortedSamples = isSorted ? sampleTimestampsMs : [...sampleTimestampsMs].sort((a, b) => a - b)
  }

  for (const track of Object.values(world.dynamicTracks)) {
    if (track.reviewState === 'rejected') continue
    const kfs = ensureSortedKeyframes(track.keyframes)
    const kfLen = kfs.length
    if (kfLen === 0) continue

    const firstTs = kfs[0].timestampMs
    const lastTs = kfs[kfLen - 1].timestampMs
    const pts: TrackTrajectoryPolyline['points'] = []

    if (!sortedSamples) {
      for (let i = 0; i < kfLen; i++) {
        const kf = kfs[i]
        const vis = visibilityAtTimestamp(track.visibilitySpans, kf.timestampMs, kfs)
        if (vis === 'out_of_range') continue
        pts.push({
          timestampMs: kf.timestampMs,
          position: [kf.poseWorld.position[0], kf.poseWorld.position[1], kf.poseWorld.position[2]],
          isKeyframe: true,
        })
      }
    } else {
      let kfIdx = 0
      for (let s = 0; s < sortedSamples.length; s++) {
        const ts = sortedSamples[s]
        if (ts < firstTs) continue
        if (ts > lastTs) break

        const vis = visibilityAtTimestamp(track.visibilitySpans, ts, kfs)
        if (vis === 'out_of_range') continue

        // Advance monotonic keyframe pointer so kfs[kfIdx].timestampMs <= ts <= kfs[kfIdx+1].timestampMs
        while (kfIdx + 1 < kfLen && kfs[kfIdx + 1].timestampMs < ts) {
          kfIdx++
        }

        const prev = kfs[kfIdx]
        if (Math.abs(prev.timestampMs - ts) <= 1) {
          pts.push({
            timestampMs: ts,
            position: [
              prev.poseWorld.position[0],
              prev.poseWorld.position[1],
              prev.poseWorld.position[2],
            ],
            isKeyframe: true,
          })
          continue
        }

        const next = kfIdx + 1 < kfLen ? kfs[kfIdx + 1] : prev
        if (Math.abs(next.timestampMs - ts) <= 1) {
          pts.push({
            timestampMs: ts,
            position: [
              next.poseWorld.position[0],
              next.poseWorld.position[1],
              next.poseWorld.position[2],
            ],
            isKeyframe: true,
          })
          continue
        }

        const spanMs = Math.max(1, next.timestampMs - prev.timestampMs)
        const t = (ts - prev.timestampMs) / spanMs
        pts.push({
          timestampMs: ts,
          position: lerpVec3(prev.poseWorld.position, next.poseWorld.position, t),
          isKeyframe: false,
        })
      }
    }

    if (pts.length > 0) {
      result.push({
        trackId: track.trackId,
        category: track.category,
        points: pts,
      })
    }
  }

  return result
}

export function createEmptySnapshot(
  clipId: string,
  ontologyVersion = DEFAULT_ONTOLOGY_V2_1.version,
): AnnotationSnapshot {
  return {
    clipId,
    ontologyVersion,
    world: {
      clipId,
      dynamicTracks: {},
      staticEnv: {
        lanes: {},
        trafficSignals: {},
        reconstructionLevel: 'rigid_point_agg',
      },
    },
    vla: {
      clipId,
      actionChannels: {
        timestampsMs: [],
        steerRad: [],
        accelMps2: [],
        speedMps: [],
      },
      instructionSegments: [],
      reasoningChains: [],
      preferenceComparisons: [],
    },
    occOverrides: [],
    issueResolutions: {},
  }
}

export function cloneSnapshot(snap: AnnotationSnapshot): AnnotationSnapshot {
  return JSON.parse(JSON.stringify(snap)) as AnnotationSnapshot
}

function cloneTrackShallow(track: DynamicTrack4D): DynamicTrack4D {
  return {
    ...track,
    canonicalSize: [track.canonicalSize[0], track.canonicalSize[1], track.canonicalSize[2]],
    keyframes: [...track.keyframes],
    visibilitySpans: [...track.visibilitySpans],
  }
}

/**
 * Pure event-sourced CommandOp reducer with Copy-on-Write Structural Sharing.
 * Untouched tracks, lanes, VLA segments, and overrides retain their original references
 * (O(ops) instead of O(snapshot) JSON deep-clone; 100% immutable with respect to `base`).
 */
export function applyCommandOps(
  base: AnnotationSnapshot,
  ops: CommandOp[],
): AnnotationSnapshot {
  if (ops.length === 0) return base

  let dynamicTracks = base.world.dynamicTracks
  let tracksCloned = false
  const clonedTrackIds = new Set<string>()

  let lanes = base.world.staticEnv.lanes
  let lanesCloned = false

  let instructionSegments = base.vla.instructionSegments
  let segmentsCloned = false
  let reasoningChains = base.vla.reasoningChains
  let chainsCloned = false
  let preferenceComparisons = base.vla.preferenceComparisons
  let prefsCloned = false

  let occOverrides = base.occOverrides
  let occCloned = false
  let issueResolutions = base.issueResolutions
  let resCloned = false

  const ensureTracksMap = () => {
    if (!tracksCloned) {
      dynamicTracks = { ...dynamicTracks }
      tracksCloned = true
    }
    return dynamicTracks
  }

  const ensureTrackMutable = (trackId: string): DynamicTrack4D | undefined => {
    const map = ensureTracksMap()
    const existing = map[trackId]
    if (!existing) return undefined
    if (!clonedTrackIds.has(trackId)) {
      const copy = cloneTrackShallow(existing)
      map[trackId] = copy
      clonedTrackIds.add(trackId)
      return copy
    }
    return existing
  }

  for (const op of ops) {
    switch (op.op) {
      case 'UPSERT_TRACK_KEYFRAME': {
        let track = ensureTrackMutable(op.trackId)
        const cat = op.category ?? track?.category ?? 'vehicle.car'
        const catRule = DEFAULT_ONTOLOGY_V2_1.categories[cat]
        if (!track) {
          track = {
            trackId: op.trackId,
            category: cat,
            isRigid: catRule?.isRigid ?? true,
            canonicalSize: [op.keyframe.size[0], op.keyframe.size[1], op.keyframe.size[2]],
            keyframes: [
              {
                ...op.keyframe,
                poseWorld: {
                  ...op.keyframe.poseWorld,
                  position: [
                    op.keyframe.poseWorld.position[0],
                    op.keyframe.poseWorld.position[1],
                    op.keyframe.poseWorld.position[2],
                  ],
                },
                size: [op.keyframe.size[0], op.keyframe.size[1], op.keyframe.size[2]],
                attributes: { ...op.keyframe.attributes },
                reviewState:
                  op.keyframe.reviewState ??
                  (op.keyframe.source === 'human_edit' ? 'modified' : 'pending'),
              },
            ],
            visibilitySpans: [],
            reviewState:
              op.keyframe.reviewState ??
              (op.keyframe.source === 'human_edit' ? 'modified' : 'pending'),
          }
          ensureTracksMap()[op.trackId] = track
          clonedTrackIds.add(op.trackId)
        } else {
          if (op.category) track.category = op.category
          const isHumanEdit = op.keyframe.source === 'human_edit'
          const nextKf: TrackKeyframe = {
            ...op.keyframe,
            poseWorld: {
              ...op.keyframe.poseWorld,
              position: [
                op.keyframe.poseWorld.position[0],
                op.keyframe.poseWorld.position[1],
                op.keyframe.poseWorld.position[2],
              ],
            },
            size: [op.keyframe.size[0], op.keyframe.size[1], op.keyframe.size[2]],
            attributes: { ...op.keyframe.attributes },
            reviewState: op.keyframe.reviewState ?? (isHumanEdit ? 'modified' : track.reviewState),
          }
          const existingIdx = track.keyframes.findIndex(
            (k) => Math.abs(k.timestampMs - op.keyframe.timestampMs) <= 1,
          )
          if (existingIdx >= 0) {
            track.keyframes[existingIdx] = nextKf
          } else {
            track.keyframes.push(nextKf)
            track.keyframes.sort((a, b) => a.timestampMs - b.timestampMs)
          }
          if (isHumanEdit) {
            track.reviewState = 'modified'
          }
          if (track.isRigid) {
            track.canonicalSize = [op.keyframe.size[0], op.keyframe.size[1], op.keyframe.size[2]]
          }
        }
        break
      }

      case 'DELETE_TRACK': {
        if (dynamicTracks[op.trackId]) {
          delete ensureTracksMap()[op.trackId]
          clonedTrackIds.delete(op.trackId)
        }
        break
      }

      case 'UPDATE_TRACK_META': {
        const track = ensureTrackMutable(op.trackId)
        if (track) {
          if (op.category) {
            track.category = op.category
            track.isRigid = DEFAULT_ONTOLOGY_V2_1.categories[op.category]?.isRigid ?? track.isRigid
          }
          if (op.canonicalSize) {
            track.canonicalSize = [op.canonicalSize[0], op.canonicalSize[1], op.canonicalSize[2]]
            if (track.isRigid) {
              track.keyframes = track.keyframes.map((kf) => ({
                ...kf,
                size: [op.canonicalSize![0], op.canonicalSize![1], op.canonicalSize![2]],
              }))
            }
          }
          if (op.visibilitySpans) {
            track.visibilitySpans = op.visibilitySpans.map((s) => ({ ...s }))
          }
          if (track.reviewState === 'pending' || track.reviewState === 'accepted') {
            track.reviewState = 'modified'
          }
        }
        break
      }

      case 'SPLIT_TRACK': {
        const src = ensureTrackMutable(op.sourceTrackId)
        if (src) {
          const before = src.keyframes.filter((k) => k.timestampMs < op.splitAtMs)
          const after = src.keyframes.filter((k) => k.timestampMs >= op.splitAtMs)
          if (before.length > 0 && after.length > 0) {
            src.keyframes = before
            const splitTrack: DynamicTrack4D = {
              ...src,
              trackId: op.newTrackId,
              canonicalSize: [src.canonicalSize[0], src.canonicalSize[1], src.canonicalSize[2]],
              visibilitySpans: src.visibilitySpans.map((s) => ({ ...s })),
              keyframes: after,
            }
            ensureTracksMap()[op.newTrackId] = splitTrack
            clonedTrackIds.add(op.newTrackId)
          }
        }
        break
      }

      case 'MERGE_TRACKS': {
        const primary = ensureTrackMutable(op.primaryTrackId)
        const secondary = dynamicTracks[op.secondaryTrackId]
        if (primary && secondary && op.primaryTrackId !== op.secondaryTrackId) {
          const mergedMap = new Map<number, TrackKeyframe>()
          for (const kf of primary.keyframes) mergedMap.set(kf.timestampMs, kf)
          for (const kf of secondary.keyframes) {
            if (!mergedMap.has(kf.timestampMs)) mergedMap.set(kf.timestampMs, kf)
          }
          primary.keyframes = [...mergedMap.values()].sort((a, b) => a.timestampMs - b.timestampMs)
          delete ensureTracksMap()[op.secondaryTrackId]
          clonedTrackIds.delete(op.secondaryTrackId)
        }
        break
      }

      case 'UPSERT_LANE': {
        if (!lanesCloned) {
          lanes = { ...lanes }
          lanesCloned = true
        }
        lanes[op.lane.laneId] = op.lane
        break
      }

      case 'UPSERT_VLA_SEGMENT': {
        if (!segmentsCloned) {
          instructionSegments = [...instructionSegments]
          segmentsCloned = true
        }
        const idx = instructionSegments.findIndex((s) => s.segmentId === op.segment.segmentId)
        if (idx >= 0) instructionSegments[idx] = op.segment
        else instructionSegments.push(op.segment)
        break
      }

      case 'UPSERT_COT_CHAIN': {
        if (!chainsCloned) {
          reasoningChains = [...reasoningChains]
          chainsCloned = true
        }
        const idx = reasoningChains.findIndex((c) => c.chainId === op.chain.chainId)
        if (idx >= 0) reasoningChains[idx] = op.chain
        else reasoningChains.push(op.chain)
        break
      }

      case 'SET_PREFERENCE_ORDER': {
        const idx = preferenceComparisons.findIndex((c) => c.comparisonId === op.comparisonId)
        if (idx >= 0) {
          if (!prefsCloned) {
            preferenceComparisons = [...preferenceComparisons]
            prefsCloned = true
          }
          preferenceComparisons[idx] = {
            ...preferenceComparisons[idx],
            preferredOrder: [...op.preferredOrder],
            annotatorId: op.annotatorId,
          }
        }
        break
      }

      case 'APPLY_OCC_OVERRIDE_PATCH': {
        if (!occCloned) {
          occOverrides = [...occOverrides]
          occCloned = true
        }
        const existingIdx = occOverrides.findIndex((p) => p.patchId === op.patch.patchId)
        if (existingIdx >= 0) occOverrides[existingIdx] = op.patch
        else occOverrides.push(op.patch)
        break
      }

      case 'RESOLVE_RESIDUAL_ISSUE': {
        if (!resCloned) {
          issueResolutions = { ...issueResolutions }
          resCloned = true
        }
        issueResolutions[op.issueId] = op.resolution
        break
      }

      case 'REVIEW_PRELABEL_TRACK': {
        const track = ensureTrackMutable(op.trackId)
        if (track) {
          track.reviewState = op.decision
          if (op.decision === 'rejected') {
            track.rejectReasonCode = op.reasonCode ?? 'PRELABEL_FALSE_POSITIVE'
            track.keyframes = track.keyframes.map((kf) => ({
              ...kf,
              reviewState: 'rejected',
            }))
          } else {
            track.rejectReasonCode = undefined
            track.keyframes = track.keyframes.map((kf) => ({
              ...kf,
              confidence: 1.0,
              reviewState: 'accepted',
            }))
          }
        }
        break
      }
    }
  }

  const nextStaticEnv = lanesCloned ? { ...base.world.staticEnv, lanes } : base.world.staticEnv
  const nextWorld =
    tracksCloned || lanesCloned
      ? { ...base.world, dynamicTracks, staticEnv: nextStaticEnv }
      : base.world
  const nextVla =
    segmentsCloned || chainsCloned || prefsCloned
      ? {
          ...base.vla,
          instructionSegments,
          reasoningChains,
          preferenceComparisons,
        }
      : base.vla

  return {
    ...base,
    world: nextWorld,
    vla: nextVla,
    occOverrides,
    issueResolutions,
  }
}

export interface MergeConflictItem {
  targetKey: string
  oursOp: CommandOp
  theirsOp: CommandOp
}

function opConflictKey(op: CommandOp): string {
  switch (op.op) {
    case 'UPSERT_TRACK_KEYFRAME':
      return `track:${op.trackId}@${op.keyframe.timestampMs}`
    case 'DELETE_TRACK':
    case 'UPDATE_TRACK_META':
      return `track:${op.trackId}:meta`
    case 'SPLIT_TRACK':
      return `track:${op.sourceTrackId}:topology`
    case 'MERGE_TRACKS':
      return `track:${op.primaryTrackId}+${op.secondaryTrackId}:topology`
    case 'UPSERT_LANE':
      return `lane:${op.lane.laneId}`
    case 'UPSERT_VLA_SEGMENT':
      return `vla:${op.segment.segmentId}`
    case 'UPSERT_COT_CHAIN':
      return `cot:${op.chain.chainId}`
    case 'SET_PREFERENCE_ORDER':
      return `pref:${op.comparisonId}`
    case 'APPLY_OCC_OVERRIDE_PATCH':
      return `occ:${op.patch.frameIdx}:${op.patch.patchId}`
    case 'RESOLVE_RESIDUAL_ISSUE':
      return `issue:${op.issueId}`
    case 'REVIEW_PRELABEL_TRACK':
      return `track:${op.trackId}:review`
  }
}

/**
 * Git-for-Data Three-Way CommandOp Merger:
 * Disjoint edits (e.g. Reviewer A fixes Track-1 while Reviewer B aligns VLA segment) merge cleanly;
 * overlapping edits on the exact same entity+timestamp surface structured conflicts for arbitration.
 */
export function threeWayMergeOps(
  oursOps: CommandOp[],
  theirsOps: CommandOp[],
): { mergedOps: CommandOp[]; conflicts: MergeConflictItem[] } {
  const oursByKey = new Map<string, CommandOp>()
  for (const op of oursOps) oursByKey.set(opConflictKey(op), op)

  const conflicts: MergeConflictItem[] = []
  const mergedOps: CommandOp[] = [...oursOps]

  for (const theirOp of theirsOps) {
    const key = opConflictKey(theirOp)
    const ourOp = oursByKey.get(key)
    if (!ourOp) {
      mergedOps.push(theirOp)
      continue
    }
    if (JSON.stringify(ourOp) !== JSON.stringify(theirOp)) {
      conflicts.push({
        targetKey: key,
        oursOp: ourOp,
        theirsOp: theirOp,
      })
    }
  }

  return { mergedOps, conflicts }
}

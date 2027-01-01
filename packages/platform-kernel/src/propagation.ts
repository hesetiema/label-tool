import type {
  AnnotationSnapshot,
  ClipManifest,
  CommandOp,
  TrackKeyframe,
  Vec3,
} from './schema.ts'
import { materializeFrameBoxes } from './world4d.ts'

export interface TrackPropagationOptions {
  trackId: string
  sourceTimestampMs: number
  /** Optional per-frame refinement callback (e.g. CSR PCA auto-fit against frame LiDAR) */
  refineAtFrame?: (params: {
    frameIdx: number
    timestampMs: number
    predictedCenter: Vec3
    predictedSize: Vec3
    predictedYaw: number
  }) => {
    center: Vec3
    size: Vec3
    yaw: number
    observedPoints?: number
  } | null
  /** Maximum number of forward frames to propagate (default: all remaining frames) */
  maxFrames?: number
}

export interface TrackPropagationPlan {
  trackId: string
  propagatedFrames: number
  ops: CommandOp[]
}

/**
 * 4D Cross-Frame Track Propagation:
 * Predicts forward poses from `sourceTimestampMs` using constant-velocity kinematics
 * (with optional per-frame LiDAR CSR PCA refinement) and emits standard `UPSERT_TRACK_KEYFRAME`
 * `CommandOp[]` so propagation stays versioned, undoable, and Re-Gate validated.
 */
export function planTrackPropagationOps(
  clip: ClipManifest,
  snapshot: AnnotationSnapshot,
  options: TrackPropagationOptions,
): TrackPropagationPlan {
  const track = snapshot.world.dynamicTracks[options.trackId]
  if (!track || track.reviewState === 'rejected') {
    return { trackId: options.trackId, propagatedFrames: 0, ops: [] }
  }

  const boxesAtSource = materializeFrameBoxes(snapshot.world, options.sourceTimestampMs)
  const sourceBox = boxesAtSource.find((b) => b.trackId === options.trackId)
  if (!sourceBox) {
    return { trackId: options.trackId, propagatedFrames: 0, ops: [] }
  }

  const futureFrames = clip.timeline
    .filter((f) => f.timestampMs > options.sourceTimestampMs)
    .sort((a, b) => a.timestampMs - b.timestampMs)

  const limitedFrames =
    options.maxFrames !== undefined ? futureFrames.slice(0, options.maxFrames) : futureFrames

  let curCenter: Vec3 = [...sourceBox.center]
  let curSize: Vec3 = [...sourceBox.size]
  let curYaw = sourceBox.yaw
  let curVel: Vec3 = [...sourceBox.velocityVec]
  let prevTs = options.sourceTimestampMs

  const ops: CommandOp[] = []

  for (const frame of limitedFrames) {
    const dtSec = Math.max(0.001, (frame.timestampMs - prevTs) / 1000)
    const predCenter: Vec3 = [
      Number((curCenter[0] + curVel[0] * dtSec).toFixed(3)),
      Number((curCenter[1] + curVel[1] * dtSec).toFixed(3)),
      Number((curCenter[2] + curVel[2] * dtSec).toFixed(3)),
    ]

    const refined = options.refineAtFrame
      ? options.refineAtFrame({
          frameIdx: frame.frameIdx,
          timestampMs: frame.timestampMs,
          predictedCenter: predCenter,
          predictedSize: curSize,
          predictedYaw: curYaw,
        })
      : null

    const nextCenter: Vec3 = refined ? refined.center : predCenter
    const nextSize: Vec3 = refined ? refined.size : [...curSize]
    const nextYaw = refined ? refined.yaw : curYaw

    // Smooth velocity update when LiDAR refinement moved the predicted center
    if (refined) {
      curVel = [
        (nextCenter[0] - curCenter[0]) / dtSec,
        (nextCenter[1] - curCenter[1]) / dtSec,
        (nextCenter[2] - curCenter[2]) / dtSec,
      ]
    }

    const kf: TrackKeyframe = {
      timestampMs: frame.timestampMs,
      poseWorld: { position: nextCenter, yaw: nextYaw },
      size: nextSize,
      velocityWorld: [
        Number(curVel[0].toFixed(3)),
        Number(curVel[1].toFixed(3)),
        Number(curVel[2].toFixed(3)),
      ],
      attributes: { ...sourceBox.attributes },
      source: 'human_edit',
      confidence: refined ? 0.96 : 0.88,
      observedPoints: refined?.observedPoints,
      reviewState: 'modified',
    }

    ops.push({
      op: 'UPSERT_TRACK_KEYFRAME',
      trackId: track.trackId,
      category: track.category,
      keyframe: kf,
    })

    curCenter = nextCenter
    curSize = nextSize
    curYaw = nextYaw
    prevTs = frame.timestampMs
  }

  return {
    trackId: track.trackId,
    propagatedFrames: ops.length,
    ops,
  }
}

/**
 * ============================================================================
 * @scenio/scene-editor <-> @label-platform/kernel Pure Isomorphic Bridge
 * ============================================================================
 * Zero DOM & Zero Three.js dependencies:
 *  - Maps materialized 4D boxes to SceneDocument schema v6 (`type: "custom"`).
 *  - Maps Gizmo `Transform` commits (single & multi-select batch) back to
 *    4D `UPSERT_TRACK_KEYFRAME` CommandOps (enforcing Z-up yaw-only constraint).
 *  - Drives incremental controlled-mode frame scrubbing (`syncObjectTransform` +
 *    `updateObjectParams` + `addObject`/`removeObject`) against either `<scene-editor>`
 *    or headless `createSceneEditor({ runtime: new FakeRuntime() })`.
 *  - Demonstrates `@scenio/scene-editor` AI Agent Tool Protocol (`SceneToolExecutor`)
 *    atomic transactions (`executeTransaction`).
 */
import {
  createSceneDocument,
  type SceneDocument,
  type SceneObjectDTO,
  type SceneToolCall,
  type SceneToolExecutor,
  type Transform,
} from '@scenio/scene-editor'
import {
  normalizeAngleRad,
  type CommandOp,
  type MaterializedBox4D,
  type OntologySpec,
  type Vec3,
} from '@label-platform/kernel'

export const TRACK_OBB_FACTORY = 'track-obb-3d'
export const MIN_OBB_EXTENT_M = 0.25

export interface TrackObbVisualParams {
  colorHex: string
  category: string
  isAiDraft: boolean
  isOccluded: boolean
  hasOpenIssue: boolean
  confidence: number
}

export interface ControlledSceneTarget {
  getDocument(): SceneDocument
  addObject(dto: SceneObjectDTO): Promise<void>
  removeObject(id: string): void
  syncObjectTransform(id: string, transform: Transform): void
  updateObjectParams?(id: string, params: Record<string, unknown> | undefined): boolean
}

export function materializedBoxToTransform(
  box: Pick<MaterializedBox4D, 'center' | 'size' | 'yaw'>,
): Transform {
  return {
    position: [box.center[0], box.center[1], box.center[2]],
    rotation: [0, 0, normalizeAngleRad(box.yaw)],
    scale: [box.size[0], box.size[1], box.size[2]],
  }
}

export function buildTrackObbParams(
  box: MaterializedBox4D,
  ontology: OntologySpec,
  hasOpenIssue: boolean,
): TrackObbVisualParams {
  const catRule = ontology.categories[box.category]
  return {
    colorHex: catRule?.colorHex ?? '#38bdf8',
    category: box.category,
    isAiDraft: box.source === 'ai_auto' && box.confidence < 0.85,
    isOccluded:
      box.visibility === 'partially_occluded' || box.visibility === 'fully_occluded',
    hasOpenIssue,
    confidence: box.confidence,
  }
}

export function materializedBoxToSceneDto(
  box: MaterializedBox4D,
  ontology: OntologySpec,
  hasOpenIssue: boolean,
): SceneObjectDTO {
  const params = buildTrackObbParams(box, ontology, hasOpenIssue)
  return {
    id: box.trackId,
    type: 'custom',
    name: `${box.category} (${box.trackId})`,
    factory: TRACK_OBB_FACTORY,
    params: { ...params },
    metadata: {
      category: box.category,
      confidence: box.confidence,
      isKeyframe: box.isKeyframe,
    },
    ...materializedBoxToTransform(box),
  }
}

/**
 * Convert a 3D Gizmo `Transform` commit back into a canonical 4D `UPSERT_TRACK_KEYFRAME` CommandOp.
 * Enforces Z-up yaw-only constraint (zeroes any accidental roll/pitch) and minimum physical box size.
 */
export function transformToTrackKeyframeOp(params: {
  trackId: string
  transform: Transform
  timestampMs: number
  existingBox?: MaterializedBox4D
}): CommandOp {
  const clampedSize: Vec3 = [
    Number(Math.max(MIN_OBB_EXTENT_M, Math.abs(params.transform.scale[0])).toFixed(3)),
    Number(Math.max(MIN_OBB_EXTENT_M, Math.abs(params.transform.scale[1])).toFixed(3)),
    Number(Math.max(MIN_OBB_EXTENT_M, Math.abs(params.transform.scale[2])).toFixed(3)),
  ]
  const position: Vec3 = [
    Number(params.transform.position[0].toFixed(3)),
    Number(params.transform.position[1].toFixed(3)),
    Number(params.transform.position[2].toFixed(3)),
  ]
  const yaw = Number(normalizeAngleRad(params.transform.rotation[2]).toFixed(4))

  return {
    op: 'UPSERT_TRACK_KEYFRAME',
    trackId: params.trackId,
    category: params.existingBox?.category,
    keyframe: {
      timestampMs: params.timestampMs,
      poseWorld: {
        position,
        yaw,
      },
      size: clampedSize,
      attributes: params.existingBox?.attributes ?? {},
      source: 'human_edit',
      confidence: 1.0,
      observedPoints: params.existingBox?.observedPoints,
    },
  }
}

/**
 * Create the initial Z-up schema v6 SceneDocument for `<scene-editor up-axis="z">`.
 */
export function create4DSceneDocument(params: {
  clipId: string
  boxes: MaterializedBox4D[]
  ontology: OntologySpec
  issueTrackIds: Set<string>
  background?: string
}): SceneDocument {
  return createSceneDocument({
    sceneId: `clip-${params.clipId}`,
    objects: params.boxes.map((b) =>
      materializedBoxToSceneDto(b, params.ontology, params.issueTrackIds.has(b.trackId)),
    ),
    view: {
      camera: {
        position: [-14, -18, 15],
        target: [14, 0, 1.0],
        fov: 52,
      },
      lights: {
        ambient: { color: '#ffffff', intensity: 0.9 },
        directional: { color: '#ffffff', intensity: 0.6, position: [10, -15, 30] },
      },
      environment: {
        background: params.background ?? '#0b101b',
        gridVisible: true,
        iblIntensity: 0,
      },
    },
  })
}

/**
 * Incrementally synchronize materialized 4D frame boxes into a controlled SceneEditor / Element
 * without resetting camera pose or polluting undo history.
 */
export async function syncFrameBoxesToScene(params: {
  target: ControlledSceneTarget
  boxes: MaterializedBox4D[]
  ontology: OntologySpec
  issueTrackIds: Set<string>
}): Promise<void> {
  const doc = params.target.getDocument()
  const existingIds = new Set(doc.objects.map((o) => o.id))
  const nextIds = new Set(params.boxes.map((b) => b.trackId))

  // 1. Remove tracks that exited the frame lifecycle
  for (const oldId of existingIds) {
    if (!nextIds.has(oldId)) {
      params.target.removeObject(oldId)
    }
  }

  // 2. Add newly entered tracks or silently sync transforms & visual params on continuing tracks
  for (const box of params.boxes) {
    const hasIssue = params.issueTrackIds.has(box.trackId)
    if (!existingIds.has(box.trackId)) {
      await params.target.addObject(
        materializedBoxToSceneDto(box, params.ontology, hasIssue),
      )
    } else {
      params.target.syncObjectTransform(box.trackId, materializedBoxToTransform(box))
      params.target.updateObjectParams?.(box.trackId, {
        ...buildTrackObbParams(box, params.ontology, hasIssue),
      })
    }
  }
}

/**
 * Execute an atomic AI Copilot Ground-Snap & Lane-Heading Alignment transaction
 * through `@scenio/scene-editor`'s Zod-validated `SceneToolExecutor.executeTransaction()`.
 */
export async function executeCopilotGroundSnapTransaction(params: {
  toolExecutor: SceneToolExecutor
  boxes: MaterializedBox4D[]
  targetIds?: readonly string[]
}): Promise<{
  ok: boolean
  updatedBoxes: Array<{ trackId: string; transform: Transform }>
  error?: string
}> {
  const filterSet =
    params.targetIds && params.targetIds.length > 0 ? new Set(params.targetIds) : null
  const targets = params.boxes.filter((b) => !filterSet || filterSet.has(b.trackId))
  if (targets.length === 0) {
    return { ok: true, updatedBoxes: [] }
  }

  const transforms = targets.map((b) => {
    // Snap bottom face cleanly to ground plane Z = 0 and quantize yaw to nearest 1 degree
    const groundedZ = Number((b.size[2] * 0.5).toFixed(3))
    const snappedYaw = Number(
      (Math.round((b.yaw * 180) / Math.PI) * (Math.PI / 180)).toFixed(4),
    )
    const transform: Transform = {
      position: [b.center[0], b.center[1], groundedZ],
      rotation: [0, 0, snappedYaw],
      scale: [b.size[0], b.size[1], b.size[2]],
    }
    return { id: b.trackId, transform }
  })

  const calls: SceneToolCall[] = [
    {
      name: 'batch_transform',
      arguments: {
        transforms: transforms.map((t) => ({
          id: t.id,
          position: [...t.transform.position],
          rotation: [...t.transform.rotation],
          scale: [...t.transform.scale],
        })),
      },
    },
  ]

  const txResult = await params.toolExecutor.executeTransaction(calls)
  if (!txResult.ok) {
    const firstFailed = txResult.results.find((r) => !r.ok)
    const rawErr = firstFailed && 'error' in firstFailed ? firstFailed.error : undefined
    const errMsg =
      typeof rawErr === 'string'
        ? rawErr
        : rawErr && typeof rawErr === 'object' && 'message' in rawErr
          ? `${rawErr.code}: ${rawErr.message}`
          : 'Copilot transaction rolled back'
    return {
      ok: false,
      updatedBoxes: [],
      error: errMsg,
    }
  }

  return {
    ok: true,
    updatedBoxes: transforms.map((t) => ({ trackId: t.id, transform: t.transform })),
  }
}

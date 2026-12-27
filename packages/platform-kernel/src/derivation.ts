import { hashPayload } from './hash.ts'
import type {
  DerivedArtifact,
  HumanOverridePatch,
  OccupancyVoxel,
  SceneFlowVector,
  WorldState4D,
} from './schema.ts'
import { materializeFrameBoxes } from './world4d.ts'

export function voxelKey(gx: number, gy: number, gz: number): string {
  return `${gx},${gy},${gz}`
}

/**
 * Deterministically derive 3D Occupancy sparse voxels from WorldState4D SSOT
 * (dynamic 3D bounding boxes + static driving lane ribbons) and replay human sparse override patches.
 */
export function deriveOccupancyForFrame(params: {
  world: WorldState4D
  timestampMs: number
  frameIdx: number
  voxelSizeM?: number
  overrides?: HumanOverridePatch[]
}): {
  voxels: OccupancyVoxel[]
  payloadCasHash: string
} {
  const vs = params.voxelSizeM ?? 0.5
  const boxes = materializeFrameBoxes(params.world, params.timestampMs)
  const voxelMap = new Map<string, OccupancyVoxel>()

  // 1. Carve dynamic 3D boxes into world occupancy grid
  for (const box of boxes) {
    if (box.visibility === 'out_of_range') continue
    const cos = Math.cos(box.yaw)
    const sin = Math.sin(box.yaw)
    const nx = Math.max(1, Math.round(box.size[0] / vs))
    const ny = Math.max(1, Math.round(box.size[1] / vs))
    const nz = Math.max(1, Math.round(box.size[2] / vs))

    for (let ix = 0; ix < nx; ix++) {
      const lx = -box.size[0] * 0.5 + (ix + 0.5) * (box.size[0] / nx)
      for (let iy = 0; iy < ny; iy++) {
        const ly = -box.size[1] * 0.5 + (iy + 0.5) * (box.size[1] / ny)
        // Hollow interior optimization: only emit outer shell voxels for large trucks/buses
        const isShellXY = ix === 0 || ix === nx - 1 || iy === 0 || iy === ny - 1
        for (let iz = 0; iz < nz; iz++) {
          const isShell = isShellXY || iz === 0 || iz === nz - 1
          if (!isShell) continue
          const lz = -box.size[2] * 0.5 + (iz + 0.5) * (box.size[2] / nz)
          const wx = box.center[0] + lx * cos - ly * sin
          const wy = box.center[1] + lx * sin + ly * cos
          const wz = box.center[2] + lz

          const gx = Math.floor(wx / vs)
          const gy = Math.floor(wy / vs)
          const gz = Math.floor(wz / vs)
          const key = voxelKey(gx, gy, gz)
          voxelMap.set(key, {
            gx,
            gy,
            gz,
            center: [(gx + 0.5) * vs, (gy + 0.5) * vs, (gz + 0.5) * vs],
            category: box.category,
            trackId: box.trackId,
          })
        }
      }
    }
  }

  // 2. Replay human sparse override patches for this frame
  const framePatches = (params.overrides ?? []).filter((p) => p.frameIdx === params.frameIdx)
  for (const patch of framePatches) {
    for (const removed of patch.removedVoxelKeys) {
      voxelMap.delete(removed)
    }
    for (const added of patch.addedVoxels) {
      voxelMap.set(voxelKey(added.gx, added.gy, added.gz), added)
    }
  }

  const voxels = [...voxelMap.values()]
  const payloadCasHash = hashPayload({
    clipId: params.world.clipId,
    frameIdx: params.frameIdx,
    voxelSizeM: vs,
    count: voxels.length,
    keys: voxels.slice(0, 64).map((v) => `${v.gx}:${v.gy}:${v.gz}:${v.category}`),
  })

  return { voxels, payloadCasHash }
}

/**
 * Deterministically derive 3D Scene Flow vectors from continuous 4D tracks.
 */
export function deriveSceneFlowForFrame(
  world: WorldState4D,
  timestampMs: number,
): SceneFlowVector[] {
  const boxes = materializeFrameBoxes(world, timestampMs)
  return boxes
    .filter((b) => b.velocityMps >= 0.15)
    .map((b) => ({
      trackId: b.trackId,
      origin: b.center,
      velocityMps: b.velocityVec,
    }))
}

export function buildDerivedArtifactMeta(params: {
  clipId: string
  sourceCommitHash: string
  taskType: 'occupancy_3d' | 'scene_flow'
  payloadCasHash: string
  voxelSizeM?: number
  overrides?: HumanOverridePatch[]
}): DerivedArtifact {
  return {
    artifactId: `derived-${params.taskType}-${params.clipId}-${params.sourceCommitHash.slice(0, 8)}`,
    clipId: params.clipId,
    sourceCommitHash: params.sourceCommitHash,
    taskType: params.taskType,
    generatorVersion: 'ssot-deriver-v2.0.0',
    voxelSizeM: params.voxelSizeM ?? 0.5,
    payloadCasHash: params.payloadCasHash,
    humanOverridePatches: params.overrides ?? [],
  }
}

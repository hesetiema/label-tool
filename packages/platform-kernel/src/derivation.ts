import { hashPayload } from './hash.ts'
import type {
  DerivedArtifact,
  HumanOverridePatch,
  OccupancyVoxel,
  SceneFlowVector,
  WorldState4D,
} from './schema.ts'
import { materializeFrameBoxes } from './world4d.ts'

const OCC_XY_OFFSET = 65536
const OCC_XY_SPAN = 131072 // 2^17 -> supports gx, gy in [-65536, 65535]
const OCC_Z_OFFSET = 4096
const OCC_Z_SPAN = 8192 // 2^13 -> supports gz in [-4096, 4095]; total 47 bits < 53-bit safe int

export function voxelKey(gx: number, gy: number, gz: number): string {
  return `${gx},${gy},${gz}`
}

/** Pack 3D integer voxel coordinates into a collision-free 47-bit safe JS integer key (0 string alloc). */
export function packVoxelKey(gx: number, gy: number, gz: number): number {
  return ((gx + OCC_XY_OFFSET) * OCC_XY_SPAN + (gy + OCC_XY_OFFSET)) * OCC_Z_SPAN + (gz + OCC_Z_OFFSET)
}

function parsePackedVoxelKey(keyStr: string): number | null {
  const c1 = keyStr.indexOf(',')
  if (c1 < 0) return null
  const c2 = keyStr.indexOf(',', c1 + 1)
  if (c2 < 0) return null
  const gx = Number(keyStr.slice(0, c1))
  const gy = Number(keyStr.slice(c1 + 1, c2))
  const gz = Number(keyStr.slice(c2 + 1))
  if (!Number.isFinite(gx) || !Number.isFinite(gy) || !Number.isFinite(gz)) return null
  return packVoxelKey(gx, gy, gz)
}

/**
 * Deterministically derive 3D Occupancy sparse voxels from WorldState4D SSOT
 * using bit-packed integer keys (zero per-voxel string allocations) and replay human override patches.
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
  const invVs = 1 / vs
  const boxes = materializeFrameBoxes(params.world, params.timestampMs)
  const voxelMap = new Map<number, OccupancyVoxel>()

  // 1. Carve dynamic 3D boxes into world occupancy grid with packed integer keys
  for (const box of boxes) {
    if (box.visibility === 'out_of_range') continue
    const cos = Math.cos(box.yaw)
    const sin = Math.sin(box.yaw)
    const sx = box.size[0]
    const sy = box.size[1]
    const sz = box.size[2]
    const cx = box.center[0]
    const cy = box.center[1]
    const cz = box.center[2]
    const nx = Math.max(1, Math.round(sx * invVs))
    const ny = Math.max(1, Math.round(sy * invVs))
    const nz = Math.max(1, Math.round(sz * invVs))
    const stepX = sx / nx
    const stepY = sy / ny
    const stepZ = sz / nz
    const halfX = sx * 0.5
    const halfY = sy * 0.5
    const halfZ = sz * 0.5

    for (let ix = 0; ix < nx; ix++) {
      const lx = -halfX + (ix + 0.5) * stepX
      const lxCos = lx * cos
      const lxSin = lx * sin
      const isShellX = ix === 0 || ix === nx - 1
      for (let iy = 0; iy < ny; iy++) {
        const ly = -halfY + (iy + 0.5) * stepY
        const isShellXY = isShellX || iy === 0 || iy === ny - 1
        const wx = cx + lxCos - ly * sin
        const wy = cy + lxSin + ly * cos
        const gx = Math.floor(wx * invVs)
        const gy = Math.floor(wy * invVs)
        const gxCenter = (gx + 0.5) * vs
        const gyCenter = (gy + 0.5) * vs
        const xyPackedBase = ((gx + OCC_XY_OFFSET) * OCC_XY_SPAN + (gy + OCC_XY_OFFSET)) * OCC_Z_SPAN

        for (let iz = 0; iz < nz; iz++) {
          if (!isShellXY && iz !== 0 && iz !== nz - 1) continue
          const wz = cz - halfZ + (iz + 0.5) * stepZ
          const gz = Math.floor(wz * invVs)
          const pKey = xyPackedBase + (gz + OCC_Z_OFFSET)
          voxelMap.set(pKey, {
            gx,
            gy,
            gz,
            center: [gxCenter, gyCenter, (gz + 0.5) * vs],
            category: box.category,
            trackId: box.trackId,
          })
        }
      }
    }
  }

  // 2. Replay human sparse override patches for this frame
  if (params.overrides && params.overrides.length > 0) {
    for (const patch of params.overrides) {
      if (patch.frameIdx !== params.frameIdx) continue
      for (const removed of patch.removedVoxelKeys) {
        const pKey = parsePackedVoxelKey(removed)
        if (pKey !== null) voxelMap.delete(pKey)
      }
      for (const added of patch.addedVoxels) {
        voxelMap.set(packVoxelKey(added.gx, added.gy, added.gz), added)
      }
    }
  }

  const voxels = Array.from(voxelMap.values())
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

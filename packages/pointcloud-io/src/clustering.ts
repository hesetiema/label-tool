import { buildSpatialGrid2D } from './geometry.ts'
import type { OrientedBox3D, PointCloudData, Vec3Tuple } from './types.ts'

export interface ClusterSeedOptions {
  /** Local XY search radius around the clicked seed point (default 4.5 m) */
  searchRadiusM?: number
  /** Connected-component grid cell spacing (default 0.65 m) */
  clusterEpsM?: number
  /** Optional road ground plane z = a*x + b*y + d (defaults to flat z = 0) */
  groundPlane?: { a: number; b: number; d: number }
  /** Height margin above ground plane to discard road-surface points (default 0.22 m) */
  groundMarginM?: number
  /** Maximum object height above ground (default 4.2 m) */
  maxHeightM?: number
  /** Optional track ID for the resulting OrientedBox3D */
  boxId?: string
}

export interface ClusterFitResult {
  box: OrientedBox3D
  clusterPointCount: number
  elapsedMs: number
}

function classifyByDimensions(length: number, width: number, height: number): string {
  const major = Math.max(length, width)
  if (major >= 8.5 && height >= 2.6) return 'vehicle.bus'
  if (major >= 5.8) return 'vehicle.truck'
  if (major >= 2.6) return 'vehicle.car'
  if (major >= 1.15) return 'vru.cyclist'
  return 'vru.pedestrian'
}

/**
 * 1-Click Point Cloud Cluster-to-Box (< 2 ms on 66,899-point LiDAR):
 *   1. Uses 2D CSR spatial grid to gather non-ground points within `searchRadiusM` of `seedPoint`.
 *   2. Runs fast 2D grid-cell BFS connected-component clustering starting from the seed cell so
 *      neighboring vehicles or curbs are excluded.
 *   3. Fits a tight Z-up 2D PCA OrientedBox3D and infers the initial ontology category.
 */
export function clusterAndFitBoxAtPoint(
  cloud: PointCloudData,
  seedPoint: Vec3Tuple,
  options: ClusterSeedOptions = {},
): ClusterFitResult | null {
  const t0 = performance.now()
  if (cloud.count === 0) return null

  const searchRadiusM = options.searchRadiusM ?? 4.5
  const clusterEpsM = Math.max(0.25, options.clusterEpsM ?? 0.65)
  const groundMarginM = options.groundMarginM ?? 0.22
  const maxHeightM = options.maxHeightM ?? 4.2
  const gp = options.groundPlane

  const grid = cloud.spatialGrid ?? buildSpatialGrid2D(cloud, 1.0)
  const [sx, sy] = seedPoint
  const invCell = 1 / grid.cellSizeM
  const minGx = Math.max(0, Math.floor((sx - searchRadiusM - grid.minX) * invCell))
  const maxGx = Math.min(grid.gridWidth - 1, Math.floor((sx + searchRadiusM - grid.minX) * invCell))
  const minGy = Math.max(0, Math.floor((sy - searchRadiusM - grid.minY) * invCell))
  const maxGy = Math.min(grid.gridHeight - 1, Math.floor((sy + searchRadiusM - grid.minY) * invCell))

  const pos = cloud.positions
  const offsets = grid.cellOffsets
  const indices = grid.pointIndices
  const gw = grid.gridWidth
  const rSq = searchRadiusM * searchRadiusM

  // Bucket local non-ground candidate points into a fine 2D BFS grid of spacing `clusterEpsM`
  const fineDim = Math.ceil((searchRadiusM * 2) / clusterEpsM) + 2
  const fineOriginX = sx - searchRadiusM
  const fineOriginY = sy - searchRadiusM
  const invEps = 1 / clusterEpsM
  const fineCells = new Map<number, number[]>()

  let bestSeedCell = -1
  let bestSeedDistSq = Infinity

  for (let gy = minGy; gy <= maxGy; gy++) {
    const rowBase = gy * gw
    for (let gx = minGx; gx <= maxGx; gx++) {
      const cellId = rowBase + gx
      const end = offsets[cellId + 1]
      for (let k = offsets[cellId]; k < end; k++) {
        const i = indices[k]
        const px = pos[i * 3]
        const py = pos[i * 3 + 1]
        const dx = px - sx
        const dy = py - sy
        const dSq = dx * dx + dy * dy
        if (dSq > rSq) continue

        const pz = pos[i * 3 + 2]
        const groundZ = gp ? gp.a * px + gp.b * py + gp.d : 0
        if (pz < groundZ + groundMarginM || pz > groundZ + maxHeightM) continue

        const fx = Math.floor((px - fineOriginX) * invEps)
        const fy = Math.floor((py - fineOriginY) * invEps)
        if (fx < 0 || fx >= fineDim || fy < 0 || fy >= fineDim) continue
        const fKey = fy * fineDim + fx
        let list = fineCells.get(fKey)
        if (!list) {
          list = []
          fineCells.set(fKey, list)
        }
        list.push(i)
        if (dSq < bestSeedDistSq) {
          bestSeedDistSq = dSq
          bestSeedCell = fKey
        }
      }
    }
  }

  if (bestSeedCell < 0) return null

  // 8-connected BFS flood fill on fine grid starting from closest occupied cell to seedPoint
  const visited = new Set<number>([bestSeedCell])
  const queue: number[] = [bestSeedCell]
  const clusterIndices: number[] = []
  let qHead = 0

  while (qHead < queue.length && clusterIndices.length < 4000) {
    const cur = queue[qHead++]
    const ptsInCell = fineCells.get(cur)
    if (ptsInCell) {
      for (let m = 0; m < ptsInCell.length; m++) {
        clusterIndices.push(ptsInCell[m])
      }
    }
    const cx = cur % fineDim
    const cy = Math.floor(cur / fineDim)
    for (let oy = -1; oy <= 1; oy++) {
      const ny = cy + oy
      if (ny < 0 || ny >= fineDim) continue
      for (let ox = -1; ox <= 1; ox++) {
        if (ox === 0 && oy === 0) continue
        const nx = cx + ox
        if (nx < 0 || nx >= fineDim) continue
        const nKey = ny * fineDim + nx
        if (!visited.has(nKey) && fineCells.has(nKey)) {
          visited.add(nKey)
          queue.push(nKey)
        }
      }
    }
  }

  if (clusterIndices.length < 5) return null

  // 2D PCA orientation + tight oriented bounding box
  let meanX = 0
  let meanY = 0
  for (let m = 0; m < clusterIndices.length; m++) {
    const i = clusterIndices[m]
    meanX += pos[i * 3]
    meanY += pos[i * 3 + 1]
  }
  meanX /= clusterIndices.length
  meanY /= clusterIndices.length

  let cxx = 0
  let cyy = 0
  let cxy = 0
  for (let m = 0; m < clusterIndices.length; m++) {
    const i = clusterIndices[m]
    const ux = pos[i * 3] - meanX
    const uy = pos[i * 3 + 1] - meanY
    cxx += ux * ux
    cyy += uy * uy
    cxy += ux * uy
  }

  let yaw = 0.5 * Math.atan2(2 * cxy, cxx - cyy)
  const cos = Math.cos(-yaw)
  const sin = Math.sin(-yaw)

  let minLx = Infinity
  let maxLx = -Infinity
  let minLy = Infinity
  let maxLy = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity

  for (let m = 0; m < clusterIndices.length; m++) {
    const i = clusterIndices[m]
    const ux = pos[i * 3] - meanX
    const uy = pos[i * 3 + 1] - meanY
    const pz = pos[i * 3 + 2]
    const lx = ux * cos - uy * sin
    const ly = ux * sin + uy * cos
    if (lx < minLx) minLx = lx
    if (lx > maxLx) maxLx = lx
    if (ly < minLy) minLy = ly
    if (ly > maxLy) maxLy = ly
    if (pz < minZ) minZ = pz
    if (pz > maxZ) maxZ = pz
  }

  let length = Math.max(0.45, maxLx - minLx + 0.12)
  let width = Math.max(0.45, maxLy - minLy + 0.12)
  // Ensure length >= width by rotating 90 deg if minor axis came out wider
  if (width > length) {
    const tmp = length
    length = width
    width = tmp
    yaw = Math.atan2(Math.sin(yaw + Math.PI * 0.5), Math.cos(yaw + Math.PI * 0.5))
  }

  const midLx = (minLx + maxLx) * 0.5
  const midLy = (minLy + maxLy) * 0.5
  const cosFwd = Math.cos(yaw)
  const sinFwd = Math.sin(yaw)
  const centerX = meanX + midLx * cosFwd - midLy * sinFwd
  const centerY = meanY + midLx * sinFwd + midLy * cosFwd
  const groundAtCenter = gp ? gp.a * centerX + gp.b * centerY + gp.d : 0
  const bottomZ = Math.min(minZ, groundAtCenter + 0.05)
  const height = Math.max(0.6, maxZ - bottomZ + 0.1)
  const centerZ = bottomZ + height * 0.5

  const category = classifyByDimensions(length, width, height)

  return {
    box: {
      id: options.boxId ?? `cluster-${Date.now().toString(36).slice(-4)}`,
      category,
      center: [
        Number(centerX.toFixed(3)),
        Number(centerY.toFixed(3)),
        Number(centerZ.toFixed(3)),
      ],
      size: [Number(length.toFixed(2)), Number(width.toFixed(2)), Number(height.toFixed(2))],
      yaw: Number(yaw.toFixed(4)),
    },
    clusterPointCount: clusterIndices.length,
    elapsedMs: Number((performance.now() - t0).toFixed(3)),
  }
}

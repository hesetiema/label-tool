/**
 * 局部欧式聚类与一键生框（Click-to-Box）
 *
 * 从用户点击的种子点出发，在非地面点云中做基于 3D 空间哈希的 BFS 连通域扩张，
 * 随后用 PCA 估计主方向并拟合 3D 框。
 */
import type { Vec3 } from '../types'
import { estimateYawByPCA, fitBoxToPoints } from './box'

export interface ClusterOptions {
  /** 欧式聚类邻域半径（米），默认 0.55 */
  tolerance?: number
  /** 种子搜索半径（米），默认 1.2 */
  seedRadius?: number
  /** 最大聚类点数上限，防止误点到整面墙体时扩散过大，默认 8000 */
  maxClusterPoints?: number
  /** 最小有效聚类点数，默认 5 */
  minClusterPoints?: number
  /** 地面掩码（1=地面，0=非地面），可选 */
  groundMask?: Uint8Array
}

export interface ClusterBoxResult {
  indices: number[]
  position: Vec3
  scale: Vec3
  yaw: number
}

/** 把相对整数栅格坐标打包成 53 位安全整数键（局部 15m 范围内绝对值远小于 2^16），避免 BFS 中分配数十万字符串 */
function cellKey(ix: number, iy: number, iz: number): number {
  return ((ix + 65536) * 131072 + (iy + 65536)) * 131072 + (iz + 65536)
}

/**
 * 从种子坐标出发，在非地面点云中提取连通点簇并拟合 3D 框。
 */
export function clusterAndFitBox(
  positions: Float32Array,
  seed: Vec3,
  options: ClusterOptions = {}
): ClusterBoxResult | null {
  const count = Math.floor(positions.length / 3)
  if (count === 0) return null

  const tolerance = options.tolerance ?? 0.55
  const seedRadius = options.seedRadius ?? 1.2
  const maxPoints = options.maxClusterPoints ?? 8000
  const minPoints = options.minClusterPoints ?? 5
  const groundMask = options.groundMask

  // 1. 寻找距离 seed 最近的非地面点作为 BFS 起点
  let bestIdx = -1
  let bestDistSq = seedRadius * seedRadius
  for (let i = 0; i < count; i++) {
    if (groundMask && groundMask[i] === 1) continue
    const dx = positions[i * 3] - seed.x
    const dy = positions[i * 3 + 1] - seed.y
    const dz = positions[i * 3 + 2] - seed.z
    const d2 = dx * dx + dy * dy + dz * dz
    if (d2 < bestDistSq) {
      bestDistSq = d2
      bestIdx = i
    }
  }
  if (bestIdx < 0) return null

  // 2. 构建局部 3D 空间哈希（仅索引以起点为中心 15m 范围内的非地面点，避免全图建表开销）
  const sx0 = positions[bestIdx * 3]
  const sy0 = positions[bestIdx * 3 + 1]
  const sz0 = positions[bestIdx * 3 + 2]
  const maxRangeSq = 15 * 15
  const invCell = 1 / tolerance
  const ix0 = Math.floor(sx0 * invCell)
  const iy0 = Math.floor(sy0 * invCell)
  const iz0 = Math.floor(sz0 * invCell)
  const grid = new Map<number, number[]>()

  for (let i = 0; i < count; i++) {
    if (groundMask && groundMask[i] === 1) continue
    const x = positions[i * 3]
    const y = positions[i * 3 + 1]
    const z = positions[i * 3 + 2]
    const dx = x - sx0
    const dy = y - sy0
    const dz = z - sz0
    if (dx * dx + dy * dy + dz * dz > maxRangeSq) continue

    const key = cellKey(Math.floor(x * invCell) - ix0, Math.floor(y * invCell) - iy0, Math.floor(z * invCell) - iz0)
    let bucket = grid.get(key)
    if (!bucket) {
      bucket = []
      grid.set(key, bucket)
    }
    bucket.push(i)
  }

  // 3. BFS 连通域扩张
  const tolSq = tolerance * tolerance
  const visited = new Uint8Array(count)
  visited[bestIdx] = 1
  const queue: number[] = [bestIdx]
  let head = 0

  while (head < queue.length && queue.length < maxPoints) {
    const cur = queue[head++]
    const cx = positions[cur * 3]
    const cy = positions[cur * 3 + 1]
    const cz = positions[cur * 3 + 2]
    const ix = Math.floor(cx * invCell) - ix0
    const iy = Math.floor(cy * invCell) - iy0
    const iz = Math.floor(cz * invCell) - iz0

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = grid.get(cellKey(ix + dx, iy + dy, iz + dz))
          if (!bucket) continue
          for (const nb of bucket) {
            if (visited[nb]) continue
            const ndx = positions[nb * 3] - cx
            const ndy = positions[nb * 3 + 1] - cy
            const ndz = positions[nb * 3 + 2] - cz
            if (ndx * ndx + ndy * ndy + ndz * ndz <= tolSq) {
              visited[nb] = 1
              queue.push(nb)
              if (queue.length >= maxPoints) break
            }
          }
          if (queue.length >= maxPoints) break
        }
        if (queue.length >= maxPoints) break
      }
      if (queue.length >= maxPoints) break
    }
  }

  if (queue.length < minPoints) return null

  // 4. PCA + 拟合 3D 框（已剔除地面点，minZRatio 设小一些以保留完整车身高度）
  const yaw = estimateYawByPCA(positions, queue)
  const fitted = fitBoxToPoints(positions, queue, yaw, 0.02)
  if (!fitted) return null

  return {
    indices: queue,
    position: fitted.position,
    scale: fitted.scale,
    yaw: fitted.yaw,
  }
}

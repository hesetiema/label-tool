/**
 * 地面点云分割（RANSAC 平面拟合）
 *
 * 约定 z-up 坐标系：地面法向量应接近 (0, 0, 1)。
 * 为保证确定性与性能，采用固定种子的伪随机数生成器对低矮候选点采样，
 * 在 6~7 万点规模下耗时通常 < 15ms。
 */

export interface GroundPlane {
  /** 单位法向量 (nx, ny, nz)，保证 nz >= 0 */
  normal: [number, number, number]
  /** 平面方程 nx*x + ny*y + nz*z + d = 0 */
  d: number
}

export interface GroundSegmentationResult {
  plane: GroundPlane
  /** 与点数等长的掩码：1 表示地面点，0 表示非地面点 */
  mask: Uint8Array
  groundCount: number
}

export interface GroundSegmentationOptions {
  /** 点到平面的最大距离阈值（米），默认 0.22 */
  distanceThreshold?: number
  /** RANSAC 最大迭代次数，默认 60 */
  maxIterations?: number
  /** 法向量与 z 轴的最大夹角余弦下限，默认 0.9（约 25.8°） */
  minNormalZ?: number
}

function makeLcg(seed = 1337): () => number {
  let s = seed >>> 0
  return () => {
    s = (1664525 * s + 1013904223) >>> 0
    return s / 4294967296
  }
}

/**
 * 对 xyz 点云（Float32Array，步长 3）执行 RANSAC 地面平面拟合。
 */
export function segmentGround(
  positions: Float32Array,
  options: GroundSegmentationOptions = {}
): GroundSegmentationResult {
  const count = Math.floor(positions.length / 3)
  const mask = new Uint8Array(count)
  if (count === 0) {
    return { plane: { normal: [0, 0, 1], d: 0 }, mask, groundCount: 0 }
  }

  const distThresh = options.distanceThreshold ?? 0.22
  const maxIter = options.maxIterations ?? 60
  const minNormalZ = options.minNormalZ ?? 0.9

  // 1. 收集较低的候选点索引（z 处于底部 45% 分位附近，减少车辆/建筑点干扰）
  let zMin = Infinity
  let zMax = -Infinity
  for (let i = 0; i < count; i++) {
    const z = positions[i * 3 + 2]
    if (z < zMin) zMin = z
    if (z > zMax) zMax = z
  }
  const zCutoff = zMin + Math.max(1.2, (zMax - zMin) * 0.45)
  const candidates: number[] = []
  // 采样上限 4000 个候选点以保持 O(1) 级别耗时
  const step = Math.max(1, Math.floor(count / 4000))
  for (let i = 0; i < count; i += step) {
    if (positions[i * 3 + 2] <= zCutoff) {
      candidates.push(i)
    }
  }

  if (candidates.length < 3) {
    // 退化情况：直接按 zMin + distThresh 判定
    let groundCount = 0
    for (let i = 0; i < count; i++) {
      if (positions[i * 3 + 2] <= zMin + distThresh) {
        mask[i] = 1
        groundCount++
      }
    }
    return { plane: { normal: [0, 0, 1], d: -zMin }, mask, groundCount }
  }

  const rng = makeLcg(20261202)
  let bestInliers = -1
  let bestPlane: GroundPlane = { normal: [0, 0, 1], d: -zMin }

  // 评估内点数时使用子采样加速
  const evalStep = Math.max(1, Math.floor(count / 3000))

  for (let iter = 0; iter < maxIter; iter++) {
    const i0 = candidates[Math.floor(rng() * candidates.length)]
    const i1 = candidates[Math.floor(rng() * candidates.length)]
    const i2 = candidates[Math.floor(rng() * candidates.length)]
    if (i0 === i1 || i1 === i2 || i0 === i2) continue

    const x0 = positions[i0 * 3]
    const y0 = positions[i0 * 3 + 1]
    const z0 = positions[i0 * 3 + 2]

    const ux = positions[i1 * 3] - x0
    const uy = positions[i1 * 3 + 1] - y0
    const uz = positions[i1 * 3 + 2] - z0

    const vx = positions[i2 * 3] - x0
    const vy = positions[i2 * 3 + 1] - y0
    const vz = positions[i2 * 3 + 2] - z0

    let nx = uy * vz - uz * vy
    let ny = uz * vx - ux * vz
    let nz = ux * vy - uy * vx
    const len = Math.hypot(nx, ny, nz)
    if (len < 1e-6) continue

    nx /= len
    ny /= len
    nz /= len
    if (nz < 0) {
      nx = -nx
      ny = -ny
      nz = -nz
    }
    if (nz < minNormalZ) continue

    const d = -(nx * x0 + ny * y0 + nz * z0)
    let inliers = 0
    for (let i = 0; i < count; i += evalStep) {
      const dist = Math.abs(nx * positions[i * 3] + ny * positions[i * 3 + 1] + nz * positions[i * 3 + 2] + d)
      if (dist <= distThresh) inliers++
    }

    if (inliers > bestInliers) {
      bestInliers = inliers
      bestPlane = { normal: [nx, ny, nz], d }
    }
  }

  // 2. 用最佳平面标记全量点云
  const [nx, ny, nz] = bestPlane.normal
  const d = bestPlane.d
  let groundCount = 0
  for (let i = 0; i < count; i++) {
    const dist = Math.abs(nx * positions[i * 3] + ny * positions[i * 3 + 1] + nz * positions[i * 3 + 2] + d)
    if (dist <= distThresh) {
      mask[i] = 1
      groundCount++
    }
  }

  return { plane: bestPlane, mask, groundCount }
}

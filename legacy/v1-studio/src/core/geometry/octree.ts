/**
 * 轻量八叉树（Octree）与距离 LOD 节点查询
 *
 * 用于超大点云的分层空间索引：按最大叶节点点数与最大深度递归划分，
 * 渲染时可根据相机距离动态筛选可见节点与采样步长（LOD）。
 */
import type { Vec3 } from '../types'

export interface OctreeBounds {
  min: Vec3
  max: Vec3
}

export interface OctreeNode {
  bounds: OctreeBounds
  depth: number
  /** 该节点包含的点索引（仅叶节点或内部节点代表点） */
  indices: number[]
  children?: OctreeNode[]
}

export interface OctreeOptions {
  /** 单叶节点最大点数，默认 512 */
  maxPointsPerNode?: number
  /** 最大递归深度，默认 6 */
  maxDepth?: number
}

function computeBounds(positions: Float32Array, indices: number[]): OctreeBounds {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity
  for (const i of indices) {
    const x = positions[i * 3]
    const y = positions[i * 3 + 1]
    const z = positions[i * 3 + 2]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  }
}

function buildNode(
  positions: Float32Array,
  indices: number[],
  bounds: OctreeBounds,
  depth: number,
  maxPoints: number,
  maxDepth: number
): OctreeNode {
  if (indices.length <= maxPoints || depth >= maxDepth) {
    return { bounds, depth, indices }
  }

  const mx = (bounds.min.x + bounds.max.x) / 2
  const my = (bounds.min.y + bounds.max.y) / 2
  const mz = (bounds.min.z + bounds.max.z) / 2

  const buckets: number[][] = [[], [], [], [], [], [], [], []]
  for (const i of indices) {
    const ox = positions[i * 3] >= mx ? 1 : 0
    const oy = positions[i * 3 + 1] >= my ? 2 : 0
    const oz = positions[i * 3 + 2] >= mz ? 4 : 0
    buckets[ox | oy | oz].push(i)
  }

  const children: OctreeNode[] = []
  for (let oct = 0; oct < 8; oct++) {
    if (buckets[oct].length === 0) continue
    const childBounds: OctreeBounds = {
      min: {
        x: oct & 1 ? mx : bounds.min.x,
        y: oct & 2 ? my : bounds.min.y,
        z: oct & 4 ? mz : bounds.min.z,
      },
      max: {
        x: oct & 1 ? bounds.max.x : mx,
        y: oct & 2 ? bounds.max.y : my,
        z: oct & 4 ? bounds.max.z : mz,
      },
    }
    children.push(buildNode(positions, buckets[oct], childBounds, depth + 1, maxPoints, maxDepth))
  }

  return { bounds, depth, indices: [], children }
}

/** 构建点云八叉树空间索引 */
export function buildOctree(positions: Float32Array, options: OctreeOptions = {}): OctreeNode {
  const count = Math.floor(positions.length / 3)
  const indices = Array.from({ length: count }, (_, i) => i)
  if (count === 0) {
    return {
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      depth: 0,
      indices: [],
    }
  }
  const bounds = computeBounds(positions, indices)
  return buildNode(
    positions,
    indices,
    bounds,
    0,
    options.maxPointsPerNode ?? 512,
    options.maxDepth ?? 6
  )
}

/** 按相机位置与距离预算查询 LOD 点索引（近处全量，远处按深度抽稀） */
export function queryOctreeLod(root: OctreeNode, cameraPos: Vec3, lodDistance = 35): number[] {
  const out: number[] = []
  const stack: OctreeNode[] = [root]

  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.children && node.children.length > 0) {
      for (const c of node.children) stack.push(c)
      continue
    }
    if (node.indices.length === 0) continue
    const cx = (node.bounds.min.x + node.bounds.max.x) / 2
    const cy = (node.bounds.min.y + node.bounds.max.y) / 2
    const cz = (node.bounds.min.z + node.bounds.max.z) / 2
    const dist = Math.hypot(cx - cameraPos.x, cy - cameraPos.y, cz - cameraPos.z)
    const stride = dist > lodDistance * 2 ? 4 : dist > lodDistance ? 2 : 1
    for (let i = 0; i < node.indices.length; i += stride) {
      out.push(node.indices[i])
    }
  }

  return out
}

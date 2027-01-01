import type {
  CameraCalibration,
  OrientedBox3D,
  PixelPoint2D,
  PointCloudData,
  PointCloudSpatialGrid,
  ProjectedBox2D,
  Vec3Tuple,
} from './types.ts'

/**
 * Compute 8 corners of a Z-up OrientedBox3D:
 * bottom 0..3 (front-left, front-right, rear-right, rear-left), top 4..7.
 */
export function computeBoxCorners3D(box: OrientedBox3D): Vec3Tuple[] {
  const [cx, cy, cz] = box.center
  const hx = box.size[0] * 0.5
  const hy = box.size[1] * 0.5
  const hz = box.size[2] * 0.5
  const cos = Math.cos(box.yaw)
  const sin = Math.sin(box.yaw)

  const localOffsets: Vec3Tuple[] = [
    [hx, hy, -hz],
    [hx, -hy, -hz],
    [-hx, -hy, -hz],
    [-hx, hy, -hz],
    [hx, hy, hz],
    [hx, -hy, hz],
    [-hx, -hy, hz],
    [-hx, hy, hz],
  ]

  return localOffsets.map(([lx, ly, lz]) => [
    cx + lx * cos - ly * sin,
    cy + lx * sin + ly * cos,
    cz + lz,
  ])
}

/**
 * Build a flat 2D CSR (Compressed Sparse Row) spatial grid over XY for O(local cells)
 * box queries and PCA auto-fitting. Zero JS object allocations; Transferable-friendly.
 */
export function buildSpatialGrid2D(
  cloud: PointCloudData,
  cellSizeM = 1.0,
): PointCloudSpatialGrid {
  const count = cloud.count
  const minX = cloud.bounds.min[0]
  const minY = cloud.bounds.min[1]
  const maxX = cloud.bounds.max[0]
  const maxY = cloud.bounds.max[1]

  if (count === 0) {
    return {
      cellSizeM,
      minX: 0,
      minY: 0,
      gridWidth: 1,
      gridHeight: 1,
      cellOffsets: new Int32Array(2),
      pointIndices: new Int32Array(0),
    }
  }

  const spanX = Math.max(cellSizeM, maxX - minX + 1e-3)
  const spanY = Math.max(cellSizeM, maxY - minY + 1e-3)
  let effectiveCellSize = Math.max(0.25, cellSizeM)
  let gridWidth = Math.ceil(spanX / effectiveCellSize)
  let gridHeight = Math.ceil(spanY / effectiveCellSize)

  // Bound total cells <= 262,144 (~1 MB Int32Array) even with extreme LiDAR outliers
  const MAX_CELLS = 262144
  if (gridWidth * gridHeight > MAX_CELLS) {
    const scale = Math.sqrt((gridWidth * gridHeight) / MAX_CELLS)
    effectiveCellSize *= scale
    gridWidth = Math.max(1, Math.ceil(spanX / effectiveCellSize))
    gridHeight = Math.max(1, Math.ceil(spanY / effectiveCellSize))
  }

  const totalCells = gridWidth * gridHeight
  const cellCounts = new Int32Array(totalCells)
  const invCell = 1 / effectiveCellSize
  const pos = cloud.positions

  // Pass 1: histogram counts per cell
  for (let i = 0; i < count; i++) {
    let cx = Math.floor((pos[i * 3] - minX) * invCell)
    let cy = Math.floor((pos[i * 3 + 1] - minY) * invCell)
    if (cx < 0) cx = 0
    else if (cx >= gridWidth) cx = gridWidth - 1
    if (cy < 0) cy = 0
    else if (cy >= gridHeight) cy = gridHeight - 1
    cellCounts[cy * gridWidth + cx]++
  }

  // Prefix sum -> CSR offsets
  const cellOffsets = new Int32Array(totalCells + 1)
  let acc = 0
  for (let c = 0; c < totalCells; c++) {
    cellOffsets[c] = acc
    acc += cellCounts[c]
  }
  cellOffsets[totalCells] = acc

  // Pass 2: scatter point indices into flat CSR array
  const cursors = cellOffsets.slice(0, totalCells)
  const pointIndices = new Int32Array(count)
  for (let i = 0; i < count; i++) {
    let cx = Math.floor((pos[i * 3] - minX) * invCell)
    let cy = Math.floor((pos[i * 3 + 1] - minY) * invCell)
    if (cx < 0) cx = 0
    else if (cx >= gridWidth) cx = gridWidth - 1
    if (cy < 0) cy = 0
    else if (cy >= gridHeight) cy = gridHeight - 1
    const cellId = cy * gridWidth + cx
    pointIndices[cursors[cellId]++] = i
  }

  return {
    cellSizeM: effectiveCellSize,
    minX,
    minY,
    gridWidth,
    gridHeight,
    cellOffsets,
    pointIndices,
  }
}

/**
 * Count LiDAR points strictly inside an OrientedBox3D (used by GateEngine & AutoFit).
 * Automatically accelerates via 2D CSR spatialGrid when attached (15x-100x faster, exact match).
 */
export function countPointsInBox(cloud: PointCloudData, box: OrientedBox3D): number {
  const [cx, cy, cz] = box.center
  const hx = box.size[0] * 0.5
  const hy = box.size[1] * 0.5
  const hz = box.size[2] * 0.5
  const radiusSq = hx * hx + hy * hy + hz * hz
  const cos = Math.cos(-box.yaw)
  const sin = Math.sin(-box.yaw)

  let inside = 0
  const pos = cloud.positions
  const grid = cloud.spatialGrid

  if (grid && grid.pointIndices.length > 0) {
    const absCos = Math.abs(cos)
    const absSin = Math.abs(sin)
    const extX = hx * absCos + hy * absSin
    const extY = hx * absSin + hy * absCos
    const invCell = 1 / grid.cellSizeM
    const minGx = Math.max(0, Math.floor((cx - extX - grid.minX) * invCell))
    const maxGx = Math.min(grid.gridWidth - 1, Math.floor((cx + extX - grid.minX) * invCell))
    const minGy = Math.max(0, Math.floor((cy - extY - grid.minY) * invCell))
    const maxGy = Math.min(grid.gridHeight - 1, Math.floor((cy + extY - grid.minY) * invCell))

    const offsets = grid.cellOffsets
    const indices = grid.pointIndices
    const gw = grid.gridWidth
    for (let gy = minGy; gy <= maxGy; gy++) {
      const rowBase = gy * gw
      for (let gx = minGx; gx <= maxGx; gx++) {
        const cellId = rowBase + gx
        const end = offsets[cellId + 1]
        for (let k = offsets[cellId]; k < end; k++) {
          const i = indices[k]
          const dx = pos[i * 3] - cx
          const dy = pos[i * 3 + 1] - cy
          const dz = pos[i * 3 + 2] - cz
          if (Math.abs(dz) > hz) continue
          const lx = dx * cos - dy * sin
          if (Math.abs(lx) > hx) continue
          const ly = dx * sin + dy * cos
          if (Math.abs(ly) <= hy) inside++
        }
      }
    }
    return inside
  }

  for (let i = 0; i < cloud.count; i++) {
    const dx = pos[i * 3] - cx
    const dy = pos[i * 3 + 1] - cy
    const dz = pos[i * 3 + 2] - cz
    if (dx * dx + dy * dy + dz * dz > radiusSq) continue
    if (Math.abs(dz) > hz) continue
    const lx = dx * cos - dy * sin
    if (Math.abs(lx) > hx) continue
    const ly = dx * sin + dy * cos
    if (Math.abs(ly) <= hy) inside++
  }
  return inside
}

/**
 * 2D PCA + Tight Local Bounding Fit for refining a rough 3D box around interior points.
 * Uses 2D CSR spatialGrid when available for sub-millisecond fitting.
 */
export function autoFitBoxToPoints(
  cloud: PointCloudData,
  seed: OrientedBox3D,
  expandMargin = 0.15,
): OrientedBox3D {
  const [cx, cy, cz] = seed.center
  const hx = seed.size[0] * 0.5 + expandMargin
  const hy = seed.size[1] * 0.5 + expandMargin
  const hz = seed.size[2] * 0.5 + expandMargin
  const cos0 = Math.cos(-seed.yaw)
  const sin0 = Math.sin(-seed.yaw)
  // Exclude road-surface LiDAR ring points near bottom (handles both flat z=0 and roof-mounted frames)
  const bottomZ = cz - seed.size[2] * 0.5
  const groundCutoffZ = bottomZ >= -0.35 ? Math.max(0.12, bottomZ + 0.12) : bottomZ + 0.12

  const pts: Vec3Tuple[] = []
  const pos = cloud.positions
  const grid = cloud.spatialGrid

  if (grid && grid.pointIndices.length > 0) {
    const absCos = Math.abs(cos0)
    const absSin = Math.abs(sin0)
    const extX = hx * absCos + hy * absSin
    const extY = hx * absSin + hy * absCos
    const invCell = 1 / grid.cellSizeM
    const minGx = Math.max(0, Math.floor((cx - extX - grid.minX) * invCell))
    const maxGx = Math.min(grid.gridWidth - 1, Math.floor((cx + extX - grid.minX) * invCell))
    const minGy = Math.max(0, Math.floor((cy - extY - grid.minY) * invCell))
    const maxGy = Math.min(grid.gridHeight - 1, Math.floor((cy + extY - grid.minY) * invCell))

    const offsets = grid.cellOffsets
    const indices = grid.pointIndices
    const gw = grid.gridWidth
    for (let gy = minGy; gy <= maxGy; gy++) {
      const rowBase = gy * gw
      for (let gx = minGx; gx <= maxGx; gx++) {
        const cellId = rowBase + gx
        const end = offsets[cellId + 1]
        for (let k = offsets[cellId]; k < end; k++) {
          const i = indices[k]
          const px = pos[i * 3]
          const py = pos[i * 3 + 1]
          const pz = pos[i * 3 + 2]
          const dz = pz - cz
          if (Math.abs(dz) > hz) continue
          const dx = px - cx
          const dy = py - cy
          const lx = dx * cos0 - dy * sin0
          const ly = dx * sin0 + dy * cos0
          if (lx >= -hx && lx <= hx && ly >= -hy && ly <= hy) {
            if (pz < groundCutoffZ) continue
            pts.push([px, py, pz])
          }
        }
      }
    }
  } else {
    for (let i = 0; i < cloud.count; i++) {
      const dx = pos[i * 3] - cx
      const dy = pos[i * 3 + 1] - cy
      const dz = pos[i * 3 + 2] - cz
      if (Math.abs(dz) > hz) continue
      const lx = dx * cos0 - dy * sin0
      const ly = dx * sin0 + dy * cos0
      if (lx >= -hx && lx <= hx && ly >= -hy && ly <= hy) {
        if (pos[i * 3 + 2] < groundCutoffZ) continue
        pts.push([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]])
      }
    }
  }

  if (pts.length < 6) return seed

  let meanX = 0
  let meanY = 0
  for (const [px, py] of pts) {
    meanX += px
    meanY += py
  }
  meanX /= pts.length
  meanY /= pts.length

  let cxx = 0
  let cyy = 0
  let cxy = 0
  for (const [px, py] of pts) {
    const ux = px - meanX
    const uy = py - meanY
    cxx += ux * ux
    cyy += uy * uy
    cxy += ux * uy
  }

  let pcaYaw = 0.5 * Math.atan2(2 * cxy, cxx - cyy)
  // Keep direction closest to seed yaw (avoid 180° flip)
  const diff = Math.atan2(Math.sin(pcaYaw - seed.yaw), Math.cos(pcaYaw - seed.yaw))
  if (Math.abs(diff) > Math.PI * 0.5) {
    pcaYaw += diff > 0 ? -Math.PI : Math.PI
  }
  // Normalize to (-PI, PI]
  pcaYaw = Math.atan2(Math.sin(pcaYaw), Math.cos(pcaYaw))

  const cos = Math.cos(-pcaYaw)
  const sin = Math.sin(-pcaYaw)
  let minLx = Infinity
  let maxLx = -Infinity
  let minLy = Infinity
  let maxLy = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity

  for (const [px, py, pz] of pts) {
    const ux = px - meanX
    const uy = py - meanY
    const lx = ux * cos - uy * sin
    const ly = ux * sin + uy * cos
    if (lx < minLx) minLx = lx
    if (lx > maxLx) maxLx = lx
    if (ly < minLy) minLy = ly
    if (ly > maxLy) maxLy = ly
    if (pz < minZ) minZ = pz
    if (pz > maxZ) maxZ = pz
  }

  const midLx = (minLx + maxLx) * 0.5
  const midLy = (minLy + maxLy) * 0.5
  const cosFwd = Math.cos(pcaYaw)
  const sinFwd = Math.sin(pcaYaw)

  return {
    ...seed,
    center: [
      meanX + midLx * cosFwd - midLy * sinFwd,
      meanY + midLx * sinFwd + midLy * cosFwd,
      (minZ + maxZ) * 0.5,
    ],
    size: [
      Math.max(0.4, maxLx - minLx + 0.08),
      Math.max(0.4, maxLy - minLy + 0.08),
      Math.max(0.5, maxZ - minZ + 0.08),
    ],
    yaw: pcaYaw,
  }
}

/**
 * Generate per-point RGB Float32Array for Three.js BufferGeometry ('color' attribute).
 */
export function colorizePointCloud(
  cloud: PointCloudData,
  mode: 'height' | 'intensity' | 'box_focus',
  boxes: OrientedBox3D[] = [],
): Float32Array {
  const colors = new Float32Array(cloud.count * 3)
  const pos = cloud.positions
  const ints = cloud.intensities

  if (mode === 'box_focus' && boxes.length > 0) {
    // Base muted slate blue, highlight interior box points in warm cyan/amber
    for (let i = 0; i < cloud.count; i++) {
      colors[i * 3] = 0.28
      colors[i * 3 + 1] = 0.36
      colors[i * 3 + 2] = 0.48
    }
    for (const box of boxes) {
      const [cx, cy, cz] = box.center
      const hx = box.size[0] * 0.5
      const hy = box.size[1] * 0.5
      const hz = box.size[2] * 0.5
      const cos = Math.cos(-box.yaw)
      const sin = Math.sin(-box.yaw)
      for (let i = 0; i < cloud.count; i++) {
        const dx = pos[i * 3] - cx
        const dy = pos[i * 3 + 1] - cy
        const dz = pos[i * 3 + 2] - cz
        if (Math.abs(dz) > hz) continue
        const lx = dx * cos - dy * sin
        if (Math.abs(lx) > hx) continue
        const ly = dx * sin + dy * cos
        if (Math.abs(ly) <= hy) {
          colors[i * 3] = 0.16
          colors[i * 3 + 1] = 0.92
          colors[i * 3 + 2] = 0.78
        }
      }
    }
    return colors
  }

  const minZ = -0.4
  const maxZ = 3.2
  for (let i = 0; i < cloud.count; i++) {
    const t =
      mode === 'intensity' && ints
        ? Math.max(0, Math.min(1, ints[i] > 1.5 ? ints[i] / 255 : ints[i]))
        : Math.max(0, Math.min(1, (pos[i * 3 + 2] - minZ) / (maxZ - minZ)))

    // Viridis-inspired high-contrast perceptual ramp
    colors[i * 3] = 0.16 + 0.78 * Math.pow(t, 1.35)
    colors[i * 3 + 1] = 0.3 + 0.62 * Math.sin(t * Math.PI * 0.88)
    colors[i * 3 + 2] = 0.88 - 0.55 * t
  }
  return colors
}

function matVec(m: number[], v: number[], n: number): number[] {
  const out = new Array<number>(n).fill(0)
  for (let r = 0; r < n; r++) {
    let sum = 0
    for (let c = 0; c < n; c++) sum += m[r * n + c] * v[c]
    out[r] = sum
  }
  return out
}

function distortNormalized(x: number, y: number, d?: number[]): [number, number] {
  if (!d || d.length < 4) return [x, y]
  const [k1, k2, p1, p2] = d
  const k3 = d[4] ?? 0
  const r2 = x * x + y * y
  const r4 = r2 * r2
  const radial = 1 + k1 * r2 + k2 * r4 + k3 * r4 * r2
  return [
    x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x),
    y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y,
  ]
}

export function projectWorldPointToCamera(
  world: Vec3Tuple,
  calib: CameraCalibration,
): PixelPoint2D | null {
  const cam = matVec(calib.extrinsic, [world[0], world[1], world[2], 1], 4)
  if (cam[2] <= 0.1) return null
  if (!calib.distortion || calib.distortion.length < 4) {
    const px = matVec(calib.intrinsic, [cam[0], cam[1], cam[2]], 3)
    return { u: px[0] / px[2], v: px[1] / px[2] }
  }
  const [nx, ny] = distortNormalized(cam[0] / cam[2], cam[1] / cam[2], calib.distortion)
  const px = matVec(calib.intrinsic, [nx * cam[2], ny * cam[2], cam[2]], 3)
  return { u: px[0] / px[2], v: px[1] / px[2] }
}

export function projectBoxToCamera(
  box: OrientedBox3D,
  calib: CameraCalibration,
): ProjectedBox2D | null {
  const corners3d = computeBoxCorners3D(box)
  const corners2d: PixelPoint2D[] = []
  for (const pt of corners3d) {
    const p = projectWorldPointToCamera(pt, calib)
    if (!p) return null
    corners2d.push(p)
  }
  return {
    id: box.id,
    category: box.category,
    corners: corners2d,
  }
}

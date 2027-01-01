import type { OrientedBox3D, PointCloudData, Vec3Tuple } from './types.ts'

interface PcdHeader {
  fields: string[]
  size: number[]
  type: string[]
  count: number[]
  pointStep: number
  tokenOffset: number[]
  byteOffset: number[]
  points: number
  encoding: 'ascii' | 'binary' | 'binary_compressed'
}

const utf8Decoder = new TextDecoder('utf-8')

function computeBounds(positions: Float32Array, count: number): { min: Vec3Tuple; max: Vec3Tuple } {
  if (count === 0) {
    return { min: [0, 0, 0], max: [0, 0, 0] }
  }
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (let i = 0; i < count; i++) {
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
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
  }
}

function locatePcdHeader(bytes: Uint8Array): { headText: string; dataOffset: number } {
  let lineStart = 0
  const limit = Math.min(bytes.length, 1 << 20)
  for (let i = 0; i < limit; i++) {
    if (bytes[i] !== 10) continue
    const line = utf8Decoder.decode(bytes.subarray(lineStart, i)).trim()
    if (/^DATA\s+/i.test(line)) {
      return {
        headText: utf8Decoder.decode(bytes.subarray(0, i)),
        dataOffset: i + 1,
      }
    }
    lineStart = i + 1
  }
  throw new Error('Invalid PCD file: missing DATA header line')
}

function parsePcdHeader(text: string): PcdHeader {
  const kv: Record<string, string[]> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/\s+/)
    kv[parts[0].toUpperCase()] = parts.slice(1)
  }

  const fields = kv.FIELDS ?? ['x', 'y', 'z']
  const size = (kv.SIZE ?? fields.map(() => '4')).map(Number)
  const type = (kv.TYPE ?? fields.map(() => 'F')).map((t) => t.toUpperCase())
  const count = (kv.COUNT ?? fields.map(() => '1')).map(Number)

  const byteOffset: number[] = []
  const tokenOffset: number[] = []
  let byteAcc = 0
  let tokenAcc = 0
  fields.forEach((_f, idx) => {
    byteOffset[idx] = byteAcc
    tokenOffset[idx] = tokenAcc
    byteAcc += size[idx] * count[idx]
    tokenAcc += count[idx]
  })

  const width = Number(kv.WIDTH?.[0] ?? 0)
  const height = Number(kv.HEIGHT?.[0] ?? 1)
  const points = Number(kv.POINTS?.[0] ?? width * height)

  return {
    fields,
    size,
    type,
    count,
    pointStep: byteAcc,
    tokenOffset,
    byteOffset,
    points,
    encoding: (kv.DATA?.[0] ?? 'ascii').toLowerCase() as PcdHeader['encoding'],
  }
}

function readBinaryScalar(view: DataView, offset: number, type: string, size: number): number {
  if (type === 'F') {
    if (size === 4) return view.getFloat32(offset, true)
    if (size === 8) return view.getFloat64(offset, true)
  } else if (type === 'U') {
    if (size === 1) return view.getUint8(offset)
    if (size === 2) return view.getUint16(offset, true)
    if (size === 4) return view.getUint32(offset, true)
  } else if (type === 'I') {
    if (size === 1) return view.getInt8(offset)
    if (size === 2) return view.getInt16(offset, true)
    if (size === 4) return view.getInt32(offset, true)
  }
  return 0
}

/**
 * Parse ASCII or Binary PCD buffer into Z-up PointCloudData.
 */
export function parsePcdBuffer(buffer: ArrayBuffer): PointCloudData {
  const bytes = new Uint8Array(buffer)
  const { headText, dataOffset } = locatePcdHeader(bytes)
  const header = parsePcdHeader(headText)
  if (header.encoding === 'binary_compressed') {
    throw new Error('PCD binary_compressed is not supported in lightweight parser')
  }

  const lower = header.fields.map((f) => f.toLowerCase())
  const ix = lower.indexOf('x')
  const iy = lower.indexOf('y')
  const iz = lower.indexOf('z')
  const ii =
    lower.indexOf('intensity') >= 0 ? lower.indexOf('intensity') : lower.indexOf('reflectance')

  if (ix < 0 || iy < 0 || iz < 0) {
    throw new Error('PCD missing x/y/z fields')
  }

  const positions = new Float32Array(header.points * 3)
  const intensities = new Float32Array(header.points)
  let valid = 0

  if (header.encoding === 'binary') {
    const view = new DataView(buffer, dataOffset)
    const step = Math.max(1, header.pointStep)
    const maxPts = Math.min(header.points, Math.floor((buffer.byteLength - dataOffset) / step))
    const offX = header.byteOffset[ix]
    const offY = header.byteOffset[iy]
    const offZ = header.byteOffset[iz]
    const offI = ii >= 0 ? header.byteOffset[ii] : -1

    const fastFloat32 =
      header.type[ix] === 'F' &&
      header.size[ix] === 4 &&
      header.type[iy] === 'F' &&
      header.size[iy] === 4 &&
      header.type[iz] === 'F' &&
      header.size[iz] === 4 &&
      (ii < 0 || (header.type[ii] === 'F' && header.size[ii] === 4))

    if (fastFloat32) {
      for (let i = 0; i < maxPts; i++) {
        const base = i * step
        const x = view.getFloat32(base + offX, true)
        const y = view.getFloat32(base + offY, true)
        const z = view.getFloat32(base + offZ, true)
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
        const p3 = valid * 3
        positions[p3] = x
        positions[p3 + 1] = y
        positions[p3 + 2] = z
        intensities[valid] = offI >= 0 ? view.getFloat32(base + offI, true) : 0.5
        valid++
      }
    } else {
      for (let i = 0; i < maxPts; i++) {
        const base = i * step
        const x = readBinaryScalar(view, base + offX, header.type[ix], header.size[ix])
        const y = readBinaryScalar(view, base + offY, header.type[iy], header.size[iy])
        const z = readBinaryScalar(view, base + offZ, header.type[iz], header.size[iz])
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
        const p3 = valid * 3
        positions[p3] = x
        positions[p3 + 1] = y
        positions[p3 + 2] = z
        intensities[valid] =
          offI >= 0 ? readBinaryScalar(view, base + offI, header.type[ii], header.size[ii]) : 0.5
        valid++
      }
    }
  } else {
    const body = utf8Decoder.decode(bytes.subarray(dataOffset))
    const lines = body.split(/\r?\n/)
    for (const raw of lines) {
      if (valid >= header.points) break
      const line = raw.trim()
      if (!line) continue
      const tokens = line.split(/\s+/)
      const x = Number(tokens[header.tokenOffset[ix]])
      const y = Number(tokens[header.tokenOffset[iy]])
      const z = Number(tokens[header.tokenOffset[iz]])
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
      positions[valid * 3] = x
      positions[valid * 3 + 1] = y
      positions[valid * 3 + 2] = z
      intensities[valid] = ii >= 0 ? Number(tokens[header.tokenOffset[ii]] ?? 0.5) : 0.5
      valid++
    }
  }

  const finalPositions = valid === header.points ? positions : positions.slice(0, valid * 3)
  const finalIntensities = valid === header.points ? intensities : intensities.slice(0, valid)
  return {
    positions: finalPositions,
    intensities: finalIntensities,
    count: valid,
    bounds: computeBounds(finalPositions, valid),
  }
}

/**
 * Parse KITTI .bin (4 x float32 per point: x, y, z, reflectance)
 */
export function parseKittiBinBuffer(buffer: ArrayBuffer): PointCloudData {
  const floats = new Float32Array(buffer)
  const stride = floats.length % 4 === 0 ? 4 : 3
  const count = Math.floor(floats.length / stride)
  const positions = new Float32Array(count * 3)
  const intensities = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const p3 = i * 3
    const s = i * stride
    positions[p3] = floats[s]
    positions[p3 + 1] = floats[s + 1]
    positions[p3 + 2] = floats[s + 2]
    intensities[i] = stride === 4 ? floats[s + 3] : 0.5
  }
  return {
    positions,
    intensities,
    count,
    bounds: computeBounds(positions, count),
  }
}

/**
 * Format-dispatching binary point cloud parser (`.bin` KITTI or `.pcd` ASCII/Binary).
 */
export function parsePointCloudBuffer(buffer: ArrayBuffer, uriHint = ''): PointCloudData {
  if (uriHint.toLowerCase().endsWith('.bin')) {
    return parseKittiBinBuffer(buffer)
  }
  return parsePcdBuffer(buffer)
}

/**
 * Deterministic PRNG (Mulberry32) so synthetic 4D LiDAR scans are 100% reproducible across Node & Browser.
 */
function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Synthesize a realistic Z-up LiDAR frame scan given ego pose & materialized 3D boxes.
 * Used for multi-frame sequence playback and unit/integration verification.
 */
export function synthesizeDrivingPointCloud(options: {
  seed: number
  egoOffset?: Vec3Tuple
  boxes: OrientedBox3D[]
  ringCount?: number
  pointsPerRing?: number
}): PointCloudData {
  const rng = createRng(options.seed)
  const [egoX, egoY] = options.egoOffset ?? [0, 0]
  const rings = options.ringCount ?? 36
  const perRing = options.pointsPerRing ?? 180
  const pointsPerBox = 240
  const curbPoints = 500
  const totalEstimate = rings * perRing + curbPoints + options.boxes.length * pointsPerBox

  const positions = new Float32Array(totalEstimate * 3)
  const intensities = new Float32Array(totalEstimate)
  let ptr = 0

  // 1. Concentric LiDAR ground rings around ego
  for (let r = 0; r < rings; r++) {
    const radius = 3.2 + r * 1.45
    for (let k = 0; k < perRing; k++) {
      const theta = (k / perRing) * Math.PI * 2 + (rng() - 0.5) * 0.015
      const x = egoX + Math.cos(theta) * radius
      const y = egoY + Math.sin(theta) * radius
      if (Math.abs(y) > 18) continue
      const z = (rng() - 0.5) * 0.04
      const laneLine = Math.abs(Math.abs(y) - 1.85) < 0.14 || Math.abs(Math.abs(y) - 5.55) < 0.14
      positions[ptr * 3] = x
      positions[ptr * 3 + 1] = y
      positions[ptr * 3 + 2] = z
      intensities[ptr] = laneLine ? 0.92 : 0.22 + (1 - r / rings) * 0.2
      ptr++
    }
  }

  // 2. Road curbs & roadside poles
  for (let i = 0; i < curbPoints; i++) {
    const side = i % 2 === 0 ? 1 : -1
    const x = egoX - 25 + (i / curbPoints) * 85
    const isPole = i % 40 < 4
    const y = side * (isPole ? 9.6 + (rng() - 0.5) * 0.15 : 8.9 + (rng() - 0.5) * 0.1)
    const z = isPole ? rng() * 3.8 : 0.08 + rng() * 0.22
    positions[ptr * 3] = x
    positions[ptr * 3 + 1] = y
    positions[ptr * 3 + 2] = z
    intensities[ptr] = isPole ? 0.78 : 0.45
    ptr++
  }

  // 3. Surface points on dynamic 3D objects
  for (const box of options.boxes) {
    const cos = Math.cos(box.yaw)
    const sin = Math.sin(box.yaw)
    const [lx, ly, lz] = box.size
    for (let p = 0; p < pointsPerBox; p++) {
      // Bias points toward outer shell faces to look like real LiDAR returns
      const face = p % 5
      let dx = (rng() - 0.5) * lx * 0.94
      let dy = (rng() - 0.5) * ly * 0.94
      let dz = (rng() - 0.48) * lz * 0.92
      if (face === 0) dx = -lx * 0.47 + (rng() - 0.5) * 0.06
      else if (face === 1) dx = lx * 0.47 + (rng() - 0.5) * 0.06
      else if (face === 2) dy = -ly * 0.47 + (rng() - 0.5) * 0.06
      else if (face === 3) dy = ly * 0.47 + (rng() - 0.5) * 0.06
      else dz = lz * 0.45 + (rng() - 0.5) * 0.05

      const wx = box.center[0] + dx * cos - dy * sin
      const wy = box.center[1] + dx * sin + dy * cos
      const wz = box.center[2] + dz
      positions[ptr * 3] = wx
      positions[ptr * 3 + 1] = wy
      positions[ptr * 3 + 2] = wz
      intensities[ptr] = 0.68 + rng() * 0.3
      ptr++
    }
  }

  const trimmedPos = positions.slice(0, ptr * 3)
  const trimmedInt = intensities.slice(0, ptr)
  return {
    positions: trimmedPos,
    intensities: trimmedInt,
    count: ptr,
    bounds: computeBounds(trimmedPos, ptr),
  }
}

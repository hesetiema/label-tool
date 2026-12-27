/**
 * ============================================================================
 * Dedicated Point Cloud Web Worker (Zero-Copy Transferable ArrayBuffers)
 * ============================================================================
 * Offloads network fetch, binary/ASCII PCD & KITTI `.bin` parsing, procedural
 * LiDAR synthesis, and 2D CSR spatial grid construction off the UI main thread.
 * All TypedArray buffers are transferred (ownership move, 0 ms copy).
 */
import {
  buildSpatialGrid2D,
  parsePointCloudBuffer,
  synthesizeDrivingPointCloud,
  type OrientedBox3D,
  type PointCloudData,
  type Vec3Tuple,
} from '@label-platform/pointcloud-io'

export type PointCloudWorkerPayload =
  | {
      kind: 'fetch_and_parse'
      url: string
      cellSizeM?: number
    }
  | {
      kind: 'parse_buffer'
      buffer: ArrayBuffer
      uriHint?: string
      cellSizeM?: number
    }
  | {
      kind: 'synthesize'
      seed: number
      egoOffset: Vec3Tuple
      boxes: OrientedBox3D[]
      cellSizeM?: number
    }

export type PointCloudWorkerRequest = PointCloudWorkerPayload & { id: number }

export type PointCloudWorkerResponse =
  | {
      id: number
      ok: true
      cloud: PointCloudData
      parseMs: number
      gridMs: number
    }
  | {
      id: number
      ok: false
      error: string
    }

function collectTransferables(cloud: PointCloudData): Transferable[] {
  const buffers = new Set<ArrayBuffer>()
  if (cloud.positions.buffer instanceof ArrayBuffer) {
    buffers.add(cloud.positions.buffer)
  }
  if (cloud.intensities && cloud.intensities.buffer instanceof ArrayBuffer) {
    buffers.add(cloud.intensities.buffer)
  }
  if (cloud.spatialGrid) {
    if (cloud.spatialGrid.cellOffsets.buffer instanceof ArrayBuffer) {
      buffers.add(cloud.spatialGrid.cellOffsets.buffer)
    }
    if (cloud.spatialGrid.pointIndices.buffer instanceof ArrayBuffer) {
      buffers.add(cloud.spatialGrid.pointIndices.buffer)
    }
  }
  return Array.from(buffers)
}

self.onmessage = async (event: MessageEvent<PointCloudWorkerRequest>) => {
  const req = event.data
  try {
    const t0 = performance.now()
    let cloud: PointCloudData

    if (req.kind === 'fetch_and_parse') {
      const res = await fetch(req.url)
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} loading point cloud ${req.url}`)
      }
      const buf = await res.arrayBuffer()
      cloud = parsePointCloudBuffer(buf, req.url)
    } else if (req.kind === 'parse_buffer') {
      cloud = parsePointCloudBuffer(req.buffer, req.uriHint ?? '')
    } else {
      cloud = synthesizeDrivingPointCloud({
        seed: req.seed,
        egoOffset: req.egoOffset,
        boxes: req.boxes,
      })
    }

    const t1 = performance.now()
    cloud.spatialGrid = buildSpatialGrid2D(cloud, req.cellSizeM ?? 1.0)
    const t2 = performance.now()

    const response: PointCloudWorkerResponse = {
      id: req.id,
      ok: true,
      cloud,
      parseMs: Number((t1 - t0).toFixed(2)),
      gridMs: Number((t2 - t1).toFixed(2)),
    }
    const transfers = collectTransferables(cloud)
    ;(self as unknown as Worker).postMessage(response, transfers)
  } catch (err) {
    const response: PointCloudWorkerResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
    ;(self as unknown as Worker).postMessage(response)
  }
}

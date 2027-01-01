import {
  buildSpatialGrid2D,
  parsePointCloudBuffer,
  synthesizeDrivingPointCloud,
  type OrientedBox3D,
  type PointCloudData,
  type Vec3Tuple,
} from '@label-platform/pointcloud-io'
import type { PointCloudWorkerPayload, PointCloudWorkerResponse } from './pointCloudWorker'

interface PendingRequest {
  resolve: (cloud: PointCloudData) => void
  reject: (err: Error) => void
}

/**
 * Main-thread client for `pointCloudWorker.ts`:
 *  - Zero-copy Transferable ArrayBuffer handoff
 *  - Bounded 24-frame LRU cache + in-flight request deduplication
 *  - Graceful synchronous fallback when `Worker` is unavailable (Node/Vitest SSR)
 */
export class PointCloudWorkerClient {
  private worker: Worker | null = null
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private cache = new Map<string, PointCloudData>()
  private inFlight = new Map<string, Promise<PointCloudData>>()
  private maxCacheEntries: number

  constructor(maxCacheEntries = 24) {
    this.maxCacheEntries = Math.max(4, maxCacheEntries)
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker
    if (typeof Worker === 'undefined') return null
    try {
      const w = new Worker(new URL('./pointCloudWorker.ts', import.meta.url), {
        type: 'module',
      })
      w.onmessage = (ev: MessageEvent<PointCloudWorkerResponse>) => {
        const msg = ev.data
        const entry = this.pending.get(msg.id)
        if (!entry) return
        this.pending.delete(msg.id)
        if (msg.ok) {
          entry.resolve(msg.cloud)
        } else {
          entry.reject(new Error(msg.error))
        }
      }
      w.onerror = (ev) => {
        const err = new Error(ev.message || 'PointCloudWorker runtime error')
        for (const entry of this.pending.values()) entry.reject(err)
        this.pending.clear()
        this.worker = null
      }
      this.worker = w
      return w
    } catch {
      return null
    }
  }

  private getCached(key: string): PointCloudData | undefined {
    const hit = this.cache.get(key)
    if (!hit) return undefined
    this.cache.delete(key)
    this.cache.set(key, hit)
    return hit
  }

  private setCached(key: string, cloud: PointCloudData): void {
    if (this.cache.has(key)) {
      this.cache.delete(key)
    } else if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(key, cloud)
  }

  private dispatchWorker(
    req: PointCloudWorkerPayload,
    transfers: Transferable[] = [],
  ): Promise<PointCloudData> {
    const w = this.ensureWorker()
    if (!w) {
      return this.runSyncFallback(req)
    }
    const id = this.nextId++
    return new Promise<PointCloudData>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      w.postMessage({ ...req, id }, transfers)
    })
  }

  private async runSyncFallback(req: PointCloudWorkerPayload): Promise<PointCloudData> {
    let cloud: PointCloudData
    if (req.kind === 'fetch_and_parse') {
      const res = await fetch(req.url)
      if (!res.ok) throw new Error(`HTTP ${res.status} loading point cloud ${req.url}`)
      cloud = parsePointCloudBuffer(await res.arrayBuffer(), req.url)
    } else if (req.kind === 'parse_buffer') {
      cloud = parsePointCloudBuffer(req.buffer, req.uriHint ?? '')
    } else {
      cloud = synthesizeDrivingPointCloud({
        seed: req.seed,
        egoOffset: req.egoOffset,
        boxes: req.boxes,
      })
    }
    cloud.spatialGrid = buildSpatialGrid2D(cloud, req.cellSizeM ?? 1.0)
    return cloud
  }

  async fetchAndParse(url: string): Promise<PointCloudData> {
    const key = `url:${url}`
    const cached = this.getCached(key)
    if (cached) return cached

    const existing = this.inFlight.get(key)
    if (existing) return existing

    const promise = this.dispatchWorker({ kind: 'fetch_and_parse', url })
      .then((cloud) => {
        this.setCached(key, cloud)
        return cloud
      })
      .finally(() => {
        this.inFlight.delete(key)
      })
    this.inFlight.set(key, promise)
    return promise
  }

  async synthesize(params: {
    cacheKey: string
    seed: number
    egoOffset: Vec3Tuple
    boxes: OrientedBox3D[]
  }): Promise<PointCloudData> {
    const cached = this.getCached(params.cacheKey)
    if (cached) return cached

    const existing = this.inFlight.get(params.cacheKey)
    if (existing) return existing

    const promise = this.dispatchWorker({
      kind: 'synthesize',
      seed: params.seed,
      egoOffset: params.egoOffset,
      boxes: params.boxes,
    })
      .then((cloud) => {
        this.setCached(params.cacheKey, cloud)
        return cloud
      })
      .finally(() => {
        this.inFlight.delete(params.cacheKey)
      })
    this.inFlight.set(params.cacheKey, promise)
    return promise
  }

  dispose(): void {
    this.worker?.terminate()
    this.worker = null
    this.pending.clear()
    this.inFlight.clear()
    this.cache.clear()
  }
}

export const sharedPointCloudWorker = new PointCloudWorkerClient(24)

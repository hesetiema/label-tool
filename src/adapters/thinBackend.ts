/**
 * 可选 Thin Backend Adapter（服务端对接模板）
 *
 * 保持纯前端零依赖的同时，提供标准的 REST API + 预签名 URL 适配器，
 * 用于任务领用、服务端草稿同步与审核流转。
 */

export interface BackendTask {
  taskId: string
  datasetKey: string
  frameCount: number
  status: 'pending' | 'in_progress' | 'review' | 'done'
  assignee?: string
}

export interface BackendConfig {
  baseUrl: string
  token?: string
  fetcher?: typeof fetch
}

export class ThinBackendAdapter {
  private readonly baseUrl: string
  private readonly token?: string
  private readonly fetcher: typeof fetch

  constructor(config: BackendConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.token = config.token
    this.fetcher = config.fetcher ?? ((input, init) => fetch(input, init))
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.token) h['Authorization'] = `Bearer ${this.token}`
    return h
  }

  /** 领用下一个待标注任务 */
  async claimNextTask(): Promise<BackendTask | null> {
    const res = await this.fetcher(`${this.baseUrl}/tasks/claim`, {
      method: 'POST',
      headers: this.headers(),
    })
    if (res.status === 204) return null
    if (!res.ok) throw new Error(`claimNextTask failed: ${res.status}`)
    return (await res.json()) as BackendTask
  }

  /** 获取帧点云/图像的预签名下载 URL */
  async getPresignedFrameUrl(taskId: string, frameIndex: number): Promise<string> {
    const res = await this.fetcher(`${this.baseUrl}/tasks/${encodeURIComponent(taskId)}/frames/${frameIndex}/url`, {
      method: 'GET',
      headers: this.headers(),
    })
    if (!res.ok) throw new Error(`getPresignedFrameUrl failed: ${res.status}`)
    const data = (await res.json()) as { url: string }
    return data.url
  }

  /** 同步标注文档草稿到服务端 */
  async syncDraft(taskId: string, payload: unknown): Promise<void> {
    const res = await this.fetcher(`${this.baseUrl}/tasks/${encodeURIComponent(taskId)}/draft`, {
      method: 'PUT',
      headers: this.headers(),
      body: JSON.stringify(payload),
    })
    if (!res.ok) throw new Error(`syncDraft failed: ${res.status}`)
  }
}

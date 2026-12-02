import { describe, expect, it } from 'vitest'
import { ThinBackendAdapter } from '../src/adapters/thinBackend'
import { DEFAULT_KEYBINDINGS, KeybindingManager } from '../src/state/keybindings'

describe('P3 features: ThinBackendAdapter & KeybindingManager', () => {
  it('claims task and fetches presigned URL via ThinBackendAdapter', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/tasks/claim')) {
        return new Response(
          JSON.stringify({ taskId: 't1', datasetKey: 'kitti-01', frameCount: 10, status: 'in_progress' }),
          { status: 200 }
        )
      }
      if (url.includes('/frames/0/url')) {
        return new Response(JSON.stringify({ url: 'https://s3.example.com/frame0.pcd?sig=1' }), { status: 200 })
      }
      return new Response(null, { status: 200 })
    }

    const adapter = new ThinBackendAdapter({ baseUrl: 'https://api.example.com', token: 'tok', fetcher: mockFetch })
    const task = await adapter.claimNextTask()
    expect(task?.taskId).toBe('t1')
    const signed = await adapter.getPresignedFrameUrl('t1', 0)
    expect(signed).toContain('frame0.pcd')
    await expect(adapter.syncDraft('t1', { boxes: [] })).resolves.toBeUndefined()
  })

  it('customizes, exports, imports, and resets keybindings', () => {
    const kb = new KeybindingManager()
    expect(kb.get('tool.cluster')).toBe('c')
    kb.set('tool.cluster', 'G')
    expect(kb.get('tool.cluster')).toBe('g')

    const exported = kb.exportJson()
    kb.reset()
    expect(kb.get('tool.cluster')).toBe(DEFAULT_KEYBINDINGS['tool.cluster'])

    kb.importJson(exported)
    expect(kb.get('tool.cluster')).toBe('g')
  })
})

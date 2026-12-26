import { describe, expect, it } from 'vitest'
import { createSceneEditor, FakeRuntime, parseSceneDocument } from '@scenio/scene-editor'
import {
  LABEL_BOX_FACTORY,
  MIN_BOX_EXTENT,
  boxToSceneObjectDto,
  boxToTransform,
  createViewportDocument,
  normalizeYaw,
  transformToBoxPatch,
} from '../../src/viewer/sceneEditorAdapter'
import type { Box3D } from '../../src/core/types'

const sampleBox: Box3D = {
  id: 'box-1',
  label: 'Car',
  position: { x: 10.5, y: -3.2, z: 0.9 },
  scale: { x: 4.5, y: 1.9, z: 1.6 },
  yaw: Math.PI / 4,
}

describe('sceneEditorAdapter', () => {
  it('converts Box3D to Z-up Transform and back without loss', () => {
    const transform = boxToTransform(sampleBox)
    expect(transform).toEqual({
      position: [10.5, -3.2, 0.9],
      rotation: [0, 0, Math.PI / 4],
      scale: [4.5, 1.9, 1.6],
    })

    const patch = transformToBoxPatch(sampleBox.id, transform)
    expect(patch.id).toBe('box-1')
    expect(patch.position).toEqual(sampleBox.position)
    expect(patch.scale).toEqual(sampleBox.scale)
    expect(patch.yaw).toBeCloseTo(sampleBox.yaw, 10)
  })

  it('clamps degenerate scale and normalizes yaw from 3D gizmo commits', () => {
    const patch = transformToBoxPatch('box-2', {
      position: [1, 2, 3],
      rotation: [0.3, -0.4, Math.PI * 3.5],
      scale: [-0.01, 0, -2.5],
    })
    expect(patch.scale).toEqual({
      x: MIN_BOX_EXTENT,
      y: MIN_BOX_EXTENT,
      z: 2.5,
    })
    expect(patch.yaw).toBeCloseTo(-Math.PI / 2, 10)
    expect(normalizeYaw(-Math.PI * 3)).toBeCloseTo(Math.PI, 10)
  })

  it('produces schema-v6 documents and custom label-box DTOs accepted by @scenio/scene-editor', async () => {
    const doc = createViewportDocument('#0f1219')
    const parsed = parseSceneDocument(doc)
    expect(parsed.schemaVersion).toBe(6)
    expect(parsed.view.environment.gridVisible).toBe(false)
    expect(parsed.view.environment.iblIntensity).toBe(0)

    const runtime = new FakeRuntime()
    const editor = createSceneEditor({ runtime })
    await editor.loadDocument(doc)

    const dto = boxToSceneObjectDto(sampleBox, {
      color: 0x4fc3f7,
      dashed: false,
      outlinedBorders: true,
      opacity: 0.9,
    })
    expect(dto.type).toBe('custom')
    expect(dto.factory).toBe(LABEL_BOX_FACTORY)

    await editor.addObject(dto)
    const mounted = editor.getDocument().objects.find((o) => o.id === 'box-1')
    expect(mounted).toBeDefined()
    expect(mounted?.position).toEqual([10.5, -3.2, 0.9])

    editor.applyTransform('box-1', boxToTransform(sampleBox), {
      position: [12, -3.2, 0.9],
      rotation: [0, 0, 0.5],
      scale: [4.8, 1.9, 1.6],
    })
    const moved = editor.getDocument().objects.find((o) => o.id === 'box-1')
    expect(moved?.position).toEqual([12, -3.2, 0.9])
    expect(moved?.rotation).toEqual([0, 0, 0.5])

    editor.destroy()
  })
})

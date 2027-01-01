import { describe, expect, it } from 'vitest'
import { accumulateSweeps } from '../src/core/sequence/sweep'
import { projectKannalaBrandt } from '../src/core/camera/fisheye'

describe('P1 features: sweep accumulation & Kannala-Brandt fisheye', () => {
  it('accumulates multi-frame sweeps into target ego pose', () => {
    const f0 = {
      cloud: { positions: new Float32Array([1, 0, 0]), count: 1, intensity: new Float32Array([0.5]) },
      pose: { x: 0, y: 0, z: 0, yaw: 0 },
    }
    const f1 = {
      cloud: { positions: new Float32Array([1, 0, 0]), count: 1, intensity: new Float32Array([0.8]) },
      pose: { x: 2, y: 0, z: 0, yaw: 0 },
    }
    const merged = accumulateSweeps([f0, f1], { x: 2, y: 0, z: 0, yaw: 0 })
    expect(merged.count).toBe(2)
    // f0 point (1,0,0) in world (1,0,0) -> relative to (2,0,0) is (-1,0,0)
    expect(merged.positions[0]).toBeCloseTo(-1, 5)
    expect(merged.positions[3]).toBeCloseTo(1, 5)
    expect(merged.intensity?.[0]).toBeCloseTo(0.5, 5)
    expect(merged.intensity?.[1]).toBeCloseTo(0.8, 5)
  })

  it('projects 3D point with Kannala-Brandt fisheye model', () => {
    const intrinsics = {
      fx: 400,
      fy: 400,
      cx: 640,
      cy: 360,
      k: [0.05, -0.01, 0, 0] as [number, number, number, number],
    }
    // Center point (0, 0, 5) -> (cx, cy)
    const center = projectKannalaBrandt(0, 0, 5, intrinsics)
    expect(center).not.toBeNull()
    expect(center!.u).toBeCloseTo(640, 4)
    expect(center!.v).toBeCloseTo(360, 4)

    // Behind camera -> null
    expect(projectKannalaBrandt(0, 0, -1, intrinsics)).toBeNull()
  })
})

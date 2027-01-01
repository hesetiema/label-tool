import { describe, expect, it } from 'vitest'
import { segmentGround } from '../src/core/geometry/ground'
import { clusterAndFitBox } from '../src/core/geometry/cluster'

describe('P0 geometry: ground segmentation & click-to-box clustering', () => {
  it('segments ground plane (z ≈ 0) from elevated object points', () => {
    const pts: number[] = []
    // 200 ground points at z = 0 ± 0.05
    for (let i = 0; i < 200; i++) {
      pts.push((i % 20) - 10, Math.floor(i / 20) - 5, ((i % 5) - 2) * 0.02)
    }
    // 30 car points around (5, 2, 0.8..1.8)
    for (let i = 0; i < 30; i++) {
      pts.push(4.5 + (i % 5) * 0.4, 1.5 + Math.floor(i / 5) * 0.2, 0.8 + (i % 3) * 0.4)
    }

    const res = segmentGround(new Float32Array(pts))
    expect(res.plane.normal[2]).toBeGreaterThan(0.95)
    expect(res.groundCount).toBe(200)
    // All 30 car points should be non-ground
    for (let i = 200; i < 230; i++) {
      expect(res.mask[i]).toBe(0)
    }
  })

  it('clusters non-ground points around seed and fits a 3D box', () => {
    const pts: number[] = []
    // Ground points
    for (let i = 0; i < 100; i++) {
      pts.push((i % 10) - 5, Math.floor(i / 10) - 5, 0)
    }
    // Target cluster 1: 4m x 2m x 1.5m box around (3, 2, 1.0)
    for (let ix = 0; ix < 5; ix++) {
      for (let iy = 0; iy < 4; iy++) {
        for (let iz = 0; iz < 3; iz++) {
          pts.push(1.0 + ix * 0.4, 1.2 + iy * 0.4, 0.4 + iz * 0.5)
        }
      }
    }
    // Distant cluster 2 (should not be merged)
    for (let i = 0; i < 10; i++) {
      pts.push(12 + i * 0.1, -8, 1.0)
    }

    const positions = new Float32Array(pts)
    const ground = segmentGround(positions)
    const box = clusterAndFitBox(positions, { x: 1.8, y: 1.8, z: 0.9 }, { groundMask: ground.mask })

    expect(box).not.toBeNull()
    expect(box!.indices.length).toBe(60)
    expect(box!.position.x).toBeCloseTo(1.8, 1)
    expect(box!.position.y).toBeCloseTo(1.8, 1)
    expect(box!.scale.x).toBeGreaterThan(1.0)
  })
})

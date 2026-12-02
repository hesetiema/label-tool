import { describe, expect, it } from 'vitest'
import { exportToOpenLabel } from '../src/core/io/openlabel'
import { inspectMcapBuffer, isMcapBuffer } from '../src/core/io/mcap'
import { buildOctree, queryOctreeLod } from '../src/core/geometry/octree'

describe('P2 features: OpenLABEL, MCAP, Octree LOD', () => {
  it('exports Box3D sequence to ASAM OpenLABEL v1.0.0', () => {
    const doc = exportToOpenLabel([
      {
        frameIndex: 0,
        timestamp: 1700000000,
        boxes: [
          {
            id: '1',
            label: 'Car',
            position: { x: 5, y: 1, z: 0.8 },
            scale: { x: 4.2, y: 1.8, z: 1.5 },
            yaw: 0.25,
          },
        ],
      },
    ])
    expect(doc.openlabel.metadata.schema_version).toBe('1.0.0')
    expect(doc.openlabel.objects['1'].type).toBe('Car')
    expect(doc.openlabel.frames['0'].objects['1'].object_data.cuboid[0].val).toEqual([
      5, 1, 0.8, 0, 0, 0.25, 4.2, 1.8, 1.5,
    ])
  })

  it('validates MCAP magic header and scans record headers', () => {
    const buf = new Uint8Array(8 + 9 + 4)
    // \x89MCAP0\r\n
    buf.set([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a], 0)
    // 1 record: opcode=0x01, length=4
    buf[8] = 0x01
    new DataView(buf.buffer).setUint32(9, 4, true)
    expect(isMcapBuffer(buf)).toBe(true)
    const summary = inspectMcapBuffer(buf)
    expect(summary.valid).toBe(true)
    expect(summary.recordCount).toBe(1)
    expect(summary.opcodes).toEqual([0x01])
  })

  it('builds octree and queries LOD indices by camera distance', () => {
    const pts: number[] = []
    for (let i = 0; i < 100; i++) {
      pts.push(i * 0.5, (i % 5) * 0.5, 0)
    }
    const root = buildOctree(new Float32Array(pts), { maxPointsPerNode: 16, maxDepth: 4 })
    const near = queryOctreeLod(root, { x: 0, y: 0, z: 0 }, 100)
    const far = queryOctreeLod(root, { x: -200, y: 0, z: 0 }, 20)
    expect(near.length).toBe(100)
    expect(far.length).toBeLessThan(near.length)
  })
})

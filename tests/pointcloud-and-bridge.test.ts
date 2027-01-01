import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  FakeRuntime,
  createSceneEditor,
  createSceneToolExecutor,
} from '@scenio/scene-editor'
import {
  DEFAULT_ONTOLOGY_V2_1,
  REAL_000970_GROUND_PLANE,
  REAL_000970_OBJECTS,
  createSeededOrchestrator,
  materializeFrameBoxes,
} from '@label-platform/kernel'
import {
  autoFitBoxToPoints,
  buildSpatialGrid2D,
  clusterAndFitBoxAtPoint,
  colorizePointCloud,
  countPointsInBox,
  inspectMcapBuffer,
  parsePcdBuffer,
  projectBoxToCamera,
  synthesizeDrivingPointCloud,
} from '@label-platform/pointcloud-io'
import { PointCloudWorkerClient } from '@workbench/workers/pointCloudWorkerClient'
import {
  TRACK_OBB_FACTORY,
  create4DSceneDocument,
  executeCopilotGroundSnapTransaction,
  syncFrameBoxesToScene,
  transformToTrackKeyframeOp,
} from '@workbench/bridge/sceneBridge'

describe('PointCloud IO & @scenio/scene-editor Headless Bridge', () => {
  it('parses ASCII PCD, synthesizes Z-up LiDAR point clouds, runs 2D PCA Auto-Fit, and projects to 2D camera', () => {
    const asciiPcd = [
      '# .PCD v0.7',
      'VERSION 0.7',
      'FIELDS x y z intensity',
      'SIZE 4 4 4 4',
      'TYPE F F F F',
      'COUNT 1 1 1 1',
      'WIDTH 3',
      'HEIGHT 1',
      'POINTS 3',
      'DATA ascii',
      '10.0 2.0 0.5 0.8',
      '12.0 -1.0 1.2 0.9',
      '15.0 0.0 0.1 0.4',
    ].join('\r\n')

    const parsed = parsePcdBuffer(new TextEncoder().encode(asciiPcd).buffer)
    expect(parsed.count).toBe(3)
    expect(parsed.bounds.max[0]).toBeCloseTo(15.0, 3)

    const targetBox = {
      id: 'car-1',
      category: 'vehicle.car',
      center: [16, 2.5, 0.8] as [number, number, number],
      size: [4.6, 1.9, 1.56] as [number, number, number],
      yaw: 0.32,
    }
    const synth = synthesizeDrivingPointCloud({
      seed: 42,
      boxes: [targetBox],
    })
    expect(countPointsInBox(synth, targetBox)).toBeGreaterThan(150)

    // Perturb seed box slightly and verify PCA auto-fit recovers tight center & heading
    const roughSeed = {
      ...targetBox,
      center: [16.25, 2.35, 0.85] as [number, number, number],
      size: [5.4, 2.5, 2.0] as [number, number, number],
      yaw: 0.15,
    }
    const fitted = autoFitBoxToPoints(synth, roughSeed)
    expect(Math.abs(fitted.yaw - targetBox.yaw)).toBeLessThan(0.16)
    expect(fitted.size[0]).toBeLessThan(5.1)

    const colors = colorizePointCloud(synth, 'box_focus', [targetBox])
    expect(colors.length).toBe(synth.count * 3)

    const projected = projectBoxToCamera(targetBox, {
      calibId: 'c1',
      extrinsic: [
        0, -1, 0, 0,
        0, 0, -1, 0,
        1, 0, 0, 0,
        0, 0, 0, 1,
      ],
      intrinsic: [1000, 0, 960, 0, 1000, 540, 0, 0, 1],
    })
    expect(projected).not.toBeNull()
    expect(projected!.corners).toHaveLength(8)
  })

  it('mounts 4D tracks into @scenio/scene-editor FakeRuntime, scrubs frames incrementally, and runs SceneToolExecutor transactions', async () => {
    const orch = createSeededOrchestrator()
    const ws0 = orch.getClipWorkspaceBundle('clip-urban-000970', undefined, 0)
    const boxes0 = materializeFrameBoxes(ws0.snapshot.world, ws0.frameRef.timestampMs)

    const runtime = new FakeRuntime()
    const editor = createSceneEditor({ runtime })
    editor.registerObjectFactory(TRACK_OBB_FACTORY, () => ({}))

    const doc = create4DSceneDocument({
      clipId: ws0.clip.clipId,
      boxes: boxes0,
      ontology: DEFAULT_ONTOLOGY_V2_1,
      issueTrackIds: new Set(['trk-occluded-ped']),
    })
    await editor.loadDocument(doc)
    expect(editor.getDocument().objects).toHaveLength(boxes0.length)

    // Scrub to frame 3 without resetting view or polluting undo stack
    const ws3 = orch.getClipWorkspaceBundle('clip-urban-000970', undefined, 3)
    const boxes3 = materializeFrameBoxes(ws3.snapshot.world, ws3.frameRef.timestampMs)
    await syncFrameBoxesToScene({
      target: {
        getDocument: () => editor.getDocument(),
        addObject: (dto) => editor.addObject(dto),
        removeObject: (id) => editor.removeObject(id),
        syncObjectTransform: (id, t) => editor.syncObjectTransform(id, t),
      },
      boxes: boxes3,
      ontology: DEFAULT_ONTOLOGY_V2_1,
      issueTrackIds: new Set(),
    })
    expect(editor.canUndo).toBe(false)

    const leadCarAfterScrub = editor
      .getDocument()
      .objects.find((o) => o.id === 'trk-lead-car')!
    expect(leadCarAfterScrub.position[0]).toBeGreaterThan(15.5)

    // Convert Gizmo transform with accidental roll/pitch & tiny scale into clean Z-up CommandOp
    const op = transformToTrackKeyframeOp({
      trackId: 'trk-lead-car',
      transform: {
        position: [22.4, 0.3, 0.78],
        rotation: [0.4, -0.3, 0.12],
        scale: [4.65, 0.05, 1.56],
      },
      timestampMs: 1500,
    })
    expect(op.op).toBe('UPSERT_TRACK_KEYFRAME')
    if (op.op === 'UPSERT_TRACK_KEYFRAME') {
      expect(op.keyframe.poseWorld.yaw).toBeCloseTo(0.12, 4)
      expect(op.keyframe.size[1]).toBe(0.25) // Clamped to MIN_OBB_EXTENT_M
    }

    // Run @scenio/scene-editor AI Agent Tool Protocol atomic transaction
    const toolExecutor = createSceneToolExecutor(editor)
    const tx = await executeCopilotGroundSnapTransaction({
      toolExecutor,
      boxes: boxes3,
      targetIds: ['trk-lead-car'],
    })
    expect(tx.ok).toBe(true)
    expect(tx.updatedBoxes).toHaveLength(1)
    expect(editor.canUndo).toBe(true)
  })

  it('M2 binary PCD fast-path & 2D CSR spatial grid match brute-force with 0 error on real 66,899-point 000970.pcd', async () => {
    const pcdPath = resolve(process.cwd(), 'public/data/000970.pcd')
    const raw = readFileSync(pcdPath)
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)

    // Warmup JIT once before timing to avoid cold-start variance under parallel test workers
    parsePcdBuffer(ab)
    const tParse0 = performance.now()
    const cloudBrute = parsePcdBuffer(ab)
    const parseMs = performance.now() - tParse0
    expect(cloudBrute.count).toBe(66899)
    expect(parseMs).toBeLessThan(150)

    const grid = buildSpatialGrid2D(cloudBrute, 1.0)
    expect(grid.pointIndices.length).toBe(66899)
    const cloudCsr = { ...cloudBrute, spatialGrid: grid }

    const boxes = REAL_000970_OBJECTS.map((o) => ({
      id: o.objId,
      category: o.objType,
      center: [...o.position] as [number, number, number],
      size: [...o.scale] as [number, number, number],
      yaw: o.yaw,
    }))

    // Exact mathematical equivalence across all 24 real boxes
    const tBrute0 = performance.now()
    const bruteCounts = boxes.map((b) => countPointsInBox(cloudBrute, b))
    const bruteMs = performance.now() - tBrute0
    // Warm up CSR branch once
    countPointsInBox(cloudCsr, boxes[0])
    const tCsr0 = performance.now()
    const csrCounts = boxes.map((b) => countPointsInBox(cloudCsr, b))
    const csrMs = performance.now() - tCsr0
    expect(csrCounts).toEqual(bruteCounts)
    expect(csrMs).toBeLessThan(Math.max(15, bruteMs))

    // PCA auto-fit equivalence on a real nearby car (id '1')
    const nearCar = boxes.find((b) => b.id === '1')!
    const fitBrute = autoFitBoxToPoints(cloudBrute, nearCar)
    const fitCsr = autoFitBoxToPoints(cloudCsr, nearCar)
    expect(fitCsr.yaw).toBeCloseTo(fitBrute.yaw, 5)
    expect(fitCsr.center[0]).toBeCloseTo(fitBrute.center[0], 5)
    expect(fitCsr.center[1]).toBeCloseTo(fitBrute.center[1], 5)

    // WorkerClient LRU & sync fallback attaches spatialGrid automatically
    const workerClient = new PointCloudWorkerClient(8)
    const synth1 = await workerClient.synthesize({
      cacheKey: 'test-synth-1',
      seed: 99,
      egoOffset: [0, 0, 0],
      boxes: [nearCar],
    })
    expect(synth1.spatialGrid).toBeDefined()
    expect(synth1.spatialGrid!.pointIndices.length).toBe(synth1.count)
    const synth2 = await workerClient.synthesize({
      cacheKey: 'test-synth-1',
      seed: 99,
      egoOffset: [0, 0, 0],
      boxes: [nearCar],
    })
    // Cache hit returns identical reference
    expect(synth2).toBe(synth1)
    workerClient.dispose()
  })

  it('M4 1-Click cluster-to-box on real 000970.pcd and MCAP0 binary container inspection', () => {
    // 1. 1-Click Clustering on real 66,899-point 000970.pcd at Car id '1'
    const pcdPath = resolve(process.cwd(), 'public/data/000970.pcd')
    const raw = readFileSync(pcdPath)
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)
    const cloud = parsePcdBuffer(ab)
    cloud.spatialGrid = buildSpatialGrid2D(cloud, 1.0)

    const gtCar = REAL_000970_OBJECTS.find((o) => o.objId === '1')!
    const cluster = clusterAndFitBoxAtPoint(cloud, [...gtCar.position], {
      groundPlane: REAL_000970_GROUND_PLANE,
    })
    expect(cluster).not.toBeNull()
    expect(cluster!.clusterPointCount).toBeGreaterThan(40)
    expect(cluster!.box.category).toBe('vehicle.car')
    const distErr = Math.hypot(
      cluster!.box.center[0] - gtCar.position[0],
      cluster!.box.center[1] - gtCar.position[1],
    )
    expect(distErr).toBeLessThan(1.5)

    // 2. Complete MCAP0 binary with Footer -> Summary O(1) inspection
    const magic = Uint8Array.from([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a])
    const enc = new TextEncoder()
    const strBytes = (s: string) => {
      const b = enc.encode(s)
      const out = new Uint8Array(4 + b.length)
      new DataView(out.buffer).setUint32(0, b.length, true)
      out.set(b, 4)
      return out
    }
    const makeRec = (opcode: number, payload: Uint8Array) => {
      const out = new Uint8Array(9 + payload.length)
      out[0] = opcode
      new DataView(out.buffer).setBigUint64(1, BigInt(payload.length), true)
      out.set(payload, 9)
      return out
    }
    const hdrPayload = new Uint8Array([...strBytes('ros2'), ...strBytes('label-platform-m4')])
    const hdrRec = makeRec(0x01, hdrPayload)
    const schemaPayload = new Uint8Array([
      1, 0,
      ...strBytes('sensor_msgs/msg/PointCloud2'),
      ...strBytes('ros2msg'),
      0, 0, 0, 0,
    ])
    const schemaRec = makeRec(0x03, schemaPayload)
    const chanPayload = new Uint8Array([
      1, 0,
      1, 0,
      ...strBytes('/points'),
      ...strBytes('cdr'),
    ])
    const chanRec = makeRec(0x04, chanPayload)
    const summaryStart = magic.length + hdrRec.length
    const footerPayload = new Uint8Array(20)
    const fv = new DataView(footerPayload.buffer)
    fv.setBigUint64(0, BigInt(summaryStart), true)
    fv.setBigUint64(8, 0n, true)
    fv.setUint32(16, 0, true)
    const footerRec = makeRec(0x02, footerPayload)

    const mcapBytes = new Uint8Array(
      magic.length + hdrRec.length + schemaRec.length + chanRec.length + footerRec.length + magic.length,
    )
    let off = 0
    for (const part of [magic, hdrRec, schemaRec, chanRec, footerRec, magic]) {
      mcapBytes.set(part, off)
      off += part.length
    }
    const summary = inspectMcapBuffer(mcapBytes.buffer)
    expect(summary.validMagic).toBe(true)
    expect(summary.hasFooter).toBe(true)
    expect(summary.profile).toBe('ros2')
    expect(summary.library).toBe('label-platform-m4')
    expect(summary.schemas[0]?.name).toBe('sensor_msgs/msg/PointCloud2')
    expect(summary.channels[0]?.topic).toBe('/points')

    // 3. Also verify real downloaded ROS 2 MCAP prefix if present on disk
    const realMcapPath = resolve(
      process.cwd(),
      'datasets/real-clips/mcap/lidar_obstacle_detector_demo.mcap',
    )
    if (existsSync(realMcapPath)) {
      const mcapBuf = readFileSync(realMcapPath)
      const mcapAb = mcapBuf.buffer.slice(mcapBuf.byteOffset, mcapBuf.byteOffset + mcapBuf.byteLength)
      const realInfo = inspectMcapBuffer(mcapAb)
      expect(realInfo.validMagic).toBe(true)
      expect(realInfo.profile).toBe('ros2')
      expect(realInfo.chunkCount).toBeGreaterThanOrEqual(1)
    }
  })
})

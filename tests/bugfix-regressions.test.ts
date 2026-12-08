import { describe, expect, it } from 'vitest'
import { detectCloudFormat, looksLikePly } from '../src/core/io/cloud'
import { parsePCD } from '../src/core/io/pcd'
import { parsePLY } from '../src/core/io/ply'
import { propagateBox, type FrameData } from '../src/core/sequence/sequence'
import { sampleTrajectoryInfo, type CameraTrajectory } from '../src/core/camera/cameraTrajectory'
import { cohenKappa } from '../src/core/quality/quality'
import { parseNumber } from '../src/core/io/formats/utils'
import { dairAdapter } from '../src/core/io/formats/kitti'
import { normalizeAngle } from '../src/core/io/formats/conventions'
import { injectTemporalDefects } from '../src/core/sequence/temporalQA'
import { distanceLod, voxelDownsample } from '../src/core/geometry/downsample'
import { fromStoredCloud, toStoredCloud } from '../src/core/io/session'
import { createTrackRecord, upsertKeyframe } from '../src/domain/model/track'
import { materializeFrame } from '../src/domain/store/materialize'
import { extrapolateEdge } from '../src/domain/ops/interpolate'
import { TrackStore } from '../src/domain/store/trackStore'
import { createEmptyDocument } from '../src/domain/model/document'
import { EditSession } from '../src/domain/store/editSession'
import { CommandHistory } from '../src/domain/store/commandHistory'
import { makeCommand } from '../src/domain/model/command'
import { buildMergeCommand } from '../src/domain/ops/trackOps'
import { buildMergeCommand as buildPreMerge, defaultMergePolicy, linkProposals } from '../src/domain/ops/mergePreLabel'
import { checkCrossTaskFrames } from '../src/domain/qa/crossTask'
import { parseVlaJsonl, recordToTask, vlaToJsonLine } from '../src/domain/io/vlaJsonl'
import { mergePeerProtection } from '../src/domain/store/tabLease'
import { generateVlaDemo } from '../src/domain/vla/demo'
import { parsePreObject } from '../src/adapters/preAnnotate/parse'
import { createFrameLoader } from '../src/adapters/frameLoader'
import type { Box3D, PointCloud } from '../src/core/types'

function enc(s: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(s)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function emptyCloud(): PointCloud {
  return { positions: new Float32Array(0), count: 0 }
}

function mkDoc(range: [number, number]) {
  return createEmptyDocument({ sampleId: 'scene#0-10', sceneId: 'scene', range })
}

describe('bugfix regressions', () => {
  it('detects Windows CRLF PLY files and parses 1-point & leading-whitespace ASCII PCD/PLY', () => {
    const crlfPly = [
      'ply',
      'format ascii 1.0',
      'element vertex 1',
      'property float x',
      'property float y',
      'property float z',
      'end_header',
      '  1 2 3',
    ].join('\r\n')
    const buf = enc(crlfPly)
    expect(looksLikePly(new Uint8Array(buf))).toBe(true)
    expect(detectCloudFormat(buf, 'test.ply')).toBe('ply')
    const plyCloud = parsePLY(buf)
    expect(plyCloud.count).toBe(1)
    expect([...plyCloud.positions]).toEqual([1, 2, 3])

    const pcd = [
      'VERSION .7',
      'FIELDS x y z',
      'SIZE 4 4 4',
      'TYPE F F F',
      'COUNT 1 1 1',
      'WIDTH 1',
      'HEIGHT 1',
      'POINTS 1',
      'DATA ascii',
      '  4 5 6',
    ].join('\n')
    const pcdCloud = parsePCD(enc(pcd))
    expect(pcdCloud.count).toBe(1)
    expect([...pcdCloud.positions]).toEqual([4, 5, 6])
  })

  it('deep-clones boxes in propagateBox replace strategy', () => {
    const mkBox = (x: number): Box3D => ({
      id: '1',
      label: 'Car',
      position: { x, y: 0, z: 0 },
      scale: { x: 4, y: 2, z: 1.5 },
      yaw: 0,
    })
    const frames: FrameData[] = [
      { index: 0, cloud: emptyCloud(), boxes: [mkBox(0)] },
      { index: 1, cloud: emptyCloud(), boxes: [mkBox(1)] },
    ]
    const edited = mkBox(10)
    propagateBox(frames, 0, '1', mkBox(0), edited, 'all', 'replace')
    edited.position.x = 99
    expect(frames[1].boxes[0].position.x).toBe(10)
  })

  it('enforces allowRoll: false during camera trajectory holds and end', () => {
    const traj: CameraTrajectory = {
      version: 1,
      name: 'test',
      frames: [
        {
          id: 'k0',
          pose: { position: { x: 0, y: 0, z: 10 }, target: { x: 0, y: 0, z: 0 }, roll: 0.5 },
          hold: 1,
          transition: 0,
        },
        {
          id: 'k1',
          pose: { position: { x: 10, y: 0, z: 10 }, target: { x: 0, y: 0, z: 0 }, roll: 0.8 },
          hold: 1,
          transition: 1,
        },
      ],
      options: {
        spline: false,
        loop: false,
        allowRoll: false,
        smoothVelocity: false,
        defaultTransition: 1,
        defaultHold: 0,
        fps: 30,
      },
    }
    expect(sampleTrajectoryInfo(traj, 0.2).pose.roll).toBe(0)
    expect(sampleTrajectoryInfo(traj, 5).pose.roll).toBe(0)
  })

  it('returns 1 for single-class perfect agreement in cohenKappa and guards normalizeAngle/parseNumber/dairAdapter', () => {
    expect(cohenKappa([[5]])).toBe(1)
    expect(() => parseNumber('', 'x')).toThrow()
    expect(() => parseNumber(null, 'x')).toThrow()
    expect(() => parseNumber(false, 'x')).toThrow()
    expect(normalizeAngle(Infinity)).toBe(0)
    expect(normalizeAngle(-Infinity)).toBe(0)

    const dairJson = JSON.stringify([
      {
        type: 'Car',
        '3d_dimensions': { h: '1.5', w: '2.0', l: '4.5' },
        '3d_location': { x: '10.5', y: '-2.5', z: '0.5' },
        rotation: '0',
      },
    ])
    const parsed = dairAdapter.parse(dairJson)
    expect(parsed.boxes[0].position.x).toBe(10.5)
    expect(parsed.boxes[0].scale.x).toBe(4.5)
  })

  it('does not crash injectTemporalDefects on <3 frames and preserves intensity & Uint32Array labels in downsample/session', () => {
    const oneFrame: FrameData[] = [
      {
        index: 0,
        cloud: emptyCloud(),
        boxes: [{ id: '4', label: 'Car', position: { x: 0, y: 0, z: 0 }, scale: { x: 4, y: 2, z: 1.5 }, yaw: 0 }],
      },
    ]
    expect(() => injectTemporalDefects(oneFrame)).not.toThrow()

    const cloud: PointCloud = {
      positions: new Float32Array([0, 0, 0, 10, 0, 0]),
      intensity: new Float32Array([0.25, 0.75]),
      labels: new Uint32Array([70000, 80000]),
      instances: new Uint16Array([3, 4]),
      count: 2,
    }
    const vox = voxelDownsample(cloud, 1)
    expect(vox.cloud.intensity?.length).toBe(2)
    expect(vox.cloud.labels instanceof Uint32Array).toBe(true)
    expect(vox.cloud.labels?.[0]).toBe(70000)

    const lod = distanceLod(cloud, { nearRadius: 50 })
    expect(lod.cloud.intensity?.length).toBe(2)
    expect(lod.cloud.labels instanceof Uint32Array).toBe(true)

    const restored = fromStoredCloud(toStoredCloud(cloud))
    expect(restored.intensity?.[1]).toBeCloseTo(0.75)
  })

  it('extrapolates backward with the right velocity sign before the first keyframe', () => {
    const track = createTrackRecord({
      id: '1',
      classId: 'Car',
      frame: 10,
      geometry: { position: { x: 10, y: 0, z: 0 }, scale: { x: 4, y: 2, z: 1.5 }, yaw: 0 },
    })
    upsertKeyframe(track, {
      frame: 11,
      geometry: { position: { x: 11, y: 0, z: 0 }, scale: { x: 4, y: 2, z: 1.5 }, yaw: 0 },
      source: { kind: 'manual' },
    })
    track.lifecycle = { first: 8, last: 12, state: 'active' }

    const doc = mkDoc([0, 20])
    doc.tasks.boxes.tracks.push(track)

    expect(extrapolateEdge(track, 9)?.position.x).toBeCloseTo(9)
    expect(extrapolateEdge(track, 8)?.position.x).toBeCloseTo(8)
    const mat = materializeFrame(doc, 9, { mode: 'linear' })
    expect(mat[0].position.x).toBeCloseTo(9)
  })

  it('preserves ObservationState on batch undo and records null before when editing interpolated frame', () => {
    const doc = mkDoc([0, 10])
    const track = createTrackRecord({
      id: '1',
      classId: 'Car',
      frame: 0,
      geometry: { position: { x: 0, y: 0, z: 0 }, scale: { x: 4, y: 2, z: 1.5 }, yaw: 0 },
    })
    upsertKeyframe(track, {
      frame: 10,
      geometry: { position: { x: 10, y: 0, z: 0 }, scale: { x: 4, y: 2, z: 1.5 }, yaw: 0 },
      source: { kind: 'manual' },
    })
    track.states.set(0, { visibility: 'occluded', source: { kind: 'manual' }, review: 'accepted', confidence: 0.9 })
    doc.tasks.boxes.tracks.push(track)
    const store = new TrackStore(doc)

    // Edit both geometry and visibility on frame 0, then undo
    const session0 = new EditSession(store, 0)
    const views0 = store.materialize(0)
    views0[0].position.x = 2
    views0[0].visibility = 'visible'
    const cmd0 = session0.diffAfter(views0, 'move and reveal')
    expect(cmd0).not.toBeNull()
    store.exec(cmd0!)
    store.undo()
    expect(store.getTrack('1')?.states.get(0)?.visibility).toBe('occluded')

    // Edit interpolated frame 5 (with linear materialize target), then undo -> frame 5 should NOT remain a keyframe
    const linearTarget = {
      frame: 5,
      materialize: (f: number) => store.materialize(f, { mode: 'linear' }),
      getTrack: (id: string) => store.getTrack(id),
      nextTrackId: () => store.nextTrackId(),
    }
    const session5 = new EditSession(linearTarget, 5)
    const views5 = linearTarget.materialize(5)
    views5[0].position.x = 6
    const cmd5 = session5.diffAfter(views5, 'edit interp')
    expect(cmd5).not.toBeNull()
    store.exec(cmd5!)
    expect(store.getTrack('1')?.keyframes.some((k) => k.frame === 5)).toBe(true)
    store.undo()
    expect(store.getTrack('1')?.keyframes.some((k) => k.frame === 5)).toBe(false)
  })

  it('keeps CommandHistory batch merge atomic when a later subcommand cannot merge', () => {
    const history = new CommandHistory()
    const geo = (x: number) => ({ position: { x, y: 0, z: 0 }, scale: { x: 4, y: 2, z: 1.5 }, yaw: 0 })
    const cmd1 = makeCommand(
      {
        type: 'batch',
        commands: [
          { type: 'setKeyframe', trackId: '1', frame: 0, before: geo(0), after: geo(1) },
          { type: 'setKeyframe', trackId: '2', frame: 0, before: geo(0), after: geo(1) },
        ],
      },
      { label: 'b1', coalesceKey: 'k' },
    )
    const cmd2 = makeCommand(
      {
        type: 'batch',
        commands: [
          { type: 'setKeyframe', trackId: '1', frame: 0, before: geo(1), after: geo(2) },
          { type: 'setKeyframe', trackId: '3', frame: 0, before: geo(0), after: geo(2) },
        ],
      },
      { label: 'b2', coalesceKey: 'k' },
    )
    history.commit(cmd1)
    history.commit(cmd2)
    const popped2 = history.undo()!
    const popped1 = history.undo()!
    expect(popped2.type).toBe('batch')
    if (popped1.type === 'batch' && popped1.commands[0].type === 'setKeyframe') {
      expect(popped1.commands[0].after?.position.x).toBe(1)
    }
  })

  it('handles mergeTracks without duplicate keyframes and mergeByClassVote under default policy', () => {
    const geo = (x: number) => ({ position: { x, y: 0, z: 0 }, scale: { x: 4, y: 2, z: 1.5 }, yaw: 0 })
    const keep = createTrackRecord({ id: '1', classId: 'Car', frame: 2, geometry: geo(2) })
    upsertKeyframe(keep, { frame: 10, geometry: geo(10), source: { kind: 'manual' } })
    const other = createTrackRecord({ id: '2', classId: 'Car', frame: 1, geometry: geo(1) })
    upsertKeyframe(other, { frame: 3, geometry: geo(3), source: { kind: 'manual' } })
    upsertKeyframe(other, { frame: 4, geometry: geo(4), source: { kind: 'manual' } })
    upsertKeyframe(other, { frame: 10, geometry: geo(99), source: { kind: 'manual' } })

    const mergeCmd = buildMergeCommand(keep, [other])!
    expect(mergeCmd.type).toBe('mergeTracks')
    if (mergeCmd.type === 'mergeTracks') {
      expect(mergeCmd.after.keyframes.map((k) => k.frame)).toEqual([1, 2, 3, 4, 10])
    }

    // mergeByClassVote under defaultMergePolicy (classMustMatch: true)
    const doc = mkDoc([0, 5])
    const t = createTrackRecord({ id: '1', classId: 'Car', frame: 0, geometry: geo(0) })
    doc.tasks.boxes.tracks.push(t)
    const proposals = linkProposals([
      {
        frame: 0,
        classId: 'Truck',
        geometry: geo(0),
        confidence: 0.9,
        model: { id: 'm', version: '1' },
      },
    ])
    const plan = buildPreMerge(doc, proposals, { ...defaultMergePolicy(), strategy: 'class-vote' }, () => '99')
    expect(plan.result.created.length).toBe(0)
    expect(plan.result.conflicts.length).toBe(1)
  })

  it('deduplicates XT_SEM_INSTANCE_UNMAPPED per trackId, preserves VLA alignment, and handles short VLA demos', () => {
    const res = checkCrossTaskFrames([
      {
        frame: 0,
        boxes: [],
        instanceMap: { '10': 'missing-a', '20': 'missing-b' },
        trackIds: [],
      },
    ])
    const unmapped = res.issues.filter((i) => i.code === 'XT_SEM_INSTANCE_UNMAPPED')
    expect(unmapped.length).toBe(2)

    const shortDemo = generateVlaDemo({ range: [0, 1] })
    expect(shortDemo.instructions.every((s) => s.endFrame <= 1)).toBe(true)
    expect(shortDemo.channels.every((c) => c.values.length === 2)).toBe(true)

    // VLA JSONL alignment round-trip & non-object JSON safety
    const vlaDoc = mkDoc([0, 10])
    const vla = generateVlaDemo({ range: [0, 10] })
    vla.alignment[0].actionRange = [0, 5]
    const line = vlaToJsonLine(vla, vlaDoc)
    const parsed = parseVlaJsonl(`null\n123\n${line}`)
    expect(parsed.records.length).toBe(1)
    expect(parsed.warnings.length).toBeGreaterThanOrEqual(2)
    const restored = recordToTask(parsed.records[0], vlaDoc)
    expect(restored.alignment[0].actionRange).toEqual([0, 5])
  })

  it('enforces per-peer protection limit, validates scale.z > 0, and suppresses onLoad after FrameLoader dispose', async () => {
    const peerAKeys = Array.from({ length: 300 }, (_, i) => `frames/a/${i}`)
    const merged = mergePeerProtection([
      { tabId: 'a', protectKeys: peerAKeys },
      { tabId: 'b', protectKeys: ['frames/b/0'] },
    ])
    expect(merged.protectKeys).toContain('frames/b/0')

    expect(
      parsePreObject({
        classId: 'Car',
        position: { x: 0, y: 0, z: 0 },
        scale: { x: 4, y: 2, z: 0 },
        confidence: 0.9,
      }),
    ).toBeNull()

    let resolveFrame!: (v: { cloud: PointCloud }) => void
    const handle = {
      meta: { sceneId: 's', totalFrames: 1 },
      frame: () =>
        new Promise<{ cloud: PointCloud }>((r) => {
          resolveFrame = r
        }),
      dispose: () => {},
    }
    let onLoadCalled = false
    const loader = createFrameLoader(handle as never, {
      onLoad: () => {
        onLoadCalled = true
      },
    })
    const p = loader.get(0)
    loader.dispose()
    resolveFrame({ cloud: emptyCloud() })
    await p
    expect(onLoadCalled).toBe(false)
  })
})

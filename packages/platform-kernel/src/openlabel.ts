import type { AnnotationCommit, AnnotationSnapshot, ClipManifest } from './schema.ts'
import { materializeFrameBoxes } from './world4d.ts'

export interface OpenLabelDocument {
  openlabel: {
    metadata: {
      schema_version: '1.0.0'
      annotator: string
      comment: string
      clip_id: string
      ontology_version: string
      calib_id: string
      commit_hash?: string
    }
    coordinate_systems: Record<
      string,
      {
        type: 'scene_cs' | 'sensor_cs'
        parent: string
        children?: string[]
        pose_wrt_parent?: {
          matrix4x4: number[]
        }
      }
    >
    streams: Record<
      string,
      {
        type: string
        uri: string
        description: string
        stream_properties?: {
          intrinsics_pinhole?: {
            width_px: number
            height_px: number
            camera_matrix_3x4: number[]
          }
        }
      }
    >
    objects: Record<
      string,
      {
        name: string
        type: string
        frame_intervals: Array<{ frame_start: number; frame_end: number }>
      }
    >
    frames: Record<
      string,
      {
        frame_properties: {
          timestamp_ms: number
          ego_pose_world: { position: [number, number, number]; yaw: number }
        }
        objects: Record<
          string,
          {
            object_data: {
              cuboid: Array<{
                name: 'bbox3d'
                /** OpenLABEL 10-tuple: [x, y, z, qx, qy, qz, qw, sx, sy, sz] */
                val: [number, number, number, number, number, number, number, number, number, number]
              }>
              num?: Array<{ name: string; val: number }>
              text?: Array<{ name: string; val: string }>
            }
          }
        >
      }
    >
    actions?: Record<
      string,
      {
        name: string
        type: string
        frame_intervals: Array<{ frame_start: number; frame_end: number }>
        action_data: {
          text: Array<{ name: string; val: string }>
        }
      }
    >
  }
}

function yawToQuaternionZ(yaw: number): [number, number, number, number] {
  const half = yaw * 0.5
  return [0, 0, Number(Math.sin(half).toFixed(6)), Number(Math.cos(half).toFixed(6))]
}

/**
 * Export canonical 4D WorldState + VLA instructions to ASAM OpenLABEL 1.0 JSON.
 * Rejected prelabel tracks are excluded automatically.
 */
export function exportClipToOpenLabel(
  clip: ClipManifest,
  snapshot: AnnotationSnapshot,
  commit?: AnnotationCommit,
): OpenLabelDocument {
  const coordinateSystems: OpenLabelDocument['openlabel']['coordinate_systems'] = {
    world: {
      type: 'scene_cs',
      parent: '',
      children: Object.keys(clip.sensors),
    },
  }

  const streams: OpenLabelDocument['openlabel']['streams'] = {}
  for (const [sensorId, spec] of Object.entries(clip.sensors)) {
    coordinateSystems[sensorId] = {
      type: 'sensor_cs',
      parent: 'world',
      pose_wrt_parent: { matrix4x4: [...spec.extrinsic] },
    }
    const intrinsic3x4 = spec.intrinsic
      ? [
          spec.intrinsic[0], spec.intrinsic[1], spec.intrinsic[2], 0,
          spec.intrinsic[3], spec.intrinsic[4], spec.intrinsic[5], 0,
          spec.intrinsic[6], spec.intrinsic[7], spec.intrinsic[8], 0,
        ]
      : undefined
    streams[sensorId] = {
      type: spec.modality,
      uri: spec.streamUri,
      description: `${spec.modality} (${spec.calibId})`,
      stream_properties: intrinsic3x4
        ? {
            intrinsics_pinhole: {
              width_px: spec.imageWidth ?? 1920,
              height_px: spec.imageHeight ?? 1080,
              camera_matrix_3x4: intrinsic3x4,
            },
          }
        : undefined,
    }
  }

  const frames: OpenLabelDocument['openlabel']['frames'] = {}
  const trackIntervals = new Map<string, { type: string; minFrame: number; maxFrame: number }>()

  for (const frameRef of clip.timeline) {
    const boxes = materializeFrameBoxes(snapshot.world, frameRef.timestampMs)
    const frameObjects: OpenLabelDocument['openlabel']['frames'][string]['objects'] = {}

    for (const box of boxes) {
      const [qx, qy, qz, qw] = yawToQuaternionZ(box.yaw)
      frameObjects[box.trackId] = {
        object_data: {
          cuboid: [
            {
              name: 'bbox3d',
              val: [
                Number(box.center[0].toFixed(4)),
                Number(box.center[1].toFixed(4)),
                Number(box.center[2].toFixed(4)),
                qx,
                qy,
                qz,
                qw,
                Number(box.size[0].toFixed(4)),
                Number(box.size[1].toFixed(4)),
                Number(box.size[2].toFixed(4)),
              ],
            },
          ],
          num: [
            { name: 'confidence', val: box.confidence },
            { name: 'velocity_mps', val: box.velocityMps },
          ],
          text: [
            { name: 'visibility', val: box.visibility },
            { name: 'source', val: box.source },
          ],
        },
      }

      const prev = trackIntervals.get(box.trackId)
      if (!prev) {
        trackIntervals.set(box.trackId, {
          type: box.category,
          minFrame: frameRef.frameIdx,
          maxFrame: frameRef.frameIdx,
        })
      } else {
        prev.minFrame = Math.min(prev.minFrame, frameRef.frameIdx)
        prev.maxFrame = Math.max(prev.maxFrame, frameRef.frameIdx)
      }
    }

    frames[String(frameRef.frameIdx)] = {
      frame_properties: {
        timestamp_ms: frameRef.timestampMs,
        ego_pose_world: {
          position: [...frameRef.egoPoseWorld.position],
          yaw: frameRef.egoPoseWorld.yaw,
        },
      },
      objects: frameObjects,
    }
  }

  const objects: OpenLabelDocument['openlabel']['objects'] = {}
  for (const [trackId, meta] of trackIntervals.entries()) {
    objects[trackId] = {
      name: trackId,
      type: meta.type,
      frame_intervals: [{ frame_start: meta.minFrame, frame_end: meta.maxFrame }],
    }
  }

  const actions: OpenLabelDocument['openlabel']['actions'] = {}
  for (const seg of snapshot.vla.instructionSegments) {
    const startFrame = clip.timeline.find((f) => f.timestampMs >= seg.executionSpanMs[0])?.frameIdx ?? 0
    const endFrame =
      [...clip.timeline].reverse().find((f) => f.timestampMs <= seg.executionSpanMs[1])?.frameIdx ??
      startFrame
    actions[seg.segmentId] = {
      name: seg.intentTag,
      type: 'vla_instruction',
      frame_intervals: [{ frame_start: startFrame, frame_end: Math.max(startFrame, endFrame) }],
      action_data: {
        text: [
          { name: 'instruction', val: seg.instructionText },
          { name: 'source', val: seg.source },
        ],
      },
    }
  }

  return {
    openlabel: {
      metadata: {
        schema_version: '1.0.0',
        annotator: commit?.provenance.actorId ?? 'ad-label-platform-v2',
        comment: clip.title,
        clip_id: clip.clipId,
        ontology_version: snapshot.ontologyVersion,
        calib_id: clip.calibId,
        commit_hash: commit?.commitHash,
      },
      coordinate_systems: coordinateSystems,
      streams,
      objects,
      frames,
      actions: Object.keys(actions).length > 0 ? actions : undefined,
    },
  }
}

/**
 * ASAM OpenLABEL (v1.0) 标准格式导出适配器
 *
 * 将内部 Box3D 序列导出为符合 ASAM OpenLABEL 规范的 JSON 结构，
 * 便于与工业界自动驾驶标注工具链互通。
 */
import type { Box3D } from '../types'

export interface OpenLabelFrameInput {
  frameIndex: number
  timestamp?: number
  boxes: Box3D[]
}

export interface OpenLabelDocument {
  openlabel: {
    metadata: {
      schema_version: '1.0.0'
      name: string
    }
    objects: Record<string, { name: string; type: string }>
    frames: Record<
      string,
      {
        frame_properties?: { timestamp?: number }
        objects: Record<
          string,
          {
            object_data: {
              cuboid: Array<{
                name: string
                val: [number, number, number, number, number, number, number, number, number]
              }>
            }
          }
        >
      }
    >
  }
}

/**
 * 将多帧 Box3D 标注导出为 ASAM OpenLABEL JSON 对象。
 * cuboid val 约定为 [x, y, z, rx, ry, rz, sx, sy, sz]（欧拉角单位：弧度）。
 */
export function exportToOpenLabel(
  framesInput: OpenLabelFrameInput[],
  datasetName = 'label-tool-export'
): OpenLabelDocument {
  const objects: Record<string, { name: string; type: string }> = {}
  const frames: OpenLabelDocument['openlabel']['frames'] = {}

  for (const frame of framesInput) {
    const frameObjects: OpenLabelDocument['openlabel']['frames'][string]['objects'] = {}
    for (const box of frame.boxes) {
      const objKey = String(box.id)
      if (!objects[objKey]) {
        objects[objKey] = {
          name: `${box.label}_${objKey}`,
          type: box.label,
        }
      }
      frameObjects[objKey] = {
        object_data: {
          cuboid: [
            {
              name: 'bbox3d',
              val: [
                box.position.x,
                box.position.y,
                box.position.z,
                0,
                0,
                box.yaw,
                box.scale.x,
                box.scale.y,
                box.scale.z,
              ],
            },
          ],
        },
      }
    }
    frames[String(frame.frameIndex)] = {
      ...(frame.timestamp !== undefined ? { frame_properties: { timestamp: frame.timestamp } } : {}),
      objects: frameObjects,
    }
  }

  return {
    openlabel: {
      metadata: {
        schema_version: '1.0.0',
        name: datasetName,
      },
      objects,
      frames,
    },
  }
}

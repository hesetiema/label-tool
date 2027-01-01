/**
 * ============================================================
 * @scenio/scene-editor 适配层 —— Box3D ↔ SceneDocument v6 映射
 * ============================================================
 *
 * 职责边界：
 *   1. label-tool 的 domain/ 仍是唯一真相源（多帧序列、插值、复核、撤销栈）；
 *   2. 本模块只负责把当前帧的 Box3D 投影为 @scenio/scene-editor 的 schema v6
 *      `type: "custom"` 节点，并把 3D Gizmo 提交的 Transform 还原为 Box3D 变更；
 *   3. 纯函数实现，零 DOM 依赖，可直接用 @scenio/scene-editor 的 FakeRuntime 单测。
 */
import { createSceneDocument, type SceneDocument, type SceneObjectDTO, type Transform } from '@scenio/scene-editor'
import type { Box3D } from '../core/types'

/** 注册到 ThreeRuntime 的 custom 工厂名 */
export const LABEL_BOX_FACTORY = 'label-box'

/** 3D 框最小边长（米），防止 Gizmo 缩放压成 0 或负值 */
export const MIN_BOX_EXTENT = 0.2

/** Box3D 经 3D Gizmo 提交后的局部几何更新 */
export interface BoxTransformPatch {
  id: string
  position: { x: number; y: number; z: number }
  scale: { x: number; y: number; z: number }
  yaw: number
}

/** 传给 custom 工厂的渲染参数（不含高频位姿，位姿走 DTO transform） */
export interface LabelBoxFactoryParams {
  color: number
  dashed: boolean
  outlinedBorders: boolean
  opacity: number
}

/** 角度归一化到 (-π, π] */
export function normalizeYaw(rad: number): number {
  let a = rad
  while (a > Math.PI) a -= Math.PI * 2
  while (a <= -Math.PI) a += Math.PI * 2
  return a
}

/** Box3D → @scenio/scene-editor Transform（KITTI Z-up：航向角绕 Z 轴） */
export function boxToTransform(box: Pick<Box3D, 'position' | 'scale' | 'yaw'>): Transform {
  return {
    position: [box.position.x, box.position.y, box.position.z],
    rotation: [0, 0, box.yaw],
    scale: [box.scale.x, box.scale.y, box.scale.z],
  }
}

/**
 * @scenio/scene-editor Transform → Box3D 变更补丁。
 * 标注框只有水平航向角 yaw（绕 Z 轴），Gizmo 旋转产生的 roll/pitch 会被归零；
 * 缩放分量取绝对值并夹在 MIN_BOX_EXTENT 以上，避免翻转或退化。
 */
export function transformToBoxPatch(id: string, transform: Transform): BoxTransformPatch {
  return {
    id,
    position: {
      x: transform.position[0],
      y: transform.position[1],
      z: transform.position[2],
    },
    scale: {
      x: Math.max(MIN_BOX_EXTENT, Math.abs(transform.scale[0])),
      y: Math.max(MIN_BOX_EXTENT, Math.abs(transform.scale[1])),
      z: Math.max(MIN_BOX_EXTENT, Math.abs(transform.scale[2])),
    },
    yaw: normalizeYaw(transform.rotation[2]),
  }
}

/** 把一个标注框编码为 schema v6 的 custom 场景对象 DTO */
export function boxToSceneObjectDto(
  box: Pick<Box3D, 'id' | 'label' | 'position' | 'scale' | 'yaw'>,
  params: LabelBoxFactoryParams,
): SceneObjectDTO {
  return {
    id: box.id,
    type: 'custom',
    name: `${box.label} #${box.id}`,
    factory: LABEL_BOX_FACTORY,
    params: { ...params },
    ...boxToTransform(box),
  }
}

/**
 * 构造初始空场景文档（schema v6）。
 *
 * 关闭 SDK 默认的 Y-up 地面网格与 IBL 探针：
 *  - 网格由 Z-up 叠加层在 XY 平面绘制；
 *  - 点云/线框使用 Basic/ShaderMaterial，不需要 PMREM 影棚光照贴图。
 */
export function createViewportDocument(background = '#0f1219'): SceneDocument {
  return createSceneDocument({
    sceneId: 'label-tool-viewport',
    objects: [],
    view: {
      camera: {
        position: [30, -40, 30],
        target: [0, 0, 0],
        fov: 55,
      },
      lights: {
        ambient: { color: '#ffffff', intensity: 0 },
        directional: { color: '#ffffff', intensity: 0, position: [0, 0, 1] },
      },
      environment: {
        background,
        gridVisible: false,
        iblIntensity: 0,
      },
    },
  })
}

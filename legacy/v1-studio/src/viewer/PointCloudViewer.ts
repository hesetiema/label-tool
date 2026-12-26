/**
 * ============================================================
 * Three.js 渲染器 —— 基于 @scenio/scene-editor ThreeRuntime 的 3D 视口
 * ============================================================
 *
 * 架构边界：
 *  1. 只有「一个」3D 透视视口；顶视 / 侧视 / 正视由 Stage 底部的
 *     三联正交视图负责（2D 投影，见 components/OrthoView.vue）。
 *  2. WebGL 渲染器、按需 FrameLoop、OrbitControls、TransformControls Gizmo、
 *     WebGL 上下文恢复与资源释放由 @scenio/scene-editor 的 ThreeRuntime 托管；
 *  3. 当前帧的 3D 标注框作为 schema v6 `type: "custom"` 节点挂入 ThreeRuntime，
 *     直接在 3D 视口获得平移 / 旋转 / 缩放 Gizmo 与多选质心批量变换能力，
 *     拖拽提交通过 onBoxTransform 回写 label-tool 自身的 domain/ 撤销栈；
 *  4. 点云、轨迹、体素占据、光流、悬停光晕与录制水印作为高频只读叠加层
 *     挂在 runtime.scene / runtime.camera 下，不污染场景文档。
 *  5. 坐标系保持 KITTI Z-up：通过 orbitControlsFactory 在 OrbitControls
 *     构造前设置 camera.up.set(0, 0, 1)，让轨道与 Gizmo 原生在 Z-up 下工作。
 */
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { CustomObjectDTO } from '@scenio/scene-editor'
import {
  ThreeRuntime,
  type TransformMode,
  type TransformSnap,
  type TransformSpace,
} from '@scenio/scene-editor/three'
import type { Box3D, PointCloud } from '../core/types'
import type { Trajectory } from '../core/sequence/sequence'
import type { CameraPose, CameraTrajectory } from '../core/camera/cameraTrajectory'
import { boxToVertices } from '../core/geometry/box'
import { labelsToColors, semanticClassesOf } from '../core/semantics'
import { cloudColorsFor } from '../core/geometry/colorize'
import { segmentGround } from '../core/geometry/ground'
import {
  LABEL_BOX_FACTORY,
  boxToSceneObjectDto,
  boxToTransform,
  createViewportDocument,
  transformToBoxPatch,
  type BoxTransformPatch,
  type LabelBoxFactoryParams,
} from './sceneEditorAdapter'

export type { BoxTransformPatch, TransformMode, TransformSnap, TransformSpace }

export interface AppearanceOptions {
  colorBy: 'label' | 'instance'
  /** 点云着色：默认淡蓝 / 按逐点语义类别 / 按强度 / 按高度 */
  pointColorBy: 'default' | 'semantic' | 'intensity' | 'height'
  opacity: number
  outlinedBorders: boolean
  showOrientation: boolean
  /** 隐藏地面点云（RANSAC 平面分割） */
  hideGround?: boolean
  /** 深度增强着色（EDL 风格） */
  edlEnabled?: boolean
  /** 局部聚焦/孤立模式：仅渲染指定球形区域内的点云 */
  isolateBounds?: { cx: number; cy: number; cz: number; radius: number } | null
}

export interface PointCloudViewerOptions {
  onContextChange?: (status: 'lost' | 'restored') => void
  /** 3D Gizmo 完成单框或多选批量拖拽后回写上层 domain 状态 */
  onBoxTransform?: (patches: BoxTransformPatch[]) => void
  /** 是否挂载 3D TransformControls Gizmo（默认 true） */
  interactive?: boolean
  /** 初始 Gizmo 模式（默认 translate） */
  transformMode?: TransformMode
}

interface MountedBoxNode {
  group: THREE.Group
  edges: THREE.LineSegments
  faces: THREE.Mesh
  dashed: boolean
}

interface BoxVisual {
  label: THREE.Sprite
  orientation: THREE.Line
  /** 变换签名：只改位姿时走 runtime.applyTransform，零几何重建 */
  transformSig: string
  /** 外观签名：颜色 / 虚实线 / 选中 / 透明度变化时原地更新材质 */
  styleSig: string
  labelText: string
  color: number
}

const EDGE_INDICES: [number, number][] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 0],
  [4, 5],
  [5, 6],
  [6, 7],
  [7, 4],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
]

/** 单位立方体 [-0.5, 0.5]^3 的 12 条边顶点，供 custom label-box 复用 */
const UNIT_BOX_CORNERS: [number, number, number][] = [
  [-0.5, -0.5, -0.5],
  [0.5, -0.5, -0.5],
  [0.5, 0.5, -0.5],
  [-0.5, 0.5, -0.5],
  [-0.5, -0.5, 0.5],
  [0.5, -0.5, 0.5],
  [0.5, 0.5, 0.5],
  [-0.5, 0.5, 0.5],
]

function createUnitEdgeGeometry(): THREE.BufferGeometry {
  const pts: number[] = []
  for (const [a, b] of EDGE_INDICES) {
    pts.push(...UNIT_BOX_CORNERS[a], ...UNIT_BOX_CORNERS[b])
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3))
  return geo
}

function createEdgeMaterial(color: number, dashed: boolean): THREE.Material {
  if (dashed) {
    return new THREE.LineDashedMaterial({
      color,
      dashSize: 0.12,
      gapSize: 0.08,
      transparent: true,
      opacity: 0.75,
      depthTest: false,
    })
  }
  return new THREE.LineBasicMaterial({
    color,
    transparent: true,
    opacity: 1,
    depthTest: false,
  })
}

const tmpMatrix = new THREE.Matrix4()
const tmpQuat = new THREE.Quaternion()
const tmpVec = new THREE.Vector3()

/**
 * 渲染层看到的框：Box3D 加上可选的复核状态。
 *
 * 【为什么用交叉类型而不是改 Box3D】导出格式、正交视图、老代码都吃 Box3D；
 * 复核是流程概念，只有画面需要。交叉类型让"多传两个字段"零成本成立，
 * 也不需要把 core 的类型改成"知道标注流程"的样子。
 */
export type RenderBox = Box3D & {
  review?: 'none' | 'pending' | 'accepted' | 'rejected' | 'conflict'
  confidence?: number
}

/** 这一帧该不该画成虚线：预测/遮挡之外，待复核与已拒绝也是"未确认" */
function isDashed(box: RenderBox): boolean {
  if (box.visibility === 'occluded' || box.visibility === 'predicted') return true
  return box.review === 'pending' || box.review === 'rejected'
}

/**
 * 占据层的渲染输入。
 *
 * 【为什么是结构类型而不是 import domain 的 OccupancyGridSpec】
 *   渲染器只关心"网格怎么摆、哪些格是满的、每格什么类"，
 *   不关心这个 spec 是从文档来的还是临时算的。结构类型让 viewer 不依赖 domain，
 *   `check-layers` 的约束也就自然成立。
 */
export interface OccupancyLayerData {
  resolution: number
  origin: { x: number; y: number; z: number }
  size: { x: number; y: number; z: number }
  classIds: string[]
  occupied: Uint32Array
  labels: Uint8Array
}

export interface OccupancyLayerOptions {
  /** 只显示这个高度区间（world z，米） */
  slice?: [number, number] | null
  /** 类别配色。默认统一冷灰，调用方通常传类别色 */
  colorOf?: (classId: string, classIndex: number) => number
}

const groundMaskCache = new WeakMap<Float32Array, Uint8Array>()
const pickNdc = new THREE.Vector2()
const pickRaycaster = new THREE.Raycaster()
const pickZAxis = new THREE.Vector3(0, 0, 1)
const pickPos = new THREE.Vector3()
const pickUnitScale = new THREE.Vector3(1, 1, 1)
const pickHalf = new THREE.Vector3()
const pickNegHalf = new THREE.Vector3()
const pickBox3 = new THREE.Box3()
const pickLocalRay = new THREE.Ray()

function cachedGroundMask(positions: Float32Array): Uint8Array {
  let mask = groundMaskCache.get(positions)
  if (!mask) {
    mask = segmentGround(positions).mask
    groundMaskCache.set(positions, mask)
  }
  return mask
}

export class PointCloudViewer {
  private readonly runtime: ThreeRuntime
  private readonly canvas: HTMLCanvasElement
  private readonly container: HTMLElement
  private readonly overlayRoot = new THREE.Group()
  private readonly boxMetaLayer = new THREE.Group()
  private orbitControls: OrbitControls | null = null
  private readonly gridHelper: THREE.GridHelper
  private readonly axesHelper: THREE.AxesHelper

  private cloudPoints?: THREE.Points
  /** 当前点云引用：切换语义着色时需要用它重建颜色缓冲 */
  private currentCloud?: PointCloud
  /** ThreeRuntime 挂载的 custom label-box 节点引用表 */
  private boxNodes = new Map<string, MountedBoxNode>()
  /** 未缩放的标签 Sprite / 朝向线与增量签名缓存 */
  private boxVisuals = new Map<string, BoxVisual>()
  /** 上次同步给 ThreeRuntime Gizmo 的选中集合签名 */
  private lastSelectionSig = ''

  /** 悬停光晕：单独一层，不进框的签名缓存 */
  private hoverVisual?: { sig: string; obj: THREE.LineSegments }

  private trajLayer?: THREE.Group
  private lastTracks: Trajectory[] | null = null
  private lastTrackFrame = -1
  private lastTrackSelected: string | null = null

  private cameraTrajLayer?: THREE.Group
  private cameraRoll = 0
  private watermarkSprite?: THREE.Sprite

  private appearance: AppearanceOptions = {
    colorBy: 'label',
    pointColorBy: 'default',
    opacity: 0.9,
    outlinedBorders: true,
    showOrientation: true,
  }

  private disposed = false
  private readonly onContextChange?: (status: 'lost' | 'restored') => void
  private readonly unsubscribers: Array<() => void> = []

  constructor(container: HTMLElement, opts: PointCloudViewerOptions = {}) {
    this.onContextChange = opts.onContextChange
    this.container = container

    const canvas = document.createElement('canvas')
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    canvas.style.display = 'block'
    container.appendChild(canvas)
    this.canvas = canvas

    this.runtime = new ThreeRuntime({
      canvas,
      instancing: false,
      interactive: opts.interactive ?? true,
      transformMode: opts.transformMode ?? 'translate',
      environmentPreset: 'neutral',
      orbitControlsFactory: (camera, domElement) => {
        // 必须在 OrbitControls 构造前切到 KITTI Z-up，其内部四元数只在构造时计算
        camera.up.set(0, 0, 1)
        const ctrl = new OrbitControls(camera, domElement)
        ctrl.enableDamping = true
        ctrl.dampingFactor = 0.12
        ctrl.target.set(0, 0, 0)
        this.orbitControls = ctrl
        return ctrl
      },
    })

    // 注册 custom 标注框工厂：ThreeRuntime 负责挂载、拾取、Gizmo 附着与卸载回收
    const unregisterFactory = this.runtime.registerObjectFactory(LABEL_BOX_FACTORY, (dto) =>
      this.createMountedBoxNode(dto),
    )
    this.unsubscribers.push(unregisterFactory)

    // 加载空场景文档（schema v6），设置深色背景并关闭 Y-up 默认网格和 IBL
    void this.runtime.loadDocument(createViewportDocument('#0f1219'))

    // 确保相机处于 KITTI Z-up 默认视角并挂入 scene（供相机水印 Sprite 使用）
    this.runtime.camera.up.set(0, 0, 1)
    this.runtime.camera.fov = 55
    this.runtime.camera.near = 0.1
    this.runtime.camera.far = 3000
    this.runtime.camera.position.set(30, -40, 30)
    this.runtime.camera.lookAt(0, 0, 0)
    this.runtime.camera.updateProjectionMatrix()
    this.runtime.scene.add(this.runtime.camera)

    // Z-up 辅助叠加层（XY 地面网格 + 坐标轴 + 未缩放标签/朝向层）
    this.overlayRoot.name = 'label-tool-overlays'
    this.gridHelper = new THREE.GridHelper(200, 40, 0x2a3550, 0x1a2030)
    this.gridHelper.rotation.x = Math.PI / 2
    this.axesHelper = new THREE.AxesHelper(4)
    this.overlayRoot.add(this.gridHelper, this.axesHelper, this.boxMetaLayer)
    this.runtime.scene.add(this.overlayRoot)

    // 监听 3D Gizmo 单框 / 多选批量提交，回写 label-tool 自身的 domain 撤销栈
    if (opts.onBoxTransform) {
      const cb = opts.onBoxTransform
      this.unsubscribers.push(
        this.runtime.events.on('transform-commit', ({ id, to }) => {
          cb([transformToBoxPatch(id, to)])
        }),
      )
      this.unsubscribers.push(
        this.runtime.events.on('batch-transform-commit', ({ transforms }) => {
          if (!transforms.length) return
          cb(transforms.map(({ id, to }) => transformToBoxPatch(id, to)))
        }),
      )
    }

    this.resize()

    window.addEventListener('resize', this.onResize)
    this.canvas.addEventListener('dblclick', this.onDoubleClickFit)
    this.canvas.addEventListener('webglcontextlost', this.onContextLost)
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored)
  }

  /** 暴露底层 ThreeRuntime，供调试、截图或扩展插件使用 */
  getRuntime(): ThreeRuntime {
    return this.runtime
  }

  /** 切换 3D Gizmo 变换模式（平移 / 旋转 / 缩放） */
  setTransformMode(mode: TransformMode) {
    if (this.disposed) return
    this.runtime.setTransformMode(mode)
  }

  /** 切换 3D Gizmo 坐标系（world / local） */
  setTransformSpace(space: TransformSpace) {
    if (this.disposed) return
    this.runtime.setTransformSpace(space)
  }

  /** 设置 3D Gizmo 步进吸附 */
  setTransformSnap(snap: TransformSnap) {
    if (this.disposed) return
    this.runtime.setTransformSnap(snap)
  }

  /** 启用或禁用 3D Gizmo（例如切换到画框/画刷/只读模式时隐藏坐标轴） */
  setInteractive(enabled: boolean) {
    if (this.disposed) return
    this.runtime.setInteractive(enabled)
  }

  /** 截取当前 3D 视口画面（复用 ThreeRuntime 的按需渲染截图通道） */
  toBlob(type = 'image/png', quality?: number): Promise<Blob | null> {
    return this.runtime.toBlob(type, quality)
  }

  private createMountedBoxNode(dto: CustomObjectDTO): { object: THREE.Object3D; dispose: () => void } {
    const raw = (dto.params ?? {}) as Partial<LabelBoxFactoryParams>
    const color = typeof raw.color === 'number' ? raw.color : 0x4fc3f7
    const dashed = Boolean(raw.dashed)
    const outlinedBorders = raw.outlinedBorders ?? this.appearance.outlinedBorders
    const opacity = typeof raw.opacity === 'number' ? raw.opacity : this.appearance.opacity

    const group = new THREE.Group()
    group.name = dto.name

    const faces = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: Math.min(0.32, 0.06 + opacity * 0.12),
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    )
    faces.renderOrder = 5
    faces.visible = !outlinedBorders

    const edges = new THREE.LineSegments(createUnitEdgeGeometry(), createEdgeMaterial(color, dashed))
    if (dashed) edges.computeLineDistances()
    edges.renderOrder = 10

    group.add(faces, edges)

    const node: MountedBoxNode = { group, edges, faces, dashed }
    this.boxNodes.set(dto.id, node)

    return {
      object: group,
      dispose: () => {
        this.boxNodes.delete(dto.id)
        faces.geometry.dispose()
        ;(faces.material as THREE.Material).dispose()
        edges.geometry.dispose()
        ;(edges.material as THREE.Material).dispose()
      },
    }
  }

  private onContextLost = () => {
    // ThreeRuntime 已 preventDefault() 并暂停渲染，这里只通知上层状态条
    this.onContextChange?.('lost')
  }

  private onContextRestored = () => {
    if (this.currentCloud) this.setPointCloud(this.currentCloud)
    for (const v of this.boxVisuals.values()) v.styleSig = ''
    this.requestRender()
    this.onContextChange?.('restored')
  }

  private onResize = () => {
    if (this.disposed) return
    const w = this.container.clientWidth
    const h = this.container.clientHeight
    if (!w || !h) return
    this.runtime.resize(w, h)
  }

  private onDoubleClickFit = () => {
    this.resetView()
  }

  resize() {
    this.onResize()
  }

  requestRender() {
    if (this.disposed || this.runtime.contextLost) return
    this.runtime.render()
  }

  /**
   * 当前该用哪份颜色：
   *   语义模式有标签 → 语义色
   *   强度 / 高度模式 → 现算的色带（`core/geometry/colorize.ts`）
   *   其余 → PCD 自带颜色（没有就交给材质默认色）
   * 与正交视图共用 `cloudColorsFor`，保证两边对同一模式的取色一致。
   */
  private effectiveColors(cloud: PointCloud): Float32Array | undefined {
    if (this.appearance.pointColorBy === 'semantic' && cloud.labels?.length) {
      return labelsToColors(cloud.labels, semanticClassesOf(cloud))
    }
    const ramp = cloudColorsFor(cloud, this.appearance.pointColorBy)
    if (ramp) return ramp
    return cloud.colors
  }

  /** 加载/替换点云。用 BufferGeometry 一次性上传 GPU，避免逐点绘制 */
  setPointCloud(cloud: PointCloud) {
    if (this.cloudPoints) {
      this.overlayRoot.remove(this.cloudPoints)
      this.cloudPoints.geometry.dispose()
      ;(this.cloudPoints.material as THREE.Material).dispose()
    }
    this.currentCloud = cloud
    const rawColors = this.effectiveColors(cloud)
    let positions = cloud.positions
    let colors = rawColors

    const iso = this.appearance.isolateBounds
    if (this.appearance.hideGround || iso) {
      const mask = this.appearance.hideGround ? cachedGroundMask(cloud.positions) : null
      const isoR2 = iso ? iso.radius * iso.radius : Infinity
      const count = Math.floor(cloud.positions.length / 3)
      const keepIdx: number[] = []
      for (let i = 0; i < count; i++) {
        if (mask && mask[i] === 1) continue
        if (iso) {
          const dx = cloud.positions[i * 3] - iso.cx
          const dy = cloud.positions[i * 3 + 1] - iso.cy
          const dz = cloud.positions[i * 3 + 2] - iso.cz
          if (dx * dx + dy * dy + dz * dz > isoR2) continue
        }
        keepIdx.push(i)
      }
      const nextPos = new Float32Array(keepIdx.length * 3)
      const nextCol = rawColors ? new Float32Array(keepIdx.length * 3) : undefined
      for (let w = 0; w < keepIdx.length; w++) {
        const i = keepIdx[w]
        nextPos[w * 3] = cloud.positions[i * 3]
        nextPos[w * 3 + 1] = cloud.positions[i * 3 + 1]
        nextPos[w * 3 + 2] = cloud.positions[i * 3 + 2]
        if (nextCol && rawColors) {
          nextCol[w * 3] = rawColors[i * 3]
          nextCol[w * 3 + 1] = rawColors[i * 3 + 1]
          nextCol[w * 3 + 2] = rawColors[i * 3 + 2]
        }
      }
      positions = nextPos
      colors = nextCol
    }

    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    if (colors) geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))

    const mat: THREE.Material = this.appearance.edlEnabled
      ? new THREE.ShaderMaterial({
          uniforms: {
            uSize: { value: 2.6 },
            uBaseColor: { value: new THREE.Color(0xa9c2dd) },
            uHasVertexColor: { value: colors ? 1.0 : 0.0 },
          },
          vertexShader: `
            attribute vec3 color;
            varying vec3 vColor;
            varying float vDepth;
            uniform float uSize;
            uniform vec3 uBaseColor;
            uniform float uHasVertexColor;
            void main() {
              vColor = mix(uBaseColor, color, uHasVertexColor);
              vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
              vDepth = -mvPosition.z;
              gl_PointSize = clamp(uSize * (18.0 / max(1.0, vDepth)), 1.5, 6.5);
              gl_Position = projectionMatrix * mvPosition;
            }
          `,
          fragmentShader: `
            varying vec3 vColor;
            varying float vDepth;
            void main() {
              vec2 cxy = 2.0 * gl_PointCoord - 1.0;
              float r2 = dot(cxy, cxy);
              if (r2 > 1.0) discard;
              // EDL 风格球面法线 + 轮廓压暗，增强空间层次感
              float rim = 1.0 - 0.38 * r2;
              float depthFade = clamp(1.0 - vDepth / 180.0, 0.45, 1.0);
              gl_FragColor = vec4(vColor * rim * depthFade, 1.0);
            }
          `,
        })
      : new THREE.PointsMaterial({
          size: 0.12,
          color: colors ? 0xffffff : 0xa9c2dd,
          vertexColors: !!colors,
          sizeAttenuation: true,
        })

    this.cloudPoints = new THREE.Points(geo, mat)
    this.cloudPoints.userData.isCloud = true
    this.overlayRoot.add(this.cloudPoints)
    this.requestRender()
  }

  setAppearance(opts: AppearanceOptions) {
    const changed =
      opts.colorBy !== this.appearance.colorBy ||
      opts.opacity !== this.appearance.opacity ||
      opts.outlinedBorders !== this.appearance.outlinedBorders ||
      opts.showOrientation !== this.appearance.showOrientation
    const isoChanged =
      (opts.isolateBounds?.cx ?? null) !== (this.appearance.isolateBounds?.cx ?? null) ||
      (opts.isolateBounds?.cy ?? null) !== (this.appearance.isolateBounds?.cy ?? null) ||
      (opts.isolateBounds?.cz ?? null) !== (this.appearance.isolateBounds?.cz ?? null) ||
      (opts.isolateBounds?.radius ?? null) !== (this.appearance.isolateBounds?.radius ?? null)
    const pointCloudChanged =
      opts.pointColorBy !== this.appearance.pointColorBy ||
      !!opts.hideGround !== !!this.appearance.hideGround ||
      !!opts.edlEnabled !== !!this.appearance.edlEnabled ||
      isoChanged
    this.appearance = { ...opts }
    if (changed) {
      for (const v of this.boxVisuals.values()) v.styleSig = ''
    }
    if (pointCloudChanged && this.currentCloud) this.setPointCloud(this.currentCloud)
  }

  private makeLabelSprite(box: RenderBox, color: number): THREE.Sprite {
    const canvas = document.createElement('canvas')
    canvas.width = 256
    canvas.height = 64
    const ctx = canvas.getContext('2d')!
    const css = '#' + color.toString(16).padStart(6, '0')
    ctx.fillStyle = 'rgba(8,12,18,0.78)'
    ctx.fillRect(0, 0, 256, 64)
    ctx.fillStyle = css
    ctx.fillRect(0, 0, 4, 64)
    ctx.fillStyle = '#eef4fb'
    ctx.font = '500 28px system-ui, sans-serif'
    const reviewTag =
      box.review === 'pending'
        ? ` 待复核${box.confidence !== undefined ? ` ${box.confidence.toFixed(2)}` : ''}`
        : box.review === 'conflict'
          ? ' 冲突'
          : box.review === 'rejected'
            ? ' 已拒绝'
            : ''
    const tag = (box.visibility === 'predicted' ? ' 预测' : box.visibility === 'occluded' ? ' 遮挡' : '') + reviewTag
    ctx.fillText(`${box.label} #${box.id}${tag}`, 14, 42)
    const tex = new THREE.CanvasTexture(canvas)
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }))
    sprite.scale.set(5.6, 1.4, 1)
    sprite.renderOrder = 20
    return sprite
  }

  private paintLabelSprite(sprite: THREE.Sprite, box: RenderBox, color: number) {
    const tex = (sprite.material as THREE.SpriteMaterial).map as THREE.CanvasTexture
    const canvas = tex.image as HTMLCanvasElement
    const ctx = canvas.getContext('2d')!
    const css = '#' + color.toString(16).padStart(6, '0')
    ctx.clearRect(0, 0, 256, 64)
    ctx.fillStyle = 'rgba(8,12,18,0.78)'
    ctx.fillRect(0, 0, 256, 64)
    ctx.fillStyle = css
    ctx.fillRect(0, 0, 4, 64)
    ctx.fillStyle = '#eef4fb'
    ctx.font = '500 28px system-ui, sans-serif'
    const reviewTag =
      box.review === 'pending'
        ? ` 待复核${box.confidence !== undefined ? ` ${box.confidence.toFixed(2)}` : ''}`
        : box.review === 'conflict'
          ? ' 冲突'
          : box.review === 'rejected'
            ? ' 已拒绝'
            : ''
    const tag = (box.visibility === 'predicted' ? ' 预测' : box.visibility === 'occluded' ? ' 遮挡' : '') + reviewTag
    ctx.fillText(`${box.label} #${box.id}${tag}`, 14, 42)
    tex.needsUpdate = true
  }

  /** 用 8 角点生成世界坐标线框（用于悬停光晕） */
  private makeWorldEdges(box: RenderBox, color: number): THREE.LineSegments {
    const v = boxToVertices(box)
    const pts: number[] = []
    const p = (i: number) => [v[i * 4], v[i * 4 + 1], v[i * 4 + 2]]
    for (const [a, b] of EDGE_INDICES) pts.push(...p(a), ...p(b))
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3))
    const line = new THREE.LineSegments(
      geo,
      new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: 1,
        depthTest: false,
      }),
    )
    line.renderOrder = 10
    return line
  }

  /** 朝向短线：从框中心指向车头，长度随框长变化（独立在未缩放层绘制） */
  private makeOrientation(box: Box3D, color: number): THREE.Line {
    const half = box.scale.x / 2
    const geo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(box.position.x, box.position.y, box.position.z + box.scale.z / 2 + 0.02),
      new THREE.Vector3(
        box.position.x + Math.cos(box.yaw) * (half + 0.7),
        box.position.y + Math.sin(box.yaw) * (half + 0.7),
        box.position.z + box.scale.z / 2 + 0.02,
      ),
    ])
    const line = new THREE.Line(
      geo,
      new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
      }),
    )
    line.renderOrder = 11
    return line
  }

  private updateMountedBoxStyle(node: MountedBoxNode, color: number, dashed: boolean) {
    const faceMat = node.faces.material as THREE.MeshBasicMaterial
    faceMat.color.setHex(color)
    faceMat.opacity = Math.min(0.32, 0.06 + this.appearance.opacity * 0.12)
    node.faces.visible = !this.appearance.outlinedBorders

    if (node.dashed !== dashed) {
      ;(node.edges.material as THREE.Material).dispose()
      node.edges.material = createEdgeMaterial(color, dashed)
      if (dashed) node.edges.computeLineDistances()
      node.dashed = dashed
    } else {
      const edgeMat = node.edges.material as THREE.LineBasicMaterial | THREE.LineDashedMaterial
      edgeMat.color.setHex(color)
    }
  }

  /**
   * 同步所有框到 ThreeRuntime 场景（增量更新，签名不变直接跳过）。
   * - 位姿变更直接走 `runtime.applyTransform`，零几何重建；
   * - 多选时主选中用黄、次选中用白，同时驱动 ThreeRuntime 的 3D Gizmo 附着。
   */
  setBoxes(
    boxes: RenderBox[],
    selectedIds: ReadonlySet<string>,
    primaryId: string | null,
    colorOf: (box: Box3D) => number,
    lockedIds?: ReadonlySet<string>,
  ) {
    const seen = new Set<string>()
    let changed = false

    for (const box of boxes) {
      if (!Number.isFinite(box.position.x) || !Number.isFinite(box.scale.x)) continue
      seen.add(box.id)
      const primary = primaryId === box.id
      const selected = primary || selectedIds.has(box.id)
      const color = primary ? 0xffee58 : selected ? 0xffffff : colorOf(box)
      const dashed = isDashed(box)
      const transformSig = `${box.position.x}|${box.position.y}|${box.position.z}|${box.scale.x}|${box.scale.y}|${box.scale.z}|${box.yaw}`
      const styleSig = `${color}|${dashed ? 1 : 0}|${this.appearance.outlinedBorders ? 1 : 0}|${this.appearance.showOrientation ? 1 : 0}|${this.appearance.opacity}|${box.label}|${box.visibility ?? ''}|${box.review ?? ''}|${box.confidence ?? -1}`
      let vis = this.boxVisuals.get(box.id)

      if (!vis) {
        void this.runtime.addObject(
          boxToSceneObjectDto(box, {
            color,
            dashed,
            outlinedBorders: this.appearance.outlinedBorders,
            opacity: this.appearance.opacity,
          }),
        )
        const label = this.makeLabelSprite(box, color)
        const orientation = this.makeOrientation(box, color)
        const labelKey = `${box.label}#${box.id}|${box.review ?? ''}|${box.confidence ?? ''}|${box.visibility ?? ''}`
        vis = { label, orientation, transformSig, styleSig, labelText: labelKey, color }
        this.boxVisuals.set(box.id, vis)
        this.boxMetaLayer.add(label, orientation)
        changed = true
      } else {
        if (vis.transformSig !== transformSig) {
          this.runtime.applyTransform(box.id, boxToTransform(box))
          vis.orientation.geometry.dispose()
          const nextOrient = this.makeOrientation(box, color)
          vis.orientation.geometry = nextOrient.geometry
          ;(vis.orientation.material as THREE.Material).dispose()
          vis.orientation.material = nextOrient.material
          vis.transformSig = transformSig
          changed = true
        }
        if (vis.styleSig !== styleSig) {
          const node = this.boxNodes.get(box.id)
          if (node) this.updateMountedBoxStyle(node, color, dashed)
          ;(vis.orientation.material as THREE.LineBasicMaterial).color.setHex(color)
          const text = `${box.label}#${box.id}|${box.review ?? ''}|${box.confidence ?? ''}|${box.visibility ?? ''}`
          if (vis.labelText !== text || vis.color !== color) {
            this.paintLabelSprite(vis.label, box, color)
            vis.labelText = text
            vis.color = color
          }
          vis.styleSig = styleSig
          changed = true
        }
      }

      const zTop = box.position.z + box.scale.z / 2 + Math.max(0.9, box.scale.z * 0.35)
      vis.label.position.set(box.position.x, box.position.y, zTop)
      vis.orientation.visible = this.appearance.showOrientation
    }

    for (const [id, vis] of this.boxVisuals) {
      if (seen.has(id)) continue
      this.runtime.removeObject(id)
      this.boxMetaLayer.remove(vis.label, vis.orientation)
      const labMat = vis.label.material as THREE.SpriteMaterial
      labMat.map?.dispose()
      labMat.dispose()
      vis.orientation.geometry.dispose()
      ;(vis.orientation.material as THREE.Material).dispose()
      this.boxVisuals.delete(id)
      changed = true
    }

    // 同步可编辑的选中框到 ThreeRuntime Gizmo（排除复核预览框与锁定框）
    const editableSelected: string[] = []
    for (const id of selectedIds) {
      if (!seen.has(id)) continue
      if (id.startsWith('review:')) continue
      if (lockedIds?.has(id)) continue
      editableSelected.push(id)
    }
    const nextSelSig = editableSelected.join('|')
    if (nextSelSig !== this.lastSelectionSig) {
      this.lastSelectionSig = nextSelSig
      if (editableSelected.length) this.runtime.select(editableSelected)
      else this.runtime.clearSelection()
      changed = true
    }

    if (changed) this.requestRender()
  }

  /**
   * 悬停高亮：在框外面套一圈更亮的线框。
   * 放在独立层里，只有悬停目标变了才重建一条 12 段的线。
   */
  setHover(box: Box3D | null) {
    if (!box) {
      this.clearHover()
      return
    }
    const sig = [
      box.id,
      box.position.x,
      box.position.y,
      box.position.z,
      box.scale.x,
      box.scale.y,
      box.scale.z,
      box.yaw,
    ].join('|')
    if (this.hoverVisual?.sig === sig) return
    this.clearHover()

    const halo: Box3D = {
      ...box,
      scale: {
        x: box.scale.x * 1.06 + 0.08,
        y: box.scale.y * 1.06 + 0.08,
        z: box.scale.z * 1.06 + 0.08,
      },
    }
    const obj = this.makeWorldEdges(halo, 0x9fe8ff)
    obj.renderOrder = 12
    const mat = obj.material as THREE.LineBasicMaterial
    mat.opacity = 0.95
    this.overlayRoot.add(obj)
    this.hoverVisual = { sig, obj }
    this.requestRender()
  }

  private clearHover() {
    if (!this.hoverVisual) return
    this.overlayRoot.remove(this.hoverVisual.obj)
    this.hoverVisual.obj.geometry.dispose()
    ;(this.hoverVisual.obj.material as THREE.Material).dispose()
    this.hoverVisual = undefined
    this.requestRender()
  }

  /**
   * 轨迹叠加：整条路径细线 + 已走过段亮线 + 采样点。
   */
  setTrajectories(tracks: Trajectory[], currentFrame: number, selectedId: string | null) {
    if (tracks === this.lastTracks && currentFrame === this.lastTrackFrame && selectedId === this.lastTrackSelected)
      return
    this.lastTracks = tracks
    this.lastTrackFrame = currentFrame
    this.lastTrackSelected = selectedId

    if (this.trajLayer) {
      this.overlayRoot.remove(this.trajLayer)
      this.trajLayer.traverse((o) => {
        const anyObj = o as THREE.Line | THREE.Points
        anyObj.geometry?.dispose?.()
        const mat = anyObj.material as THREE.Material | THREE.Material[] | undefined
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
        else mat?.dispose?.()
      })
      this.trajLayer = undefined
    }
    if (!tracks.length) {
      this.requestRender()
      return
    }

    const group = new THREE.Group()
    group.userData.isTrajectoryLayer = true

    for (const tr of tracks) {
      const color = colorOfTrack(tr.id)
      const selected = selectedId === tr.id
      const allPts = tr.points.map((p) => new THREE.Vector3(p.x, p.y, p.z))

      group.add(
        new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(allPts),
          new THREE.LineBasicMaterial({ color, transparent: true, opacity: selected ? 0.95 : 0.55, depthTest: false }),
        ),
      )

      const passed = tr.points.filter((p) => p.frame <= currentFrame)
      if (passed.length >= 2) {
        group.add(
          new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(passed.map((p) => new THREE.Vector3(p.x, p.y, p.z))),
            new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95, depthTest: false }),
          ),
        )
      }

      const dots = new THREE.Points(
        new THREE.BufferGeometry().setFromPoints(allPts),
        new THREE.PointsMaterial({ color, size: 0.32, transparent: true, opacity: 0.9, depthTest: false }),
      )
      group.add(dots)

      const now = tr.points.find((p) => p.frame === currentFrame)
      if (now) {
        group.add(
          new THREE.Points(
            new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(now.x, now.y, now.z)]),
            new THREE.PointsMaterial({ color: 0xffffff, size: 0.75, depthTest: false }),
          ),
        )
      }
    }

    this.trajLayer = group
    this.overlayRoot.add(group)
    this.requestRender()
  }

  private occSig = ''
  private occObject?: THREE.InstancedMesh | THREE.Points

  setOccupancyLayer(layer: OccupancyLayerData | null, opts: OccupancyLayerOptions = {}) {
    const sig = layer
      ? `${layer.occupied.length}|${hashUint32(layer.occupied)}|${hashUint32(layer.labels)}|${opts.slice?.join(',') ?? ''}|${layer.size.x}x${layer.size.y}x${layer.size.z}|${layer.classIds.join(',')}`
      : 'null'
    if (sig === this.occSig) return
    this.occSig = sig

    if (this.occObject) {
      this.overlayRoot.remove(this.occObject)
      this.occObject.geometry.dispose()
      const mat = this.occObject.material as THREE.Material | THREE.Material[]
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
      else mat.dispose()
      this.occObject = undefined
    }
    if (!layer || !layer.occupied.length) {
      this.requestRender()
      return
    }

    const { resolution: res, origin, size } = layer
    const slice = opts.slice ?? null
    const nx = size.x
    const ny = size.y
    const colorOf = opts.colorOf ?? (() => 0x8fa3c8)

    const items: Array<{ x: number; y: number; z: number; color: number }> = []
    for (let k = 0; k < layer.occupied.length; k++) {
      const i = layer.occupied[k]
      const iz = Math.floor(i / (nx * ny))
      const rem = i - iz * nx * ny
      const iy = Math.floor(rem / nx)
      const ix = rem - iy * nx
      const z = origin.z + (iz + 0.5) * res
      if (slice && (z < slice[0] || z > slice[1])) continue
      const classId = layer.classIds[layer.labels[k]] ?? ''
      items.push({
        x: origin.x + (ix + 0.5) * res,
        y: origin.y + (iy + 0.5) * res,
        z,
        color: colorOf(classId, layer.labels[k]),
      })
    }
    if (!items.length) {
      this.requestRender()
      return
    }

    if (items.length > 60_000) {
      const pos = new Float32Array(items.length * 3)
      const col = new Float32Array(items.length * 3)
      const c = new THREE.Color()
      for (let i = 0; i < items.length; i++) {
        pos[i * 3] = items[i].x
        pos[i * 3 + 1] = items[i].y
        pos[i * 3 + 2] = items[i].z
        c.setHex(items[i].color)
        col[i * 3] = c.r
        col[i * 3 + 1] = c.g
        col[i * 3 + 2] = c.b
      }
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3))
      const points = new THREE.Points(
        geo,
        new THREE.PointsMaterial({
          size: res * 0.8,
          vertexColors: true,
          sizeAttenuation: true,
          transparent: true,
          opacity: 0.9,
        }),
      )
      points.renderOrder = 3
      this.occObject = points
      this.overlayRoot.add(points)
      this.requestRender()
      return
    }

    const geo = new THREE.BoxGeometry(res * 0.94, res * 0.94, res * 0.94)
    const material = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
    })
    const mesh = new THREE.InstancedMesh(geo, material, items.length)
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    const color = new THREE.Color()
    for (let i = 0; i < items.length; i++) {
      tmpMatrix.makeTranslation(items[i].x, items[i].y, items[i].z)
      mesh.setMatrixAt(i, tmpMatrix)
      color.setHex(items[i].color)
      mesh.setColorAt(i, color)
    }
    mesh.instanceMatrix.needsUpdate = true
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
    mesh.renderOrder = 3
    mesh.frustumCulled = false
    this.occObject = mesh
    this.overlayRoot.add(mesh)
    this.requestRender()
  }

  private flowSig = ''
  private flowObject?: THREE.LineSegments

  setFlowLayer(segments: Float32Array | null) {
    const sig = segments ? `${segments.length}|${hashFloat32(segments)}` : 'null'
    if (sig === this.flowSig) return
    this.flowSig = sig
    if (this.flowObject) {
      this.overlayRoot.remove(this.flowObject)
      this.flowObject.geometry.dispose()
      ;(this.flowObject.material as THREE.Material).dispose()
      this.flowObject = undefined
    }
    if (!segments || segments.length < 6) {
      this.requestRender()
      return
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(segments, 3))
    const line = new THREE.LineSegments(
      geo,
      new THREE.LineBasicMaterial({
        color: 0x5ad1ff,
        transparent: true,
        opacity: 0.8,
        depthTest: false,
      }),
    )
    line.renderOrder = 5
    line.frustumCulled = false
    this.flowObject = line
    this.overlayRoot.add(line)
    this.requestRender()
  }

  /** 读取当前 3D 相机位姿，供上层「记录当前视角」使用 */
  getCameraPose(): CameraPose {
    const p = this.runtime.camera.position
    const t = this.orbitControls?.target ?? tmpVec.set(0, 0, 0)
    return {
      position: { x: p.x, y: p.y, z: p.z },
      target: { x: t.x, y: t.y, z: t.z },
      roll: this.cameraRoll,
    }
  }

  /** 应用一个相机位姿。roll 通过绕视线方向旋转 camera.up 实现 */
  applyCameraPose(pose: CameraPose) {
    const pos = new THREE.Vector3(pose.position.x, pose.position.y, pose.position.z)
    const target = new THREE.Vector3(pose.target.x, pose.target.y, pose.target.z)
    const dir = new THREE.Vector3().subVectors(target, pos)
    if (dir.lengthSq() < 1e-8) dir.set(0, -1, 0)
    dir.normalize()

    const baseUp = Math.abs(dir.z) > 0.98 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1)
    const rolledUp = baseUp
      .clone()
      .applyQuaternion(new THREE.Quaternion().setFromAxisAngle(dir, pose.roll || 0))
      .normalize()

    this.runtime.camera.up.copy(rolledUp)
    this.runtime.camera.position.copy(pos)
    this.orbitControls?.target.copy(target)
    this.cameraRoll = pose.roll || 0
    this.orbitControls?.update()
    this.requestRender()
  }

  /** 在 3D 视口画出运镜关键帧：连线 + 小球 + 注视方向短线 */
  setCameraTrajectory(traj: CameraTrajectory | null, activeIndex = -1) {
    if (this.cameraTrajLayer) {
      this.overlayRoot.remove(this.cameraTrajLayer)
      this.cameraTrajLayer.traverse((o) => {
        const line = o as THREE.Line
        line.geometry?.dispose?.()
        const mat = line.material as THREE.Material | undefined
        mat?.dispose?.()
      })
      this.cameraTrajLayer = undefined
    }
    if (!traj || !traj.frames.length) {
      this.requestRender()
      return
    }

    const group = new THREE.Group()
    group.userData.isCameraTrajectoryLayer = true
    const positions = traj.frames.map((k) => new THREE.Vector3(k.pose.position.x, k.pose.position.y, k.pose.position.z))

    if (positions.length > 1) {
      group.add(
        new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(positions),
          new THREE.LineBasicMaterial({ color: 0xffca28, transparent: true, opacity: 0.75, depthTest: false }),
        ),
      )
    }

    traj.frames.forEach((kf, i) => {
      const active = i === activeIndex
      const dot = new THREE.Mesh(
        new THREE.SphereGeometry(active ? 0.9 : 0.55, 12, 10),
        new THREE.MeshBasicMaterial({ color: active ? 0x00e5ff : 0xffca28, depthTest: false }),
      )
      dot.position.copy(positions[i])
      group.add(dot)

      const target = new THREE.Vector3(kf.pose.target.x, kf.pose.target.y, kf.pose.target.z)
      if (target.distanceToSquared(positions[i]) > 1e-6) {
        const gaze = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([positions[i], target]),
          new THREE.LineDashedMaterial({
            color: active ? 0x00e5ff : 0xffca28,
            dashSize: 1.2,
            gapSize: 0.8,
            transparent: true,
            opacity: 0.4,
            depthTest: false,
          }),
        )
        gaze.computeLineDistances()
        group.add(gaze)
      }
    })

    this.cameraTrajLayer = group
    this.overlayRoot.add(group)
    this.requestRender()
  }

  /** 水印挂在相机下，canvas.captureStream 会把它一起录进视频 */
  setWatermark(enabled: boolean) {
    if (!enabled) {
      if (this.watermarkSprite) {
        this.runtime.camera.remove(this.watermarkSprite)
        const mat = this.watermarkSprite.material as THREE.SpriteMaterial
        mat.map?.dispose()
        mat.dispose()
        this.watermarkSprite = undefined
        this.requestRender()
      }
      return
    }
    if (this.watermarkSprite) return
    const canvas = document.createElement('canvas')
    canvas.width = 512
    canvas.height = 96
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = 'rgba(0,0,0,0.55)'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.fillStyle = '#e6ecf5'
    ctx.font = 'bold 34px sans-serif'
    ctx.fillText('Point Cloud Label Studio', 18, 62)
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: new THREE.CanvasTexture(canvas),
        transparent: true,
        depthTest: false,
        depthWrite: false,
      }),
    )
    sprite.position.set(0.58, -0.4, -1)
    sprite.scale.set(0.46, 0.086, 1)
    sprite.renderOrder = 999
    this.runtime.camera.add(sprite)
    this.watermarkSprite = sprite
    this.requestRender()
  }

  /** 暴露底层 canvas，供上层绑定交互事件与 MediaRecorder 录屏 */
  renderLoopElement(): HTMLCanvasElement {
    return this.canvas
  }

  /**
   * 射线拾取：把射线变换到框的局部坐标系，与 AABB 求交。
   * 比拿 12 条边做 raycast 更稳，也更快（框多时优势明显）。
   */
  pickBox(clientX: number, clientY: number, boxes: Box3D[]): string | null {
    const rect = this.canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return null
    pickNdc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    )
    pickRaycaster.setFromCamera(pickNdc, this.runtime.camera)

    let best: { id: string; dist: number } | null = null
    for (const box of boxes) {
      tmpQuat.setFromAxisAngle(pickZAxis, box.yaw)
      pickPos.set(box.position.x, box.position.y, box.position.z)
      tmpMatrix.compose(pickPos, tmpQuat, pickUnitScale).invert()
      pickLocalRay.copy(pickRaycaster.ray).applyMatrix4(tmpMatrix)
      pickHalf.set(box.scale.x / 2, box.scale.y / 2, box.scale.z / 2)
      pickNegHalf.copy(pickHalf).negate()
      pickBox3.set(pickNegHalf, pickHalf)
      const hit = pickLocalRay.intersectBox(pickBox3, tmpVec)
      if (!hit) continue
      const dist = pickLocalRay.origin.distanceTo(hit)
      if (!best || dist < best.dist) best = { id: box.id, dist }
    }
    return best?.id ?? null
  }

  /** 正交视图 / 工具条的缩放与复位 */
  zoom(factor: number) {
    const target = this.orbitControls?.target ?? new THREE.Vector3(0, 0, 0)
    const dir = new THREE.Vector3().subVectors(this.runtime.camera.position, target)
    const len = Math.max(1.5, dir.length() * factor)
    dir.setLength(len)
    this.runtime.camera.position.copy(target).add(dir)
    this.orbitControls?.update()
    this.requestRender()
  }

  resetView() {
    this.orbitControls?.target.set(0, 0, 0)
    this.runtime.camera.up.set(0, 0, 1)
    this.runtime.camera.position.set(30, -40, 30)
    this.cameraRoll = 0
    this.orbitControls?.update()
    this.requestRender()
  }

  /**
   * 根据点云范围自动把相机聚焦到数据上（统计 xy 5%~95% 分位）。
   */
  focusOnCloud(cloud: PointCloud) {
    const xs: number[] = []
    const ys: number[] = []
    const step = Math.max(1, Math.floor(cloud.count / 5000))
    for (let i = 0; i < cloud.count; i += step) {
      xs.push(cloud.positions[i * 3])
      ys.push(cloud.positions[i * 3 + 1])
    }
    xs.sort((a, b) => a - b)
    ys.sort((a, b) => a - b)
    const q = (arr: number[], r: number) => arr[Math.floor(arr.length * r)] ?? 0
    const cx = (q(xs, 0.05) + q(xs, 0.95)) / 2
    const cy = (q(ys, 0.05) + q(ys, 0.95)) / 2
    const span = Math.max(q(xs, 0.95) - q(xs, 0.05), q(ys, 0.95) - q(ys, 0.05), 20)

    this.applyCameraPose({
      position: { x: cx + span * 0.45, y: cy - span * 0.55, z: span * 0.5 },
      target: { x: cx, y: cy, z: 0 },
      roll: 0,
    })
  }

  /** 兼容旧调用签名；ThreeRuntime 内置统一 FrameLoop 按需渲染，无需外部常驻 rAF */
  render() {
    // no-op: ThreeRuntime owns the unified on-demand FrameLoop
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    window.removeEventListener('resize', this.onResize)
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored)
    this.canvas.removeEventListener('dblclick', this.onDoubleClickFit)
    for (const off of this.unsubscribers) off()
    this.unsubscribers.length = 0

    this.setWatermark(false)
    this.setCameraTrajectory(null)
    this.setTrajectories([], 0, null)
    this.clearHover()
    this.setOccupancyLayer(null)
    this.setFlowLayer(null)
    for (const vis of this.boxVisuals.values()) {
      const labMat = vis.label.material as THREE.SpriteMaterial
      labMat.map?.dispose()
      labMat.dispose()
      vis.orientation.geometry.dispose()
      ;(vis.orientation.material as THREE.Material).dispose()
    }
    this.boxVisuals.clear()
    this.boxMetaLayer.clear()
    if (this.cloudPoints) {
      this.cloudPoints.geometry.dispose()
      const mat = this.cloudPoints.material as THREE.Material | THREE.Material[]
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
      else mat.dispose()
    }
    this.gridHelper.geometry.dispose()
    ;(this.gridHelper.material as THREE.Material).dispose()
    this.axesHelper.geometry.dispose()
    ;(this.axesHelper.material as THREE.Material).dispose()
    this.runtime.scene.remove(this.overlayRoot)

    this.runtime.flushDisposers()
    this.boxNodes.clear()
    this.orbitControls = null
    this.canvas.remove()
  }
}

/** 轨迹配色：按 id 稳定哈希，同类不同目标也能分清 */
function colorOfTrack(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
  const palette = [0x4fc3f7, 0xff7043, 0x66bb6a, 0xab47bc, 0xffca28, 0x26c6da, 0xff4081, 0x8bc34a]
  return palette[Math.abs(h) % palette.length]
}

/** 内容哈希：ROI 改一格但数量不变时，靠它让签名失效 */
function hashUint32(arr: ArrayLike<number>): number {
  let h = 0x811c9dc5
  for (let i = 0; i < arr.length; i++) {
    h ^= arr[i]
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

function hashFloat32(arr: Float32Array): number {
  let h = 0x811c9dc5
  for (let i = 0; i < arr.length; i++) {
    h ^= Math.round(arr[i] * 100) | 0
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

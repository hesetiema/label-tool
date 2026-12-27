<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { defineSceneEditor, type SceneEditorElement } from '@scenio/scene-editor/element'
import {
  ThreeRuntime,
  createAnnotationPlugin,
  createClippingPlugin,
  createMeasurePlugin,
  createSelectionHighlightPlugin,
  type AnnotationPlugin,
  type ClippingPlugin,
  type MeasurePlugin,
  type ProjectedAnnotation,
} from '@scenio/scene-editor/three'
import { projectBoxToCamera, type CameraCalibration } from '@label-platform/pointcloud-io'
import { resolveShortcutAction } from '../interaction/shortcutManager'
import {
  TRACK_OBB_FACTORY,
  create4DSceneDocument,
  executeCopilotGroundSnapTransaction,
  syncFrameBoxesToScene,
  transformToTrackKeyframeOp,
} from '../bridge/sceneBridge'
import {
  FourDOverlayManager,
  createTrackObbFactory,
  type OverlayVisibilityToggles,
} from '../bridge/threeOverlays'
import { usePlatformStore } from '../state/usePlatformStore'

if (typeof window !== 'undefined') {
  defineSceneEditor()
}

const store = usePlatformStore()
const editorRef = ref<SceneEditorElement | null>(null)
const camCanvasRef = ref<HTMLCanvasElement | null>(null)

const transformMode = ref<'translate' | 'rotate' | 'scale'>('translate')
const transformSpace = ref<'world' | 'local'>('local')
const snapEnabled = ref(false)
const showCameraPip = ref(true)
const sectionEnabled = ref(false)
const sectionZ = ref(2.4)
const measureActive = ref(false)
const measureSummary = ref('')

const toggles = reactive<OverlayVisibilityToggles>({
  showPointCloud: true,
  showTrajectories: true,
  showStaticMap: true,
  showOccupancy: false,
  showSceneFlow: true,
  pointColorMode: 'height',
})

const projectedPins = ref<ProjectedAnnotation[]>([])
let overlayMgr: FourDOverlayManager | null = null
let clippingPlugin: ClippingPlugin | null = null
let measurePlugin: MeasurePlugin | null = null
let annotationPlugin: AnnotationPlugin | null = null
let mountedClipId = ''
let editorReady = false

const activeCameraUri = computed(() => store.state.workspace?.frameRef.cameraUri ?? '')

function applyGizmoMode(mode: 'translate' | 'rotate' | 'scale') {
  transformMode.value = mode
  const el = editorRef.value
  if (!el || !editorReady) return
  el.setTransformMode(mode)
  // Autonomous driving 3D bounding boxes rotate strictly around Z-up yaw axis
  if (mode === 'rotate') {
    el.setTransformAxes({ x: false, y: false, z: true })
  } else {
    el.setTransformAxes({ x: true, y: true, z: true })
  }
}

function toggleTransformSpace() {
  transformSpace.value = transformSpace.value === 'local' ? 'world' : 'local'
  editorRef.value?.setTransformSpace(transformSpace.value)
}

function toggleSnap() {
  snapEnabled.value = !snapEnabled.value
  editorRef.value?.setTransformSnap(
    snapEnabled.value
      ? { translation: 0.25, rotation: (5 * Math.PI) / 180, scale: 0.1 }
      : null,
  )
}

function updateSectionPlane() {
  if (!clippingPlugin) return
  if (!sectionEnabled.value) {
    clippingPlugin.clear()
    return
  }
  clippingPlugin.setAxisPlane('z', sectionZ.value, true)
  clippingPlugin.setEnabled(true)
}

function toggleQuickSpanMeasure() {
  if (!measurePlugin) return
  measureActive.value = !measureActive.value
  measurePlugin.clear()
  if (!measureActive.value) {
    measureSummary.value = ''
    return
  }
  const boxes = store.frameBoxes.value
  if (boxes.length >= 2) {
    const rec = measurePlugin.addDistance(
      boxes[0].center,
      boxes[1].center,
      `${boxes[0].trackId} ↔ ${boxes[1].trackId}`,
    )
    measureSummary.value = `${boxes[0].trackId} ↔ ${boxes[1].trackId}: ${rec.distance.toFixed(2)} m`
  } else if (boxes.length === 1) {
    const egoPos = store.state.workspace?.frameRef.egoPoseWorld.position ?? [0, 0, 0]
    const rec = measurePlugin.addDistance(egoPos, boxes[0].center, `Ego ↔ ${boxes[0].trackId}`)
    measureSummary.value = `自车 ↔ ${boxes[0].trackId}: ${rec.distance.toFixed(2)} m`
  } else {
    measureSummary.value = '当前帧无目标可测距'
  }
}

async function runAiCopilotSnap() {
  const el = editorRef.value
  const ws = store.state.workspace
  if (!el || !editorReady || !ws) return
  const toolExecutor = el.createToolExecutor()
  const res = await executeCopilotGroundSnapTransaction({
    toolExecutor,
    boxes: store.frameBoxes.value,
    targetIds: store.state.selectedTrackIds,
  })
  if (!res.ok) {
    store.notify(`AI Copilot 事务已回滚: ${res.error}`, 'error')
    return
  }
  if (res.updatedBoxes.length === 0) {
    store.notify('当前无可对齐目标', 'info')
    return
  }
  const ops = res.updatedBoxes.map((u) =>
    transformToTrackKeyframeOp({
      trackId: u.trackId,
      transform: u.transform,
      timestampMs: ws.frameRef.timestampMs,
      existingBox: store.frameBoxes.value.find((b) => b.trackId === u.trackId),
    }),
  )
  await store.commitOps(ops, {
    message: `SceneToolExecutor 事务贴地与航向规整 (${ops.length} 框)`,
  })
}

function resetCamera() {
  const el = editorRef.value
  const ws = store.state.workspace
  if (!el || !editorReady || !ws) return
  const egoX = ws.frameRef.egoPoseWorld.position[0]
  const current = el.getViewState()
  el.setViewState({
    ...current,
    camera: {
      position: [egoX - 14, -17, 14.5],
      target: [egoX + 14, 0, 1.0],
      fov: 52,
    },
  })
}

function refreshIssuePins() {
  if (!annotationPlugin || !editorReady) return
  annotationPlugin.clear()
  for (const iss of store.openIssues.value) {
    if (!iss.worldAnchor) continue
    annotationPlugin.add({
      id: iss.issueId,
      position: iss.worldAnchor,
      title: iss.ruleCode,
      body: iss.targetRef.id,
      color: iss.severity === 'blocker' ? 0xf43f5e : 0xf59e0b,
    })
  }
  projectedPins.value = annotationPlugin.getProjected().filter((p) => p.inFront)
}

function jumpToIssuePin(issueId: string) {
  const iss = store.openIssues.value.find((i) => i.issueId === issueId)
  if (!iss || !store.state.workspace) return
  const frameIdx = store.state.workspace.clip.timeline.findIndex(
    (f) => Math.abs(f.timestampMs - iss.timestampMs) <= 260,
  )
  if (frameIdx >= 0 && frameIdx !== store.state.frameIdx) {
    void store.setFrame(frameIdx)
  }
  if (iss.targetRef.domain === 'track') {
    editorRef.value?.select([iss.targetRef.id])
    store.setSelectedTracks([iss.targetRef.id])
  }
}

function drawCameraProjectionOverlay() {
  const canvas = camCanvasRef.value
  const ws = store.state.workspace
  if (!canvas || !ws || !showCameraPip.value) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const camSpec = Object.values(ws.clip.sensors).find((s) => s.modality === 'camera')
  const calib: CameraCalibration = {
    calibId: ws.clip.calibId,
    extrinsic: camSpec?.extrinsic ?? [
      0.0068, -0.9999, -0.008, 0.012,
      -0.014, 0.0079, -0.9998, -0.072,
      0.9998, 0.0069, -0.0139, -0.26,
      0, 0, 0, 1,
    ],
    intrinsic: camSpec?.intrinsic ?? [1045.2, 0, 960, 0, 1045.2, 540, 0, 0, 1],
    distortion: camSpec?.distortion,
  }

  const w = canvas.width
  const h = canvas.height
  ctx.clearRect(0, 0, w, h)

  if (!activeCameraUri.value) {
    // Stylized synthetic camera horizon HUD when clip has no image file
    const grad = ctx.createLinearGradient(0, 0, 0, h)
    grad.addColorStop(0, '#0f172a')
    grad.addColorStop(0.52, '#1e293b')
    grad.addColorStop(0.53, '#0b1320')
    grad.addColorStop(1, '#111827')
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, w, h)
  }

  const imgW = camSpec?.imageWidth ?? 1920
  const imgH = camSpec?.imageHeight ?? 1080
  const sx = w / imgW
  const sy = h / imgH
  const edges: [number, number][] = [
    [0, 1], [1, 2], [2, 3], [3, 0],
    [4, 5], [5, 6], [6, 7], [7, 4],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ]

  for (const box of store.frameBoxes.value) {
    const proj = projectBoxToCamera(
      {
        id: box.trackId,
        category: box.category,
        center: box.center,
        size: box.size,
        yaw: box.yaw,
      },
      calib,
    )
    if (!proj) continue
    const color = ws.ontology.categories[box.category]?.colorHex ?? '#38bdf8'
    ctx.strokeStyle = store.issueTrackIds.value.has(box.trackId) ? '#fb7185' : color
    ctx.lineWidth = store.state.selectedTrackIds.includes(box.trackId) ? 2.2 : 1.3
    ctx.beginPath()
    for (const [a, b] of edges) {
      const pa = proj.corners[a]
      const pb = proj.corners[b]
      ctx.moveTo(pa.u * sx, pa.v * sy)
      ctx.lineTo(pb.u * sx, pb.v * sy)
    }
    ctx.stroke()
  }
}

async function syncAllSceneLayers() {
  const el = editorRef.value
  const ws = store.state.workspace
  if (!el || !editorReady || !ws) return

  if (mountedClipId !== ws.clip.clipId) {
    mountedClipId = ws.clip.clipId
    const doc = create4DSceneDocument({
      clipId: ws.clip.clipId,
      boxes: store.frameBoxes.value,
      ontology: ws.ontology,
      issueTrackIds: store.issueTrackIds.value,
    })
    await el.loadDocument(doc)
    applyGizmoMode(transformMode.value)
  } else {
    await syncFrameBoxesToScene({
      target: el,
      boxes: store.frameBoxes.value,
      ontology: ws.ontology,
      issueTrackIds: store.issueTrackIds.value,
    })
  }

  if (overlayMgr) {
    overlayMgr.setVisibility(toggles)
    overlayMgr.updatePointCloud(
      store.state.pointCloud,
      toggles.pointColorMode,
      store.frameBoxes.value.map((b) => ({
        id: b.trackId,
        category: b.category,
        center: b.center,
        size: b.size,
        yaw: b.yaw,
      })),
    )
    overlayMgr.updateTrajectories(
      store.trajectories.value,
      ws.ontology,
      store.state.selectedTrackIds,
    )
    overlayMgr.updateStaticMap(
      ws.snapshot.world.staticEnv.lanes,
      ws.snapshot.world.staticEnv.trafficSignals,
      ws.frameRef.timestampMs,
    )
    overlayMgr.updateDerivedOccupancy(
      ws.derived.occupancy.voxels,
      0.55,
      ws.ontology,
    )
    overlayMgr.updateDerivedSceneFlow(ws.derived.sceneFlow)
  }

  refreshIssuePins()
  drawCameraProjectionOverlay()
}

function handleKeyDown(e: KeyboardEvent) {
  const tag = (e.target as HTMLElement | null)?.tagName
  const action = resolveShortcutAction(
    {
      key: e.key,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
    },
    {
      mode: store.state.userRole === 'qa_reviewer' ? 'qc' : 'annotate',
      hasSelection: Boolean(store.selectedPrimaryBox.value),
      rejectPickerOpen: Boolean(store.state.rejectPickerTrackId),
      helpOpen: store.state.showShortcutHelp,
      isTypingInInput: tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT',
    },
  )

  if (action.type === 'NONE') return
  e.preventDefault()

  switch (action.type) {
    case 'TOGGLE_HELP':
      store.state.showShortcutHelp = !store.state.showShortcutHelp
      break
    case 'CLOSE_MODAL':
      store.state.rejectPickerTrackId = null
      store.state.showShortcutHelp = false
      break
    case 'FRAME_PREV':
      void store.setFrame(store.state.frameIdx - 1)
      break
    case 'FRAME_NEXT':
      void store.setFrame(store.state.frameIdx + 1)
      break
    case 'TOGGLE_PLAY':
      store.togglePlayback()
      break
    case 'UNDO':
      store.undoLocal()
      break
    case 'REDO':
      store.redoLocal()
      break
    case 'TRIAGE_ACCEPT_NEXT':
      store.acceptAndNextPrelabel()
      break
    case 'ENTER_EDIT_MODE':
      applyGizmoMode('translate')
      break
    case 'OPEN_REJECT_PICKER':
      store.openRejectPicker()
      break
    case 'PICK_REJECT_REASON':
      if (store.state.rejectPickerTrackId) {
        store.rejectPrelabelWithReason(store.state.rejectPickerTrackId, action.reasonCode)
      }
      break
    case 'SET_GIZMO':
      applyGizmoMode(action.mode)
      break
    case 'SET_CATEGORY_INDEX':
      store.setSelectedCategoryByIndex(action.index)
      break
    case 'PCA_FIT':
      void store.autoFitSelectedBox()
      break
    case 'PROPAGATE_4D':
      void store.propagateSelectedTrackForward()
      break
    case 'CLUSTER_BOX':
      void store.clusterCreateBoxAt()
      break
    case 'SUBMIT_AND_NEXT_FRAME':
      void store.submitFrameAndNext()
      break
    case 'QC_TOGGLE_DIFF':
      store.state.qcShowDiff = !store.state.qcShowDiff
      break
    case 'QC_NEXT_DIFF':
    case 'QC_PREV_DIFF': {
      const boxes = store.frameBoxes.value
      if (boxes.length === 0) break
      const cur = boxes.findIndex((b) => b.trackId === store.state.selectedTrackIds[0])
      const delta = action.type === 'QC_NEXT_DIFF' ? 1 : -1
      const next = boxes[((cur < 0 ? 0 : cur + delta) + boxes.length) % boxes.length]
      store.setSelectedTracks([next.trackId])
      editorRef.value?.select([next.trackId])
      break
    }
  }
}

onMounted(async () => {
  window.addEventListener('keydown', handleKeyDown)
  const el = editorRef.value
  if (!el) return

  await el.ready
  el.registerObjectFactory(TRACK_OBB_FACTORY, createTrackObbFactory())

  // Install @scenio/scene-editor built-in Three.js business plugins
  clippingPlugin = createClippingPlugin({ helperColor: 0x38bdf8, helperSize: 18 })
  measurePlugin = createMeasurePlugin({ color: 0xfde047, markerRadius: 0.14 })
  annotationPlugin = createAnnotationPlugin({ color: 0xf43f5e, pinRadius: 0.22 })
  el.use(clippingPlugin)
  el.use(measurePlugin)
  el.use(annotationPlugin)
  el.use(createSelectionHighlightPlugin({ color: 0x22d3ee }))

  if (el.runtime instanceof ThreeRuntime) {
    overlayMgr = new FourDOverlayManager(el.runtime)
  }

  // Direct CustomEvent listeners on <scene-editor> (SDK contract: bubbles === false)
  el.addEventListener('selection-change', (ev) => {
    store.setSelectedTracks(ev.detail.ids)
    drawCameraProjectionOverlay()
  })

  el.addEventListener('transform-commit', (ev) => {
    const ws = store.state.workspace
    if (!ws) return
    const op = transformToTrackKeyframeOp({
      trackId: ev.detail.id,
      transform: ev.detail.to,
      timestampMs: ws.frameRef.timestampMs,
      existingBox: store.frameBoxes.value.find((b) => b.trackId === ev.detail.id),
    })
    void store.commitOps([op], {
      message: `3D Gizmo 编辑轨迹关键帧 (${ev.detail.id} @ ${ws.frameRef.timestampMs}ms)`,
    })
  })

  el.addEventListener('batch-transform-commit', (ev) => {
    const ws = store.state.workspace
    if (!ws) return
    const ops = ev.detail.transforms.map((item) =>
      transformToTrackKeyframeOp({
        trackId: item.id,
        transform: item.to,
        timestampMs: ws.frameRef.timestampMs,
        existingBox: store.frameBoxes.value.find((b) => b.trackId === item.id),
      }),
    )
    void store.commitOps(ops, {
      message: `3D Gizmo 多选质心批量变换 (${ops.length} 轨迹)`,
    })
  })

  el.addEventListener('camera-change', () => {
    if (annotationPlugin) {
      projectedPins.value = annotationPlugin.getProjected().filter((p) => p.inFront)
    }
  })

  editorReady = true
  await syncAllSceneLayers()
})

function getOrientedBoxes() {
  return store.frameBoxes.value.map((b) => ({
    id: b.trackId,
    category: b.category,
    center: b.center,
    size: b.size,
    yaw: b.yaw,
  }))
}

watch(
  () => store.state.workspace,
  () => {
    void syncAllSceneLayers()
  },
)

watch(
  () => store.state.pointCloud,
  (cloud) => {
    overlayMgr?.updatePointCloud(cloud, toggles.pointColorMode, getOrientedBoxes())
  },
)

watch(
  () => toggles.pointColorMode,
  (mode) => {
    overlayMgr?.updatePointCloudUniforms(mode, getOrientedBoxes())
  },
)

watch(
  () => [
    toggles.showPointCloud,
    toggles.showTrajectories,
    toggles.showStaticMap,
    toggles.showOccupancy,
    toggles.showSceneFlow,
  ],
  () => {
    if (toggles.showOccupancy) {
      store.ensureFrameOccupancy()
    }
    overlayMgr?.setVisibility(toggles)
  },
)

watch(
  () => store.state.selectedTrackIds.join(','),
  () => {
    const ws = store.state.workspace
    if (ws && overlayMgr) {
      overlayMgr.updateTrajectories(
        store.trajectories.value,
        ws.ontology,
        store.state.selectedTrackIds,
      )
      if (toggles.pointColorMode === 'box_focus') {
        overlayMgr.updatePointCloudUniforms(toggles.pointColorMode, getOrientedBoxes())
      }
    }
    drawCameraProjectionOverlay()
  },
)

watch([sectionEnabled, sectionZ], () => {
  updateSectionPlane()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeyDown)
  overlayMgr?.dispose()
  overlayMgr = null
})
</script>

<template>
  <div class="viewport-shell">
    <!-- Top Floating 3D Authoring & Plugin Toolbar -->
    <div class="viewport-hud-top">
      <div class="hud-group">
        <span class="hud-label">Gizmo</span>
        <button
          :class="{ active: transformMode === 'translate' }"
          title="平移 (G)"
          @click="applyGizmoMode('translate')"
        >
          平移 G
        </button>
        <button
          :class="{ active: transformMode === 'rotate' }"
          title="航向角旋转 (R · 已锁 Z 轴)"
          @click="applyGizmoMode('rotate')"
        >
          航向 R
        </button>
        <button
          :class="{ active: transformMode === 'scale' }"
          title="尺寸缩放 (S)"
          @click="applyGizmoMode('scale')"
        >
          尺寸 S
        </button>
        <button @click="toggleTransformSpace">
          {{ transformSpace === 'local' ? '自身轴' : '世界轴' }}
        </button>
        <button :class="{ active: snapEnabled }" @click="toggleSnap">吸附</button>
      </div>

      <div class="hud-group">
        <span class="hud-label">叠加层</span>
        <button :class="{ active: toggles.showPointCloud }" @click="toggles.showPointCloud = !toggles.showPointCloud">
          点云
        </button>
        <button :class="{ active: toggles.showTrajectories }" @click="toggles.showTrajectories = !toggles.showTrajectories">
          4D轨迹
        </button>
        <button :class="{ active: toggles.showStaticMap }" @click="toggles.showStaticMap = !toggles.showStaticMap">
          车道/信号
        </button>
        <button :class="{ active: toggles.showOccupancy }" @click="toggles.showOccupancy = !toggles.showOccupancy">
          派生Occ
        </button>
        <button :class="{ active: toggles.showSceneFlow }" @click="toggles.showSceneFlow = !toggles.showSceneFlow">
          光流矢量
        </button>
        <select v-model="toggles.pointColorMode" class="hud-select" title="点云着色模式">
          <option value="height">高度色带</option>
          <option value="intensity">反射强度</option>
          <option value="box_focus">框内点高亮</option>
        </select>
      </div>

      <div class="hud-group">
        <span class="hud-label">SDK 插件 &amp; AI</span>
        <button @click="store.autoFitSelectedBox()" title="PCA 点云主方向贴合 (Shift+F)">
          PCA 拟合
        </button>
        <button @click="store.clusterCreateBoxAt()" title="1-Click 点云聚类生框 (Shift+C)">
          聚类生框
        </button>
        <button @click="store.propagateSelectedTrackForward()" title="4D 跨帧预测传播 (P)">
          4D传播 P
        </button>
        <button @click="store.exportActiveClipOpenLabel()" title="导出 ASAM OpenLABEL 1.0 JSON">
          OpenLABEL
        </button>
        <button class="accent-btn" @click="runAiCopilotSnap" title="调用 SceneToolExecutor 原子事务批量贴地对齐">
          Copilot 贴地事务
        </button>
        <button :class="{ active: sectionEnabled }" @click="sectionEnabled = !sectionEnabled">
          Z剖切
        </button>
        <input
          v-if="sectionEnabled"
          v-model.number="sectionZ"
          type="range"
          min="0.4"
          max="4.0"
          step="0.1"
          class="hud-slider"
        />
        <button :class="{ active: measureActive }" @click="toggleQuickSpanMeasure">
          3D测距
        </button>
        <button @click="store.addNewTrackInFrontOfEgo()">+ 新增框</button>
        <button @click="resetCamera">重置视角</button>
      </div>
    </div>

    <!-- Native @scenio/scene-editor Z-up Controlled Element -->
    <scene-editor
      ref="editorRef"
      up-axis="z"
      history="external"
      keyboard-shortcuts="none"
      transform-space="local"
      class="scene-editor-canvas"
    ></scene-editor>

    <!-- Projected 3D Residual Issue Pins from createAnnotationPlugin().getProjected() -->
    <button
      v-for="pin in projectedPins"
      :key="pin.id"
      class="issue-pin-callout"
      :style="{
        left: `${pin.screenX}px`,
        top: `${pin.screenY}px`,
        borderColor: pin.color === 0xf43f5e ? '#f43f5e' : '#f59e0b',
      }"
      @click="jumpToIssuePin(pin.id)"
    >
      <span class="pin-dot" :style="{ background: pin.color === 0xf43f5e ? '#f43f5e' : '#f59e0b' }"></span>
      <span>{{ pin.title }} · {{ pin.body }}</span>
    </button>

    <!-- Bottom-Left Viewport Telemetry Pill -->
    <div class="viewport-telemetry">
      <span>Z-Up World · `@scenio/scene-editor` v0.9.0</span>
      <span v-if="store.state.pointCloud">LiDAR: {{ store.state.pointCloud.count.toLocaleString() }} pts</span>
      <span v-if="store.state.workspace">
        Occ 派生: {{ store.state.workspace.derived.occupancy.voxels.length }} 体素
      </span>
      <span v-if="measureSummary" class="measure-pill">{{ measureSummary }}</span>
    </div>

    <!-- Picture-in-Picture Front Camera Multi-Sensor Calibration Check -->
    <div v-if="showCameraPip" class="camera-pip-card">
      <div class="pip-header">
        <span>前视相机重投影 ({{ store.state.workspace?.clip.calibId }})</span>
        <button class="pip-close" @click="showCameraPip = false">隐藏</button>
      </div>
      <div class="pip-stage">
        <img
          v-if="activeCameraUri"
          :src="activeCameraUri"
          alt="Front Camera"
          class="pip-img"
          @load="drawCameraProjectionOverlay"
        />
        <canvas ref="camCanvasRef" width="320" height="180" class="pip-canvas"></canvas>
      </div>
    </div>
    <button v-else class="pip-reopen" @click="showCameraPip = true">显示前视相机</button>
  </div>
</template>

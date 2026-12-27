<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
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

const transformMode = ref<'translate' | 'rotate' | 'scale'>('translate')
const transformSpace = ref<'world' | 'local'>('local')
const snapEnabled = ref(false)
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

defineExpose({
  applyGizmoMode,
  resetCamera,
  transformMode,
})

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
  })

  el.addEventListener('transform-commit', (ev) => {
    const ws = store.state.workspace
    if (!ws) return
    if (store.state.userRole === 'qa_reviewer') {
      store.notify('质检模式下 3D 画布只读，修改已被拦截', 'info')
      void syncAllSceneLayers()
      return
    }
    const op = transformToTrackKeyframeOp({
      trackId: ev.detail.id,
      transform: ev.detail.to,
      timestampMs: ws.frameRef.timestampMs,
      existingBox: store.frameBoxes.value.find((b) => b.trackId === ev.detail.id),
    })
    store.applyLocalOps(
      [op],
      `3D Gizmo 编辑轨迹关键帧 (${ev.detail.id} @ ${ws.frameRef.timestampMs}ms)`,
    )
  })

  el.addEventListener('batch-transform-commit', (ev) => {
    const ws = store.state.workspace
    if (!ws) return
    if (store.state.userRole === 'qa_reviewer') {
      store.notify('质检模式下 3D 画布只读，批量修改已被拦截', 'info')
      void syncAllSceneLayers()
      return
    }
    const ops = ev.detail.transforms.map((item) =>
      transformToTrackKeyframeOp({
        trackId: item.id,
        transform: item.to,
        timestampMs: ws.frameRef.timestampMs,
        existingBox: store.frameBoxes.value.find((b) => b.trackId === item.id),
      }),
    )
    store.applyLocalOps(ops, `3D Gizmo 多选质心批量变换 (${ops.length} 轨迹)`)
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
    <!-- Minimal Corner Layer Controls (Unobstructed 3D LiDAR Canvas) -->
    <div class="viewport-hud-slim">
      <span class="pane-tag">3D 点云 · lidar_top</span>
      <span v-if="store.state.userRole === 'qa_reviewer'" class="qc-readonly-badge">
        质检只读 {{ store.state.qcShowDiff ? '· Diff 叠影' : '' }}
      </span>
      <div class="slim-pills">
        <button :class="{ active: toggles.showPointCloud }" @click="toggles.showPointCloud = !toggles.showPointCloud">点云</button>
        <button :class="{ active: toggles.showTrajectories }" @click="toggles.showTrajectories = !toggles.showTrajectories">轨迹</button>
        <button :class="{ active: toggles.showStaticMap }" @click="toggles.showStaticMap = !toggles.showStaticMap">车道</button>
        <button :class="{ active: toggles.showOccupancy }" @click="toggles.showOccupancy = !toggles.showOccupancy">Occ</button>
        <button :class="{ active: toggles.showSceneFlow }" @click="toggles.showSceneFlow = !toggles.showSceneFlow">光流</button>
        <select v-model="toggles.pointColorMode" class="hud-select" title="点云着色模式">
          <option value="height">高度</option>
          <option value="intensity">强度</option>
          <option value="box_focus">框内高亮</option>
        </select>
        <button :class="{ active: snapEnabled }" title="网格吸附" @click="toggleSnap">吸附</button>
        <button :class="{ active: sectionEnabled }" title="Z轴剖切" @click="sectionEnabled = !sectionEnabled">剖切</button>
        <input
          v-if="sectionEnabled"
          v-model.number="sectionZ"
          type="range"
          min="0.4"
          max="4.0"
          step="0.1"
          class="hud-slider"
        />
        <button :class="{ active: measureActive }" title="3D 测距" @click="toggleQuickSpanMeasure">测距</button>
        <button title="坐标系切换" @click="toggleTransformSpace">{{ transformSpace === 'local' ? '自身' : '世界' }}</button>
        <button class="accent-btn" title="Copilot 原子贴地事务" @click="runAiCopilotSnap">贴地</button>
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
      <span>Z-Up · `@scenio/scene-editor`</span>
      <span v-if="store.state.pointCloud">LiDAR: {{ store.state.pointCloud.count.toLocaleString() }} pts</span>
      <span v-if="store.state.workspace">
        Occ: {{ store.state.workspace.derived.occupancy.voxels.length }} 体素
      </span>
      <span v-if="measureSummary" class="measure-pill">{{ measureSummary }}</span>
    </div>
  </div>
</template>

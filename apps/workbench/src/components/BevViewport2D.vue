<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { MaterializedBox4D } from '@label-platform/kernel'
import { usePlatformStore } from '../state/usePlatformStore'

const store = usePlatformStore()
const canvasRef = ref<HTMLCanvasElement | null>(null)
const containerRef = ref<HTMLDivElement | null>(null)

// BEV orthographic camera state (world XY meters -> canvas pixels; +X is UP on screen like driving forward)
const pxPerMeter = ref(5.8)
const panWorldX = ref(12)
const panWorldY = ref(0)

type DragMode =
  | null
  | { kind: 'pan'; startPx: number; startPy: number; origX: number; origY: number }
  | { kind: 'move_box'; box: MaterializedBox4D; offsetX: number; offsetY: number }
  | { kind: 'rotate_box'; box: MaterializedBox4D }

let dragState: DragMode = null
let previewBox: { trackId: string; center: [number, number, number]; yaw: number } | null = null
let resizeObserver: ResizeObserver | null = null

function worldToScreen(wx: number, wy: number, w: number, h: number): [number, number] {
  const s = pxPerMeter.value
  // Autonomous driving BEV convention: +X (forward) points UP, +Y (left) points LEFT
  const sx = w * 0.5 - (wy - panWorldY.value) * s
  const sy = h * 0.58 - (wx - panWorldX.value) * s
  return [sx, sy]
}

function screenToWorld(sx: number, sy: number, w: number, h: number): [number, number] {
  const s = pxPerMeter.value
  const wy = panWorldY.value - (sx - w * 0.5) / s
  const wx = panWorldX.value - (sy - h * 0.58) / s
  return [wx, wy]
}

function renderBev() {
  const canvas = canvasRef.value
  const ws = store.state.workspace
  if (!canvas || !ws) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const w = canvas.width
  const h = canvas.height
  const isLight = store.state.theme === 'light'

  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = isLight ? '#f4f5f7' : '#111317'
  ctx.fillRect(0, 0, w, h)

  // 1. Concentric range rings & grid around ego
  const egoPos = ws.frameRef.egoPoseWorld.position
  const [egoSx, egoSy] = worldToScreen(egoPos[0], egoPos[1], w, h)
  ctx.strokeStyle = isLight ? 'rgba(15,23,42,0.08)' : 'rgba(255,255,255,0.07)'
  ctx.lineWidth = 1
  for (const r of [10, 20, 30, 50]) {
    ctx.beginPath()
    ctx.arc(egoSx, egoSy, r * pxPerMeter.value, 0, Math.PI * 2)
    ctx.stroke()
  }

  // Front camera FOV cone
  ctx.save()
  ctx.setLineDash([4, 4])
  ctx.strokeStyle = isLight ? 'rgba(55,138,221,0.35)' : 'rgba(91,164,245,0.35)'
  const [fovL1, fovL2] = worldToScreen(egoPos[0] + 45, egoPos[1] + 24, w, h)
  const [fovR1, fovR2] = worldToScreen(egoPos[0] + 45, egoPos[1] - 24, w, h)
  ctx.beginPath()
  ctx.moveTo(egoSx, egoSy)
  ctx.lineTo(fovL1, fovL2)
  ctx.moveTo(egoSx, egoSy)
  ctx.lineTo(fovR1, fovR2)
  ctx.stroke()
  ctx.restore()

  // 2. Static lanes
  ctx.strokeStyle = isLight ? 'rgba(100,116,139,0.45)' : 'rgba(148,163,184,0.3)'
  ctx.lineWidth = 1.2
  for (const lane of Object.values(ws.snapshot.world.staticEnv.lanes)) {
    if (lane.centerline3d.length < 2) continue
    ctx.beginPath()
    lane.centerline3d.forEach((p, idx) => {
      const [sx, sy] = worldToScreen(p[0], p[1], w, h)
      if (idx === 0) ctx.moveTo(sx, sy)
      else ctx.lineTo(sx, sy)
    })
    ctx.stroke()
  }

  // 3. Point Cloud (fast decimated 2D scatter < 1.5ms on 66,899 pts)
  const cloud = store.state.pointCloud
  if (cloud && cloud.count > 0) {
    const step = cloud.count > 25000 ? 2 : 1
    const pos = cloud.positions
    ctx.fillStyle = isLight ? 'rgba(71,85,105,0.52)' : 'rgba(148,163,184,0.48)'
    for (let i = 0; i < cloud.count; i += step) {
      const [sx, sy] = worldToScreen(pos[i * 3], pos[i * 3 + 1], w, h)
      if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue
      ctx.fillRect(sx, sy, 1.4, 1.4)
    }
  }

  // 4. Ego vehicle marker
  ctx.save()
  ctx.translate(egoSx, egoSy)
  const egoW = 1.9 * pxPerMeter.value
  const egoL = 4.6 * pxPerMeter.value
  ctx.fillStyle = isLight ? '#ffffff' : '#242629'
  ctx.strokeStyle = isLight ? '#0f172a' : '#f1f5f9'
  ctx.lineWidth = 1.4
  ctx.fillRect(-egoW * 0.5, -egoL * 0.5, egoW, egoL)
  ctx.strokeRect(-egoW * 0.5, -egoL * 0.5, egoW, egoL)
  ctx.fillStyle = isLight ? '#475569' : '#94a3b8'
  ctx.font = '10px sans-serif'
  ctx.textAlign = 'center'
  ctx.fillText('自车', 0, egoL * 0.5 + 11)
  ctx.restore()

  // 5. 3D Oriented Bounding Boxes in BEV
  const selectedSet = new Set(store.state.selectedTrackIds)
  for (const box of store.frameBoxes.value) {
    const cx = previewBox && previewBox.trackId === box.trackId ? previewBox.center[0] : box.center[0]
    const cy = previewBox && previewBox.trackId === box.trackId ? previewBox.center[1] : box.center[1]
    const yaw = previewBox && previewBox.trackId === box.trackId ? previewBox.yaw : box.yaw
    const [sx, sy] = worldToScreen(cx, cy, w, h)

    const isSelected = selectedSet.has(box.trackId)
    const isPending = !box.reviewState || box.reviewState === 'pending'
    const hasIssue = store.issueTrackIds.value.has(box.trackId)
    const strokeColor = isSelected
      ? '#22d3ee'
      : hasIssue
        ? '#f07178'
        : isPending
          ? '#ef9f27'
          : (ws.ontology.categories[box.category]?.colorHex ?? '#5ba4f5')

    ctx.save()
    ctx.translate(sx, sy)
    // In screen coords where +X is UP (-sy) and +Y is LEFT (-sx), CCW yaw maps directly to -yaw
    ctx.rotate(-yaw)

    const halfL = box.size[0] * 0.5 * pxPerMeter.value
    const halfW = box.size[1] * 0.5 * pxPerMeter.value

    ctx.fillStyle = isSelected ? 'rgba(34,211,238,0.22)' : 'rgba(91,164,245,0.14)'
    ctx.strokeStyle = strokeColor
    ctx.lineWidth = isSelected ? 2 : 1.3
    if (isPending) ctx.setLineDash([4, 3])
    ctx.fillRect(-halfW, -halfL, halfW * 2, halfL * 2)
    ctx.strokeRect(-halfW, -halfL, halfW * 2, halfL * 2)
    ctx.setLineDash([])

    // Heading indicator stem (+X is -y in local rotated BEV frame)
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(0, -halfL - 8)
    ctx.stroke()

    if (isSelected && store.state.userRole === 'annotator') {
      ctx.fillStyle = '#22d3ee'
      ctx.beginPath()
      ctx.arc(0, -halfL - 9, 4, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()

    // Compact label
    ctx.fillStyle = isLight ? '#0f172a' : '#e2e8f0'
    ctx.font = '10px monospace'
    ctx.fillText(box.trackId.replace(/^trk-/, ''), sx + 6, sy - 4)
  }
}

function hitTestBox(wx: number, wy: number): { box: MaterializedBox4D; hitRotateHandle: boolean } | null {
  for (let i = store.frameBoxes.value.length - 1; i >= 0; i--) {
    const b = store.frameBoxes.value[i]
    const dx = wx - b.center[0]
    const dy = wy - b.center[1]
    const cos = Math.cos(-b.yaw)
    const sin = Math.sin(-b.yaw)
    const lx = dx * cos - dy * sin
    const ly = dx * sin + dy * cos
    const hx = b.size[0] * 0.5
    const hy = b.size[1] * 0.5

    // Check heading handle slightly ahead of +hx
    const handleDist = Math.hypot(lx - (hx + 1.4), ly)
    if (store.state.selectedTrackIds.includes(b.trackId) && handleDist < 1.3) {
      return { box: b, hitRotateHandle: true }
    }
    if (Math.abs(lx) <= hx + 0.35 && Math.abs(ly) <= hy + 0.35) {
      return { box: b, hitRotateHandle: false }
    }
  }
  return null
}

function onPointerDown(e: PointerEvent) {
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const sx = e.clientX - rect.left
  const sy = e.clientY - rect.top
  const [wx, wy] = screenToWorld(sx, sy, canvas.width, canvas.height)

  if (e.button === 1 || e.button === 2 || e.shiftKey) {
    dragState = { kind: 'pan', startPx: sx, startPy: sy, origX: panWorldX.value, origY: panWorldY.value }
    canvas.setPointerCapture(e.pointerId)
    return
  }

  const hit = hitTestBox(wx, wy)
  if (hit) {
    store.setSelectedTracks([hit.box.trackId])
    if (store.state.userRole === 'annotator') {
      dragState = hit.hitRotateHandle
        ? { kind: 'rotate_box', box: hit.box }
        : {
            kind: 'move_box',
            box: hit.box,
            offsetX: wx - hit.box.center[0],
            offsetY: wy - hit.box.center[1],
          }
      canvas.setPointerCapture(e.pointerId)
    }
  } else {
    dragState = { kind: 'pan', startPx: sx, startPy: sy, origX: panWorldX.value, origY: panWorldY.value }
    canvas.setPointerCapture(e.pointerId)
  }
}

function onPointerMove(e: PointerEvent) {
  const canvas = canvasRef.value
  if (!canvas || !dragState) return
  const rect = canvas.getBoundingClientRect()
  const sx = e.clientX - rect.left
  const sy = e.clientY - rect.top

  if (dragState.kind === 'pan') {
    const s = pxPerMeter.value
    panWorldY.value = dragState.origY + (sx - dragState.startPx) / s
    panWorldX.value = dragState.origX + (sy - dragState.startPy) / s
    renderBev()
    return
  }

  const [wx, wy] = screenToWorld(sx, sy, canvas.width, canvas.height)
  if (dragState.kind === 'move_box') {
    previewBox = {
      trackId: dragState.box.trackId,
      center: [
        Number((wx - dragState.offsetX).toFixed(3)),
        Number((wy - dragState.offsetY).toFixed(3)),
        dragState.box.center[2],
      ],
      yaw: dragState.box.yaw,
    }
    renderBev()
  } else if (dragState.kind === 'rotate_box') {
    const nextYaw = Math.atan2(wy - dragState.box.center[1], wx - dragState.box.center[0])
    previewBox = {
      trackId: dragState.box.trackId,
      center: [...dragState.box.center],
      yaw: Number(nextYaw.toFixed(4)),
    }
    renderBev()
  }
}

function onPointerUp(e: PointerEvent) {
  const canvas = canvasRef.value
  if (canvas && dragState) {
    try {
      canvas.releasePointerCapture(e.pointerId)
    } catch {
      // ignore if not captured
    }
  }
  const ws = store.state.workspace
  if (previewBox && dragState && (dragState.kind === 'move_box' || dragState.kind === 'rotate_box') && ws) {
    const b = dragState.box
    store.applyLocalOps(
      [
        {
          op: 'UPSERT_TRACK_KEYFRAME',
          trackId: b.trackId,
          category: b.category,
          keyframe: {
            timestampMs: ws.frameRef.timestampMs,
            poseWorld: { position: previewBox.center, yaw: previewBox.yaw },
            size: [...b.size],
            attributes: { ...b.attributes },
            source: 'human_edit',
            confidence: 1.0,
            observedPoints: b.observedPoints,
          },
        },
      ],
      dragState.kind === 'move_box' ? `BEV 拖拽定位 (${b.trackId})` : `BEV 调整航向 (${b.trackId})`,
    )
  }
  previewBox = null
  dragState = null
  renderBev()
}

function onWheel(e: WheelEvent) {
  e.preventDefault()
  const factor = e.deltaY < 0 ? 1.12 : 0.89
  pxPerMeter.value = Math.max(2.0, Math.min(28, pxPerMeter.value * factor))
  renderBev()
}

function recenterBev() {
  const ws = store.state.workspace
  if (!ws) return
  panWorldX.value = ws.frameRef.egoPoseWorld.position[0] + 12
  panWorldY.value = ws.frameRef.egoPoseWorld.position[1]
  pxPerMeter.value = 5.8
  renderBev()
}

function syncCanvasSize() {
  const el = containerRef.value
  const canvas = canvasRef.value
  if (!el || !canvas) return
  const w = Math.max(120, Math.floor(el.clientWidth))
  const h = Math.max(120, Math.floor(el.clientHeight))
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
    renderBev()
  }
}

onMounted(() => {
  syncCanvasSize()
  if (containerRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => syncCanvasSize())
    resizeObserver.observe(containerRef.value)
  }
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
})

watch(
  () => [
    store.state.workspace,
    store.state.pointCloud,
    store.state.selectedTrackIds.join(','),
    store.state.theme,
    store.state.userRole,
  ],
  () => {
    renderBev()
  },
)

watch(
  () => store.state.activeClipId,
  () => {
    recenterBev()
  },
)
</script>

<template>
  <div class="bev-pane">
    <div class="pane-header">
      <span>BEV · 俯视正交 ({{ store.state.userRole === 'annotator' ? '可直拖 X/Y/航向' : '只读' }})</span>
      <button class="mini-btn" title="居中回自车" @click="recenterBev">居中</button>
    </div>
    <div ref="containerRef" class="bev-canvas-wrap">
      <canvas
        ref="canvasRef"
        class="bev-canvas"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @wheel="onWheel"
        @contextmenu.prevent
      ></canvas>
    </div>
  </div>
</template>

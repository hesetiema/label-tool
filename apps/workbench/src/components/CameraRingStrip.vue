<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { projectBoxToCamera, type CameraCalibration } from '@label-platform/pointcloud-io'
import { usePlatformStore } from '../state/usePlatformStore'

interface CamViewSpec {
  id: string
  label: string
  imageUri?: string
  calib: CameraCalibration
  widthPx: number
  heightPx: number
  hasMismatch: boolean
}

const store = usePlatformStore()
const expandedCamId = ref<string | null>(null)
const canvasMap = new Map<string, HTMLCanvasElement>()

function setCanvasRef(id: string, el: unknown) {
  if (el instanceof HTMLCanvasElement) {
    canvasMap.set(id, el)
  } else {
    canvasMap.delete(id)
  }
}

const cameraViews = computed<CamViewSpec[]>(() => {
  const ws = store.state.workspace
  if (!ws) return []
  const realCams = Object.values(ws.clip.sensors).filter((s) => s.modality === 'camera')
  const openIssueTracks = store.issueTrackIds.value
  const hasAnyMismatch =
    openIssueTracks.size > 0 ||
    store.frameBoxes.value.some((b) => b.reviewState === 'modified' || b.confidence < 0.78)

  const list: CamViewSpec[] = realCams.map((s) => ({
    id: s.sensorId,
    label: `${s.sensorId} (${s.imageWidth ?? 1920}×${s.imageHeight ?? 1080})`,
    imageUri: s.streamUri.startsWith('/') ? s.streamUri : ws.frameRef.cameraUri,
    widthPx: s.imageWidth ?? 1920,
    heightPx: s.imageHeight ?? 1080,
    hasMismatch: hasAnyMismatch,
    calib: {
      calibId: s.calibId,
      extrinsic: s.extrinsic,
      intrinsic: s.intrinsic ?? [1045.2, 0, 960, 0, 1045.2, 540, 0, 0, 1],
      distortion: s.distortion,
      imageWidth: s.imageWidth ?? 1920,
      imageHeight: s.imageHeight ?? 1080,
    },
  }))

  // Supplement with virtual left/right surround views when clip only has 1 front camera
  if (list.length < 3) {
    const baseCalibId = ws.clip.calibId
    if (!list.some((c) => c.id === 'cam_left')) {
      list.push({
        id: 'cam_left',
        label: '左视 cam_left (环视)',
        widthPx: 1920,
        heightPx: 1080,
        hasMismatch: false,
        calib: {
          calibId: baseCalibId,
          extrinsic: [
            -1, 0, 0, 0,
            0, 0, -1, 0,
            0, 1, 0, 0,
            0, 0, 0, 1,
          ],
          intrinsic: [960, 0, 960, 0, 960, 540, 0, 0, 1],
        },
      })
    }
    if (!list.some((c) => c.id === 'cam_right')) {
      list.push({
        id: 'cam_right',
        label: '右视 cam_right (环视)',
        widthPx: 1920,
        heightPx: 1080,
        hasMismatch: hasAnyMismatch,
        calib: {
          calibId: baseCalibId,
          extrinsic: [
            1, 0, 0, 0,
            0, 0, -1, 0,
            0, -1, 0, 0,
            0, 0, 0, 1,
          ],
          intrinsic: [960, 0, 960, 0, 960, 540, 0, 0, 1],
        },
      })
    }
  }

  return list.slice(0, 3)
})

const EDGES: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 0],
  [4, 5], [5, 6], [6, 7], [7, 4],
  [0, 4], [1, 5], [2, 6], [3, 7],
]

function drawAllCameras() {
  const ws = store.state.workspace
  if (!ws) return
  const isLight = store.state.theme === 'light'
  const selectedSet = new Set(store.state.selectedTrackIds)
  const showQcDiff = store.state.userRole === 'qa_reviewer' && store.state.qcShowDiff

  for (const cam of cameraViews.value) {
    const canvas = canvasMap.get(cam.id)
    if (!canvas) continue
    const ctx = canvas.getContext('2d')
    if (!ctx) continue

    const w = canvas.width
    const h = canvas.height
    ctx.clearRect(0, 0, w, h)

    if (!cam.imageUri) {
      // Clean wireframe-style horizon backdrop when camera stream is synthetic
      ctx.fillStyle = isLight ? '#eef0f3' : '#16181d'
      ctx.fillRect(0, 0, w, h)
      ctx.strokeStyle = isLight ? 'rgba(15,23,42,0.12)' : 'rgba(255,255,255,0.1)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(0, h * 0.54)
      ctx.lineTo(w, h * 0.54)
      ctx.stroke()
    }

    const sx = w / cam.widthPx
    const sy = h / cam.heightPx

    for (const box of store.frameBoxes.value) {
      const proj = projectBoxToCamera(
        {
          id: box.trackId,
          category: box.category,
          center: box.center,
          size: box.size,
          yaw: box.yaw,
        },
        cam.calib,
      )
      if (!proj) continue

      const isSelected = selectedSet.has(box.trackId)
      const isIssue = store.issueTrackIds.value.has(box.trackId)
      const isPending = !box.reviewState || box.reviewState === 'pending'
      const baseColor = isSelected
        ? '#22d3ee'
        : isIssue
          ? '#f07178'
          : isPending
            ? '#ef9f27'
            : (ws.ontology.categories[box.category]?.colorHex ?? '#5ba4f5')

      ctx.strokeStyle = baseColor
      ctx.lineWidth = isSelected ? 2 : 1.25
      ctx.setLineDash(isPending ? [3, 2] : [])
      ctx.beginPath()
      for (const [a, b] of EDGES) {
        const pa = proj.corners[a]
        const pb = proj.corners[b]
        ctx.moveTo(pa.u * sx, pa.v * sy)
        ctx.lineTo(pb.u * sx, pb.v * sy)
      }
      ctx.stroke()

      // Dual-color mismatch stroke (Wireframe Zone 4): show 2D offset ghost when issue/modified/QC diff
      if (isIssue || showQcDiff || box.reviewState === 'modified') {
        ctx.strokeStyle = '#ef9f27'
        ctx.lineWidth = 1.1
        ctx.setLineDash([4, 3])
        let minU = Infinity
        let maxU = -Infinity
        let minV = Infinity
        let maxV = -Infinity
        for (const pt of proj.corners) {
          const u = pt.u * sx
          const v = pt.v * sy
          if (u < minU) minU = u
          if (u > maxU) maxU = u
          if (v < minV) minV = v
          if (v > maxV) maxV = v
        }
        if (Number.isFinite(minU)) {
          ctx.strokeRect(minU + 3, minV - 2, Math.max(4, maxU - minU), Math.max(4, maxV - minV))
        }
      }
      ctx.setLineDash([])
    }
  }
}

watch(
  () => [
    store.state.workspace,
    store.state.selectedTrackIds.join(','),
    store.state.theme,
    store.state.userRole,
    store.state.qcShowDiff,
    expandedCamId.value,
  ],
  () => {
    void nextTick(() => drawAllCameras())
  },
  { immediate: true },
)
</script>

<template>
  <section class="camera-ring-strip" aria-label="多路相机环视投影带">
    <div class="ring-header">
      <span>相机环视 · 3D 框投影为 2D 框，存在偏差或修改时双色描边</span>
      <span v-if="store.state.workspace" class="ring-calib">
        calib: <code>{{ store.state.workspace.clip.calibId }}</code>
      </span>
    </div>
    <div class="ring-grid">
      <div
        v-for="cam in cameraViews"
        :key="cam.id"
        class="ring-tile"
        :class="{ expanded: expandedCamId === cam.id }"
        @click="expandedCamId = expandedCamId === cam.id ? null : cam.id"
      >
        <div class="ring-tile-head">
          <span>{{ cam.label }}</span>
          <span v-if="cam.hasMismatch" class="mismatch-pill">有偏差</span>
        </div>
        <div class="ring-stage">
          <img
            v-if="cam.imageUri"
            :src="cam.imageUri"
            :alt="cam.label"
            class="ring-img"
            @load="drawAllCameras"
          />
          <canvas
            :ref="(el) => setCanvasRef(cam.id, el)"
            width="320"
            height="136"
            class="ring-canvas"
          ></canvas>
        </div>
      </div>
    </div>
  </section>
</template>

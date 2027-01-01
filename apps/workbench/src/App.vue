<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import AssetsReleaseView from './components/AssetsReleaseView.vue'
import BevViewport2D from './components/BevViewport2D.vue'
import CameraRingStrip from './components/CameraRingStrip.vue'
import CurationLakeView from './components/CurationLakeView.vue'
import FlywheelGovernanceView from './components/FlywheelGovernanceView.vue'
import RejectReasonBar from './components/RejectReasonBar.vue'
import SceneViewport4D from './components/SceneViewport4D.vue'
import ShortcutHelpModal from './components/ShortcutHelpModal.vue'
import StudioRightPanel from './components/StudioRightPanel.vue'
import StudioToolRail from './components/StudioToolRail.vue'
import Timeline4DVla from './components/Timeline4DVla.vue'
import { usePlatformStore } from './state/usePlatformStore'

const store = usePlatformStore()
const viewportRef = ref<InstanceType<typeof SceneViewport4D> | null>(null)
const currentTransformMode = ref<'translate' | 'rotate' | 'scale'>('translate')

const healthyStudioClips = computed(() =>
  (store.state.bootstrap?.clips ?? []).filter((c) => c.healthGate.status === 'healthy'),
)

const isCurrentFrameLocked = computed(() => {
  const ws = store.state.workspace
  if (!ws) return false
  return Boolean(store.state.lockedFrames[`${ws.clip.clipId}:${ws.frameIdx}`])
})

function handleRailGizmo(mode: 'translate' | 'rotate' | 'scale') {
  currentTransformMode.value = mode
  viewportRef.value?.applyGizmoMode(mode)
}

function handleRailResetCamera() {
  viewportRef.value?.resetCamera()
}

onMounted(() => {
  void store.initialize()
})
</script>

<template>
  <div class="app-shell">
    <!-- Zone 1: Top Telemetry Header -->
    <header class="top-navbar">
      <div class="brand-block">
        <span class="brand-logo">4D·AI</span>
        <div class="brand-meta">
          <div class="brand-title-row">
            <h1>AD AI 标注工作台</h1>
            <span
              v-if="store.state.activeNav === 'studio'"
              class="status-chip"
              :class="store.state.userRole === 'qa_reviewer' ? 'warn' : isCurrentFrameLocked ? 'ok' : 'info'"
            >
              {{
                store.state.userRole === 'qa_reviewer'
                  ? '质检只读'
                  : isCurrentFrameLocked
                    ? '本帧已锁定'
                    : '标注中'
              }}
            </span>
            <span
              v-if="store.state.activeNav === 'studio' && store.state.pendingSyncCount > 0"
              class="status-chip warn"
              title="本地乐观队列，将自动合批同步或按 Ctrl+Enter 立即提交"
            >
              待同步 {{ store.state.pendingSyncCount }}
            </span>
          </div>
          <small>
            Ontology <code>{{ store.state.bootstrap?.ontology.version ?? '2.1.0' }}</code> ·
            <code>
              {{
                store.state.backendMode === 'remote_sqlite_cas'
                  ? 'SQLite WAL + CAS'
                  : 'Local Isomorphic'
              }}
            </code>
          </small>
        </div>
      </div>

      <nav class="main-nav">
        <button
          :class="{ active: store.state.activeNav === 'curation' }"
          @click="store.state.activeNav = 'curation'"
        >
          L1 挖掘湖
        </button>
        <button
          :class="{ active: store.state.activeNav === 'studio' }"
          @click="store.state.activeNav = 'studio'"
        >
          L2 4D工作台
        </button>
        <button
          :class="{ active: store.state.activeNav === 'releases' }"
          @click="store.state.activeNav = 'releases'"
        >
          L3 真值库
        </button>
        <button
          :class="{ active: store.state.activeNav === 'flywheel' }"
          @click="store.state.activeNav = 'flywheel'"
        >
          L4/L5 飞轮
        </button>
      </nav>

      <div class="header-actions">
        <div
          v-if="store.state.bootstrap?.coreMetrics"
          class="core-metrics-strip"
          title="三大核心闭环度量：每帧有效耗时 / 返修率 / 一致性"
        >
          <span><strong>{{ store.state.bootstrap.coreMetrics.effectiveSecPerFrame.toFixed(1) }}</strong>s/帧</span>
          <span>返修 <strong>{{ (store.state.bootstrap.coreMetrics.reworkRate * 100).toFixed(0) }}%</strong></span>
          <span>一致 <strong>{{ (store.state.bootstrap.coreMetrics.consistencyScore * 100).toFixed(0) }}%</strong></span>
        </div>

        <select
          v-if="store.state.activeNav === 'studio'"
          :value="store.state.activeClipId"
          class="clip-switcher"
          @change="store.loadClipWorkspace(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="c in healthyStudioClips" :key="c.clipId" :value="c.clipId">
            {{ c.clipId }} · {{ c.title.slice(0, 16) }}
          </option>
        </select>

        <div class="role-toggle">
          <button
            :class="{ active: store.state.userRole === 'annotator' }"
            @click="store.setRole('annotator')"
          >
            标注
          </button>
          <button
            :class="{ active: store.state.userRole === 'qa_reviewer' }"
            @click="store.setRole('qa_reviewer')"
          >
            质检
          </button>
        </div>

        <button
          v-if="store.state.activeNav === 'studio'"
          title="快捷键速查 (?)"
          @click="store.state.showShortcutHelp = !store.state.showShortcutHelp"
        >
          ?
        </button>

        <button
          title="切换暗色 / 浅色主题 (Precision Telemetry)"
          @click="store.toggleTheme()"
        >
          {{ store.state.theme === 'dark' ? '浅' : '暗' }}
        </button>

        <button
          v-if="store.state.activeNav === 'studio' && store.state.userRole === 'annotator'"
          class="primary-btn"
          title="合批提交并锁定本帧，自动跳转下一帧 (Ctrl+Enter)"
          @click="store.submitFrameAndNext()"
        >
          提交并下一帧
        </button>
      </div>
    </header>

    <!-- Mode Hint Strip (Wireframe Contract) -->
    <div v-if="store.state.activeNav === 'studio'" class="mode-hint-strip">
      <span v-if="store.state.userRole === 'annotator'">
        标注模式：确认本帧预标注（<code>Tab</code> 接受并跳下个 · <code>E</code> 修改 · <code>X</code> 拒绝选原因 · <code>A/D</code> 切帧）→ <code>Ctrl+Enter</code> 提交锁定并跳下一帧
      </span>
      <span v-else>
        质检模式（只读）：查看预标 vs 精标双色 Diff（<code>V</code> 切换叠影 · <code>J/K</code> 逐框核验），驳回返修请填写原因码
      </span>
      <button class="mini-reset-btn" @click="store.resetAllDemoData()">重置种子</button>
    </div>

    <ShortcutHelpModal />
    <RejectReasonBar />

    <!-- Toast Notification Banner -->
    <div
      v-if="store.state.toastMessage"
      class="toast-banner"
      :class="store.state.toastKind"
    >
      {{ store.state.toastMessage }}
    </div>

    <!-- Main Workspace Body (8-Zone Wireframe Architecture) -->
    <main class="main-stage">
      <template v-if="store.state.activeNav === 'studio'">
        <div class="studio-wireframe-shell">
          <div class="studio-main-grid">
            <!-- Zone 8: 40px Left Vertical Tool Rail -->
            <StudioToolRail
              :transform-mode="currentTransformMode"
              @set-gizmo="handleRailGizmo"
              @reset-camera="handleRailResetCamera"
            />

            <!-- Center Multi-Sensor Column: Zones 2 (3D) + 3 (BEV) + 4 (Camera Ring) -->
            <div class="studio-multi-sensor-col">
              <div class="sensor-top-split">
                <SceneViewport4D ref="viewportRef" />
                <BevViewport2D />
              </div>
              <CameraRingStrip />
            </div>

            <!-- Zones 5 + 6: Unified Right Inspector (Prelabel Triage + Objects & Attributes) -->
            <StudioRightPanel />
          </div>

          <!-- Zone 7: Scalable 417-Frame Gantt Timeline -->
          <Timeline4DVla />
        </div>
      </template>

      <CurationLakeView v-else-if="store.state.activeNav === 'curation'" />
      <AssetsReleaseView v-else-if="store.state.activeNav === 'releases'" />
      <FlywheelGovernanceView v-else />
    </main>
  </div>
</template>

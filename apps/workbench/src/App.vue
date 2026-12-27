<script setup lang="ts">
import { computed, onMounted } from 'vue'
import AssetsReleaseView from './components/AssetsReleaseView.vue'
import CurationLakeView from './components/CurationLakeView.vue'
import FlywheelGovernanceView from './components/FlywheelGovernanceView.vue'
import RejectReasonBar from './components/RejectReasonBar.vue'
import SceneViewport4D from './components/SceneViewport4D.vue'
import ShortcutHelpModal from './components/ShortcutHelpModal.vue'
import StudioRightPanel from './components/StudioRightPanel.vue'
import Timeline4DVla from './components/Timeline4DVla.vue'
import { usePlatformStore } from './state/usePlatformStore'

const store = usePlatformStore()

const healthyStudioClips = computed(() =>
  (store.state.bootstrap?.clips ?? []).filter((c) => c.healthGate.status === 'healthy'),
)

onMounted(() => {
  void store.initialize()
})
</script>

<template>
  <div class="app-shell">
    <!-- Top Global Five-Layer Platform Header -->
    <header class="top-navbar">
      <div class="brand-block">
        <span class="brand-logo">4D·AI</span>
        <div>
          <h1>AD AI 标注与数据飞轮平台</h1>
          <small>
            Ontology <code>{{ store.state.bootstrap?.ontology.version ?? '2.1.0' }}</code> ·
            引擎:
            <code :class="store.state.backendMode">
              {{
                store.state.backendMode === 'remote_sqlite_cas'
                  ? 'Node SQLite + SHA-256 CAS'
                  : 'Local Isomorphic Kernel'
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
          L1 接入与挖掘漏斗
        </button>
        <button
          :class="{ active: store.state.activeNav === 'studio' }"
          @click="store.state.activeNav = 'studio'"
        >
          L2 4D+VLA 精修仲裁台
        </button>
        <button
          :class="{ active: store.state.activeNav === 'releases' }"
          @click="store.state.activeNav = 'releases'"
        >
          L3 版本真值与数据卡
        </button>
        <button
          :class="{ active: store.state.activeNav === 'flywheel' }"
          @click="store.state.activeNav = 'flywheel'"
        >
          L4/L5 飞轮与治理看板
        </button>
      </nav>

      <div class="header-actions">
        <div
          v-if="store.state.bootstrap?.coreMetrics"
          class="core-metrics-strip"
          title="三大核心闭环度量：每帧有效耗时 / 返修率 / 一致性"
        >
          <span>耗时 <strong>{{ store.state.bootstrap.coreMetrics.effectiveSecPerFrame.toFixed(1) }}s/帧</strong></span>
          <span>返修率 <strong>{{ (store.state.bootstrap.coreMetrics.reworkRate * 100).toFixed(0) }}%</strong></span>
          <span>一致性 <strong>{{ (store.state.bootstrap.coreMetrics.consistencyScore * 100).toFixed(0) }}%</strong></span>
        </div>

        <select
          v-if="store.state.activeNav === 'studio'"
          :value="store.state.activeClipId"
          class="clip-switcher"
          @change="store.loadClipWorkspace(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="c in healthyStudioClips" :key="c.clipId" :value="c.clipId">
            {{ c.clipId }} · {{ c.title.slice(0, 18) }}
          </option>
        </select>

        <div class="role-toggle">
          <button
            :class="{ active: store.state.userRole === 'annotator' }"
            @click="store.setRole('annotator')"
          >
            标注员
          </button>
          <button
            :class="{ active: store.state.userRole === 'qa_reviewer' }"
            @click="store.setRole('qa_reviewer')"
          >
            QA仲裁
          </button>
        </div>

        <button
          v-if="store.state.activeNav === 'studio'"
          title="快捷键速查 (?)"
          @click="store.state.showShortcutHelp = !store.state.showShortcutHelp"
        >
          快捷键 ?
        </button>

        <button
          title="切换暗色 / 浅色主题 (Precision Telemetry)"
          @click="store.toggleTheme()"
        >
          {{ store.state.theme === 'dark' ? '浅色' : '暗色' }}
        </button>

        <button class="ghost-btn" @click="store.resetAllDemoData()">重置种子</button>
      </div>
    </header>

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

    <!-- Main Workspace Body -->
    <main class="main-stage">
      <template v-if="store.state.activeNav === 'studio'">
        <div class="studio-layout">
          <div class="studio-center-col">
            <SceneViewport4D />
            <Timeline4DVla />
          </div>
          <StudioRightPanel />
        </div>
      </template>

      <CurationLakeView v-else-if="store.state.activeNav === 'curation'" />
      <AssetsReleaseView v-else-if="store.state.activeNav === 'releases'" />
      <FlywheelGovernanceView v-else />
    </main>
  </div>
</template>

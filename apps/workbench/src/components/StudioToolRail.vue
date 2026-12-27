<script setup lang="ts">
import { usePlatformStore } from '../state/usePlatformStore'

const props = defineProps<{
  transformMode: 'translate' | 'rotate' | 'scale'
}>()

const emit = defineEmits<{
  (e: 'set-gizmo', mode: 'translate' | 'rotate' | 'scale'): void
  (e: 'reset-camera'): void
}>()

const store = usePlatformStore()
</script>

<template>
  <aside class="tool-rail" aria-label="标注工具条">
    <button
      :class="{ active: props.transformMode === 'translate' }"
      :disabled="store.state.userRole === 'qa_reviewer'"
      title="3D 平移框 (G)"
      @click="emit('set-gizmo', 'translate')"
    >
      3D
    </button>
    <button
      :class="{ active: props.transformMode === 'rotate' }"
      :disabled="store.state.userRole === 'qa_reviewer'"
      title="航向旋转 Z 轴 (R)"
      @click="emit('set-gizmo', 'rotate')"
    >
      旋
    </button>
    <button
      :class="{ active: props.transformMode === 'scale' }"
      :disabled="store.state.userRole === 'qa_reviewer'"
      title="尺寸缩放 (S)"
      @click="emit('set-gizmo', 'scale')"
    >
      尺
    </button>
    <button
      :disabled="store.state.userRole === 'qa_reviewer'"
      title="1-Click 点云聚类生框 (Shift+C)"
      @click="store.clusterCreateBoxAt()"
    >
      聚
    </button>
    <button
      :disabled="store.state.userRole === 'qa_reviewer' || !store.selectedPrimaryBox.value"
      title="PCA 点云主方向贴合 (Shift+F)"
      @click="store.autoFitSelectedBox()"
    >
      贴
    </button>
    <button
      :disabled="store.state.userRole === 'qa_reviewer' || !store.selectedPrimaryBox.value"
      title="4D 跨帧向后传播 (P)"
      @click="store.propagateSelectedTrackForward()"
    >
      传
    </button>
    <button
      :disabled="store.state.userRole === 'qa_reviewer'"
      title="在自车前方新增 3D 框"
      @click="store.addNewTrackInFrontOfEgo()"
    >
      +框
    </button>

    <div class="tool-rail-divider"></div>

    <button
      :disabled="!store.state.canUndo || store.state.userRole === 'qa_reviewer'"
      title="撤销 (Ctrl+Z)"
      @click="store.undoLocal()"
    >
      撤
    </button>
    <button
      :disabled="!store.state.canRedo || store.state.userRole === 'qa_reviewer'"
      title="重做 (Ctrl+Shift+Z)"
      @click="store.redoLocal()"
    >
      重
    </button>
    <button title="重置 3D 视角" @click="emit('reset-camera')">视</button>
    <button title="导出 ASAM OpenLABEL 1.0 JSON" @click="store.exportActiveClipOpenLabel()">
      OL
    </button>
  </aside>
</template>

<script setup lang="ts">
import { PRELABEL_REJECT_REASONS } from '../interaction/shortcutManager'
import { usePlatformStore } from '../state/usePlatformStore'

const store = usePlatformStore()

function pickReason(reasonCode: string) {
  const tid = store.state.rejectPickerTrackId
  if (!tid) return
  store.rejectPrelabelWithReason(tid, reasonCode)
}
</script>

<template>
  <div v-if="store.state.rejectPickerTrackId" class="reject-reason-bar">
    <span class="reject-title">
      拒绝 {{ store.state.rejectPickerTrackId }} · 请选原因 (按 1–5):
    </span>
    <button
      v-for="r in PRELABEL_REJECT_REASONS"
      :key="r.code"
      class="reject-reason-btn"
      @click="pickReason(r.code)"
    >
      <span class="ux-kbd">{{ r.key }}</span>
      <span>{{ r.label }}</span>
    </button>
    <button @click="store.state.rejectPickerTrackId = null">取消 Esc</button>
  </div>
</template>

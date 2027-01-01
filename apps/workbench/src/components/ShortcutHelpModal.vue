<script setup lang="ts">
import { computed } from 'vue'
import { SHORTCUT_CATALOG } from '../interaction/shortcutManager'
import { usePlatformStore } from '../state/usePlatformStore'

const store = usePlatformStore()

const grouped = computed(() => {
  const map = new Map<string, typeof SHORTCUT_CATALOG[number][]>()
  for (const item of SHORTCUT_CATALOG) {
    const arr = map.get(item.scope) ?? []
    arr.push(item)
    map.set(item.scope, arr)
  }
  return Array.from(map.entries())
})
</script>

<template>
  <div
    v-if="store.state.showShortcutHelp"
    class="ux-modal-backdrop"
    @click.self="store.state.showShortcutHelp = false"
  >
    <div class="ux-modal-card">
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px">
        <strong style="font-size: 14px">作用域快捷键速查（Precision Telemetry）</strong>
        <button @click="store.state.showShortcutHelp = false">关闭 Esc</button>
      </div>

      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px">
        <div
          v-for="[scope, items] in grouped"
          :key="scope"
          style="border: 1px solid var(--border-subtle); border-radius: 8px; padding: 10px"
        >
          <div style="font-size: 12px; font-weight: 600; color: var(--status-info); margin-bottom: 8px">
            {{ scope }}
          </div>
          <div style="display: flex; flex-direction: column; gap: 6px">
            <div
              v-for="it in items"
              :key="it.keys"
              style="display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px"
            >
              <span style="color: var(--fg-secondary)">{{ it.description }}</span>
              <span class="ux-kbd">{{ it.keys }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

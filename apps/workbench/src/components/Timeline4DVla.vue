<script setup lang="ts">
import { computed } from 'vue'
import { usePlatformStore } from '../state/usePlatformStore'

const store = usePlatformStore()

const timeline = computed(() => store.state.workspace?.clip.timeline ?? [])
const maxTs = computed(() => {
  const list = timeline.value
  return list.length > 0 ? Math.max(1, list[list.length - 1].timestampMs) : 1
})

const tracks = computed(() =>
  Object.values(store.state.workspace?.snapshot.world.dynamicTracks ?? {}),
)

const vlaSegments = computed(
  () => store.state.workspace?.snapshot.vla.instructionSegments ?? [],
)

const actionChannels = computed(
  () => store.state.workspace?.snapshot.vla.actionChannels,
)

function pct(ts: number): string {
  return `${Math.max(0, Math.min(100, (ts / maxTs.value) * 100)).toFixed(1)}%`
}

function spanStyle(span: [number, number]) {
  const left = Math.max(0, Math.min(100, (span[0] / maxTs.value) * 100))
  const right = Math.max(left + 2, Math.min(100, (span[1] / maxTs.value) * 100))
  return {
    left: `${left.toFixed(1)}%`,
    width: `${(right - left).toFixed(1)}%`,
  }
}

function selectTrackAndJump(trackId: string, timestampMs?: number) {
  store.setSelectedTracks([trackId])
  if (timestampMs !== undefined) {
    const idx = timeline.value.findIndex((f) => Math.abs(f.timestampMs - timestampMs) <= 150)
    if (idx >= 0) void store.setFrame(idx)
  }
}
</script>

<template>
  <div v-if="store.state.workspace" class="timeline-panel">
    <div class="timeline-toolbar">
      <div class="tl-controls">
        <button class="play-btn" @click="store.togglePlayback()">
          {{ store.state.playing ? '暂停' : '播放 4D' }}
        </button>
        <button @click="store.setFrame(store.state.frameIdx - 1)">上一帧</button>
        <span class="frame-indicator">
          帧 {{ store.state.frameIdx + 1 }} / {{ timeline.length }}
          <em>({{ store.state.workspace.frameRef.timestampMs }} ms)</em>
        </span>
        <button @click="store.setFrame(store.state.frameIdx + 1)">下一帧</button>
      </div>

      <div class="tl-frame-pills">
        <button
          v-for="f in timeline"
          :key="f.frameIdx"
          :class="{ active: f.frameIdx === store.state.frameIdx }"
          @click="store.setFrame(f.frameIdx)"
        >
          F{{ f.frameIdx }} · {{ (f.timestampMs / 1000).toFixed(1) }}s
        </button>
      </div>
    </div>

    <div class="timeline-rows">
      <!-- 4D Track Keyframe & Lifecycle Lanes -->
      <div
        v-for="trk in tracks"
        :key="trk.trackId"
        class="tl-row"
        :class="{ selected: store.state.selectedTrackIds.includes(trk.trackId) }"
        @click="selectTrackAndJump(trk.trackId)"
      >
        <div class="tl-row-label">
          <span
            class="cat-dot"
            :style="{
              background:
                store.state.workspace.ontology.categories[trk.category]?.colorHex ?? '#38bdf8',
            }"
          ></span>
          <span class="trk-name">{{ trk.trackId }}</span>
        </div>
        <div class="tl-row-track">
          <div
            v-for="(sp, idx) in trk.visibilitySpans"
            :key="idx"
            class="vis-span"
            :class="sp.state"
            :style="spanStyle([sp.startMs, sp.endMs])"
          ></div>
          <button
            v-for="kf in trk.keyframes"
            :key="kf.timestampMs"
            class="kf-diamond"
            :class="{ lowconf: kf.confidence < 0.78 }"
            :style="{ left: pct(kf.timestampMs) }"
            :title="`关键帧 @ ${kf.timestampMs}ms · conf=${(kf.confidence * 100).toFixed(0)}%`"
            @click.stop="selectTrackAndJump(trk.trackId, kf.timestampMs)"
          ></button>
          <div
            class="playhead-line"
            :style="{ left: pct(store.state.workspace.frameRef.timestampMs) }"
          ></div>
        </div>
      </div>

      <!-- VLA Instruction Span vs Vehicle Action Execution Span -->
      <div v-for="seg in vlaSegments" :key="seg.segmentId" class="tl-row vla-row">
        <div class="tl-row-label">
          <span class="vla-tag">VLA</span>
          <span class="trk-name" :title="seg.instructionText">{{ seg.intentTag }}</span>
        </div>
        <div class="tl-row-track">
          <div
            class="vla-inst-bar"
            :style="spanStyle(seg.instructionSpanMs)"
            :title="`指令触发区间 [${seg.instructionSpanMs[0]}..${seg.instructionSpanMs[1]}ms]`"
          >
            语义指令: {{ seg.instructionText }}
          </div>
          <div
            class="vla-exec-bar"
            :style="spanStyle(seg.executionSpanMs)"
            :title="`动作执行区间 [${seg.executionSpanMs[0]}..${seg.executionSpanMs[1]}ms]`"
          >
            执行区间 [{{ seg.executionSpanMs[0] }}–{{ seg.executionSpanMs[1] }}ms]
          </div>
          <div
            class="playhead-line"
            :style="{ left: pct(store.state.workspace.frameRef.timestampMs) }"
          ></div>
        </div>
      </div>

      <!-- Ego Steer / Accel Telemetry Readout -->
      <div v-if="actionChannels && actionChannels.timestampsMs.length > 0" class="tl-row telemetry-row">
        <div class="tl-row-label">
          <span class="vla-tag ego">CAN</span>
          <span class="trk-name">转向 / 加速度</span>
        </div>
        <div class="tl-row-track action-samples">
          <span
            v-for="(ts, i) in actionChannels.timestampsMs"
            :key="ts"
            class="action-chip"
            :class="{
              leftsteer: (actionChannels.steerRad[i] ?? 0) >= 0.015,
              rightsteer: (actionChannels.steerRad[i] ?? 0) <= -0.015,
            }"
          >
            {{ ts }}ms: δ={{ (actionChannels.steerRad[i] ?? 0).toFixed(3) }}r / a={{
              (actionChannels.accelMps2[i] ?? 0).toFixed(1)
            }}
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

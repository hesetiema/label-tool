<script setup lang="ts">
import { computed, ref } from 'vue'
import { usePlatformStore } from '../state/usePlatformStore'

const store = usePlatformStore()
const queryText = ref('')
const filterRoute = ref<'all' | 'labeled_pool' | 'self_supervised_stream' | 'quarantined'>('all')

const clips = computed(() => {
  const all = store.state.bootstrap?.clips ?? []
  if (filterRoute.value === 'all') return all
  return all.filter((c) => c.curation?.route === filterRoute.value)
})

function applyPresetQuery(q: string, tags: string[]) {
  queryText.value = q
  void store.runLakeCurationQuery(q, tags)
}

function openInStudio(clipId: string) {
  void store.loadClipWorkspace(clipId, undefined, 0).then(() => {
    store.state.activeNav = 'studio'
  })
}
</script>

<template>
  <section class="page-view">
    <div class="page-header">
      <div>
        <h2>L1 接入健康门禁 &amp; L1.5 场景挖掘分流漏斗</h2>
        <p class="subtitle">
          先跑轻量外参漂移熔断与脱敏门禁，再按主动学习不确定性 + VLM 检索分流为「1–5% 待精标池」与「80%+ 自监督世界模型流」，杜绝盲目跑 3DGS 算力爆炸。
        </p>
      </div>
    </div>

    <!-- VLM Semantic Search & Active Learning Funnel Controls -->
    <div class="search-funnel-bar">
      <input
        v-model="queryText"
        class="search-input"
        placeholder="输入 VLM 自然语言挖掘语句（例如：雨夜 逆光 两轮车 横穿 / 临停厢货 遮挡行人）"
        @keyup.enter="store.runLakeCurationQuery(queryText, [])"
      />
      <button class="primary-btn" @click="store.runLakeCurationQuery(queryText, [])">
        运行 VLM 语义挖掘与重分流
      </button>
      <button
        @click="applyPresetQuery('雨夜 逆光 两轮车 横穿', ['rain_night', 'two_wheeler', 'crossing'])"
      >
        预设查询: 雨夜逆光两轮车
      </button>
      <button @click="applyPresetQuery('', [])">重置默认阈值</button>
    </div>

    <!-- Funnel Bucket Filters -->
    <div class="filter-pills">
      <button :class="{ active: filterRoute === 'all' }" @click="filterRoute = 'all'">
        全量入湖 ({{ store.state.bootstrap?.clips.length ?? 0 }})
      </button>
      <button
        :class="{ active: filterRoute === 'labeled_pool' }"
        @click="filterRoute = 'labeled_pool'"
      >
        待精标池 → L2 4D生产 ({{ store.state.bootstrap?.metrics.labeledPoolClips ?? 0 }})
      </button>
      <button
        :class="{ active: filterRoute === 'self_supervised_stream' }"
        @click="filterRoute = 'self_supervised_stream'"
      >
        自监督 / 世界模型预训练流 ({{ store.state.bootstrap?.metrics.selfSupervisedClips ?? 0 }})
      </button>
      <button
        :class="{ active: filterRoute === 'quarantined' }"
        @click="filterRoute = 'quarantined'"
      >
        L1 健康/合规熔断隔离区 ({{ store.state.bootstrap?.metrics.quarantinedClips ?? 0 }})
      </button>
    </div>

    <!-- Clip Cards Grid -->
    <div class="cards-grid">
      <div
        v-for="clip in clips"
        :key="clip.clipId"
        class="lake-card"
        :class="clip.curation?.route"
      >
        <div class="lake-card-top">
          <span class="route-badge" :class="clip.curation?.route">
            {{
              clip.curation?.route === 'labeled_pool'
                ? 'L2 精标池'
                : clip.curation?.route === 'self_supervised_stream'
                  ? '自监督无标流'
                  : 'L1 熔断隔离'
            }}
          </span>
          <span class="origin-tag">{{ clip.origin }}</span>
          <code class="score-pill">价值分 {{ clip.curation?.acquisitionScore.toFixed(2) }}</code>
        </div>

        <h3>{{ clip.title }}</h3>
        <p class="desc">{{ clip.sceneDescription }}</p>

        <div class="meta-table">
          <div><span>Clip ID:</span> <code>{{ clip.clipId }}</code></div>
          <div><span>绑定标定:</span> <code>{{ clip.calibId }}</code></div>
          <div>
            <span>动态外参漂移:</span>
            <strong :class="{ danger: clip.healthGate.dynamicExtrinsicDriftDeg > 0.35 }">
              {{ clip.healthGate.dynamicExtrinsicDriftDeg.toFixed(2) }}°
            </strong>
          </div>
          <div><span>地理网格 (防泄露):</span> <code>{{ clip.geoCellId }}</code></div>
        </div>

        <div class="tag-row">
          <span v-for="tag in clip.sceneTags" :key="tag" class="scene-tag">{{ tag }}</span>
        </div>

        <p class="rationale-box">{{ clip.curation?.rationale }}</p>

        <div class="card-footer">
          <button
            :disabled="clip.healthGate.status !== 'healthy'"
            class="primary-btn"
            @click="openInStudio(clip.clipId)"
          >
            {{
              clip.healthGate.status !== 'healthy'
                ? '已熔断禁入 L2 工作台'
                : '进入 4D + VLA 标注工作台'
            }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

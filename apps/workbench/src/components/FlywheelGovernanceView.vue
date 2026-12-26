<script setup lang="ts">
import { ref } from 'vue'
import { usePlatformStore } from '../state/usePlatformStore'

const store = usePlatformStore()
const slicePrompt = ref('雨夜 逆光 两轮车 横穿')
const sliceTagsInput = ref('rain_night, backlight, two_wheeler, crossing')
const regressedScore = ref(0.51)

async function fireEvalFeedback() {
  const tags = sliceTagsInput.value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  await store.triggerEvalFailureSlice({
    sliceId: `slice-${Date.now().toString(36)}`,
    studentModelId: 'student-e2e-vla-v1.8',
    queryPrompt: slicePrompt.value,
    requiredTags: tags,
    metricName: 'VRU_Night_Recall',
    baselineScore: 0.84,
    regressedScore: regressedScore.value,
    severity: 'critical',
  })
}
</script>

<template>
  <section class="page-view">
    <div class="page-header">
      <div>
        <h2>L4 训练评测双速飞轮 &amp; L5 横切治理（FinOps 成本账本 / 双时态审计）</h2>
        <p class="subtitle">
          开闭环评测发现退化切片后：快闭环（小时级）直接回 L1 数据湖存量池提权补标；慢闭环（周级）自动合成车端 OTA 动态触发规则下发车队。
        </p>
      </div>
    </div>

    <!-- Top KPI Metrics Strip -->
    <div v-if="store.state.bootstrap" class="kpi-strip">
      <div class="kpi-box">
        <span>AI 免标自动放行率</span>
        <strong>{{ (store.state.bootstrap.metrics.autoPassRate * 100).toFixed(0) }}%</strong>
      </div>
      <div class="kpi-box">
        <span>待处理人工残差任务</span>
        <strong>{{ store.state.bootstrap.metrics.openTasks }}</strong>
      </div>
      <div class="kpi-box">
        <span>QA 驳回返修率</span>
        <strong>{{ (store.state.bootstrap.metrics.reworkRate * 100).toFixed(0) }}%</strong>
      </div>
      <div class="kpi-box">
        <span>GPU 重建/预标总成本</span>
        <strong>${{ store.state.bootstrap.metrics.totalGpuCostUsd.toFixed(2) }}</strong>
      </div>
      <div class="kpi-box">
        <span>人工残差校验总成本</span>
        <strong>${{ store.state.bootstrap.metrics.totalHumanCostUsd.toFixed(2) }}</strong>
      </div>
      <div class="kpi-box">
        <span>在途车端 OTA 触发器</span>
        <strong>{{ store.state.bootstrap.metrics.activeFleetTriggersCount }}</strong>
      </div>
    </div>

    <div class="two-col-layout">
      <!-- Left: L4 Eval Failure Slice Simulator & OTA Dynamic Fleet Triggers -->
      <div class="col-panel">
        <div class="section-card highlight-card">
          <h3>L4 评测门禁退化切片回流模拟器（触发快慢双闭环）</h3>
          <p class="desc">
            模拟端到端模型在回归评测中暴露「雨夜逆光两轮车横穿」Badcase：系统将自动把存量湖中处于自监督无标流的
            <code>clip-lake-rain-ebike</code> 提权拉入 L2 跑 4D 预标并生成人工复核任务，同时生成车队 OTA 触发策略。
          </p>
          <div class="release-form">
            <label class="field-col">
              <span>评测退化场景语义描述 (VLM Query)</span>
              <input v-model="slicePrompt" />
            </label>
            <label class="field-col">
              <span>关联场景标签 (逗号分隔)</span>
              <input v-model="sliceTagsInput" />
            </label>
            <button class="primary-btn" @click="fireEvalFeedback">
              触发 L4 评测失败回流（云端快闭环 + 车端慢闭环）
            </button>
          </div>
        </div>

        <div class="section-card">
          <h3>车端动态定向采集规则 (OTA Fleet Triggers)</h3>
          <div
            v-if="(store.state.bootstrap?.fleetTriggers.length ?? 0) === 0"
            class="muted-note"
          >
            暂无新增动态触发器，点击上方按钮模拟 L4 评测退化下发。
          </div>
          <div
            v-for="trig in store.state.bootstrap?.fleetTriggers"
            :key="trig.ruleId"
            class="trigger-card"
          >
            <div class="commit-head">
              <strong>{{ trig.version }}</strong>
              <code>{{ trig.ruleId }}</code>
              <span class="leakage-badge pass">每日配额 {{ trig.dailyQuotaClips }} Clips</span>
            </div>
            <p><code>{{ trig.edgeQueryExpression }}</code></p>
            <div class="tag-row">
              <span v-for="t in trig.targetSceneTags" :key="t" class="scene-tag">{{ t }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Right: L5 Bitemporal Audit Log (TransformRun) -->
      <div class="col-panel">
        <div class="section-card">
          <h3>L5 双时态血缘与审计流 (TransformRun Lineage)</h3>
          <div class="audit-list">
            <div
              v-for="a in store.state.bootstrap?.audits"
              :key="a.runId"
              class="audit-row"
            >
              <div class="audit-meta">
                <span class="stage-pill">{{ a.stage }}</span>
                <code>{{ a.actorId }}</code>
                <code v-if="a.clipId">{{ a.clipId }}</code>
              </div>
              <p>{{ a.summary }}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

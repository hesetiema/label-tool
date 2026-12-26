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

    <!-- Strictly Focused 3 Core Metrics Strip -->
    <div v-if="store.state.bootstrap?.coreMetrics" class="kpi-strip" style="grid-template-columns: repeat(3, 1fr)">
      <div class="kpi-box">
        <span>1. 每帧有效耗时 (s/帧)</span>
        <strong>{{ store.state.bootstrap.coreMetrics.effectiveSecPerFrame.toFixed(2) }} s/帧</strong>
        <small>已审 {{ store.state.bootstrap.coreMetrics.reviewedFrames }} 帧 · 待审预标轨迹 {{ store.state.bootstrap.coreMetrics.pendingPrelabelTracks }} 条</small>
      </div>
      <div class="kpi-box">
        <span>2. 返修率 (%)</span>
        <strong>{{ (store.state.bootstrap.coreMetrics.reworkRate * 100).toFixed(1) }}%</strong>
        <small>返修 {{ store.state.bootstrap.coreMetrics.reworkedTasks }} / 已提交 {{ store.state.bootstrap.coreMetrics.totalSubmittedTasks }} 任务</small>
      </div>
      <div class="kpi-box">
        <span>3. 一致性 (BEV IoU / F1 / κ)</span>
        <strong>{{ (store.state.bootstrap.coreMetrics.consistencyScore * 100).toFixed(1) }}%</strong>
        <small>
          IoU {{ store.state.bootstrap.coreMetrics.consistencyDetail.meanBevIoU }} ·
          F1 {{ store.state.bootstrap.coreMetrics.consistencyDetail.detectionF1 }} ·
          κ {{ store.state.bootstrap.coreMetrics.consistencyDetail.cohenKappa }}
        </small>
      </div>
    </div>

    <div class="two-col-layout">
      <!-- Left: Correction Diff Feedback Retrain & L4 Eval Failure Slice Simulator -->
      <div class="col-panel">
        <div class="section-card highlight-card">
          <h3>闭环回流：Diff(auto/prelabel, verified/main) 再训预标注模型</h3>
          <p class="desc">
            汇总已仲裁合入 <code>verified/main</code> 的接受 / 修改 / 拒绝 / 补标差量记录，注册新版不可变教师模型（v3.5+），并可回工作台重跑预标注验证闭环。
          </p>
          <button class="primary-btn" @click="store.runFeedbackRetrain()">
            执行差量回流再训预标注模型 (已产出 {{ store.state.bootstrap?.feedbackBatches.length ?? 0 }} 批)
          </button>
          <div
            v-for="fb in store.state.bootstrap?.feedbackBatches"
            :key="fb.batchId"
            class="trigger-card"
          >
            <div class="commit-head">
              <strong>{{ fb.sourceTeacherModelId }} → {{ fb.nextTeacherModelId }}</strong>
              <code>{{ fb.batchId }}</code>
            </div>
            <p>
              接受 {{ fb.summary.accepted }} · 修改 {{ fb.summary.modified }} · 拒绝
              {{ fb.summary.rejected }} · 补标 {{ fb.summary.humanAdded }} · 回流前一致性
              {{ (fb.summary.avgConsistencyBefore * 100).toFixed(1) }}%
            </p>
          </div>
        </div>

        <div class="section-card">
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

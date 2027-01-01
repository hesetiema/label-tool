<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { InstructionSegment, ResidualIssue, VlaIntentTag } from '@label-platform/kernel'
import { usePlatformStore } from '../state/usePlatformStore'

const store = usePlatformStore()
const activeTab = ref<'triage' | 'residuals' | 'vla' | 'qa'>('triage')

const pendingBoxes = computed(() =>
  store.frameBoxes.value.filter((b) => !b.reviewState || b.reviewState === 'pending'),
)
const totalFrameTracks = computed(() => store.frameBoxes.value.length)

const rejectReasonCode = ref('QA_GEOMETRY_OR_VLA_DEFECT')
const reviewComment = ref('4D 轨迹平滑度与 VLA 动作区间对齐检验合格')

const editingVla = ref<InstructionSegment | null>(null)

watch(
  () => store.state.workspace?.snapshot.vla.instructionSegments,
  (segs) => {
    if (segs && segs.length > 0) {
      editingVla.value = JSON.parse(JSON.stringify(segs[0])) as InstructionSegment
    } else {
      editingVla.value = null
    }
  },
  { immediate: true, deep: true },
)

const gate = computed(() => store.state.workspace?.gateReport)
const task = computed(() => store.state.workspace?.task)
const categories = computed(() =>
  Object.values(store.state.workspace?.ontology.categories ?? {}),
)

function reviewStateLabel(state?: string): string {
  if (state === 'accepted') return '已接受'
  if (state === 'modified') return '已修改'
  if (state === 'rejected') return '已拒绝'
  return '待审'
}

function focusIssue(iss: ResidualIssue) {
  if (!store.state.workspace) return
  const idx = store.state.workspace.clip.timeline.findIndex(
    (f) => Math.abs(f.timestampMs - iss.timestampMs) <= 260,
  )
  if (idx >= 0) void store.setFrame(idx)
  if (iss.targetRef.domain === 'track') {
    store.setSelectedTracks([iss.targetRef.id])
  } else if (iss.targetRef.domain === 'vla' || iss.targetRef.domain === 'cot') {
    activeTab.value = 'vla'
  }
}

async function changeSelectedCategory(category: string) {
  const box = store.selectedPrimaryBox.value
  if (!box) return
  const rule = store.state.workspace?.ontology.categories[category]
  await store.commitOps(
    [
      {
        op: 'UPDATE_TRACK_META',
        trackId: box.trackId,
        category,
        canonicalSize: rule ? [...rule.defaultSize] : undefined,
      },
    ],
    { message: `修改轨迹 ${box.trackId} 类别为 ${category}` },
  )
}

async function deleteSelectedTrack() {
  const box = store.selectedPrimaryBox.value
  if (!box) return
  await store.commitOps([{ op: 'DELETE_TRACK', trackId: box.trackId }], {
    message: `删除误检轨迹 ${box.trackId}`,
  })
  store.setSelectedTracks([])
}

async function submitVlaEdit() {
  if (!editingVla.value) return
  await store.saveVlaSegment(editingVla.value)
}

const intentOptions: VlaIntentTag[] = [
  'nudge_left',
  'nudge_right',
  'lane_change_left',
  'lane_change_right',
  'yield_stop',
  'accelerate_pass',
  'cruise_follow',
]
</script>

<template>
  <aside v-if="store.state.workspace" class="right-inspector">
    <!-- Gate Decision Status Header -->
    <div class="gate-banner" :class="gate?.decision.toLowerCase()">
      <div class="gate-title">
        <span class="badge">{{ gate?.decision }}</span>
        <span>
          未决 Blocker: <strong>{{ gate?.metrics.unresolvedBlockerCount ?? 0 }}</strong> ·
          平均置信度: <strong>{{ ((gate?.metrics.meanTrackConfidence ?? 1) * 100).toFixed(0) }}%</strong>
        </span>
      </div>
      <div class="branch-meta">
        分支: <code>{{ store.state.activeBranch || 'verified/main' }}</code> ·
        Commit: <code>{{ store.state.workspace.activeCommitHash.slice(0, 8) }}</code>
      </div>
    </div>

    <!-- Sub-Navigation Tabs -->
    <div class="panel-tabs">
      <button :class="{ active: activeTab === 'triage' }" @click="activeTab = 'triage'">
        核验({{ pendingBoxes.length }}/{{ totalFrameTracks }})
      </button>
      <button :class="{ active: activeTab === 'residuals' }" @click="activeTab = 'residuals'">
        残差({{ store.openIssues.value.length }})
      </button>
      <button :class="{ active: activeTab === 'vla' }" @click="activeTab = 'vla'">
        VLA
      </button>
      <button :class="{ active: activeTab === 'qa' }" @click="activeTab = 'qa'">
        仲裁
      </button>
    </div>

    <!-- Tab 0 (Default Wireframe Zones 5 + 6): Unified Prelabel 3-State Confirmation + Objects & Compact Attributes -->
    <div v-if="activeTab === 'triage'" class="panel-body">
      <div class="card-header">
        <strong>预标注待确认</strong>
        <span class="muted-count">待确认 {{ pendingBoxes.length }} / {{ totalFrameTracks }}</span>
      </div>

      <div class="prelabel-queue">
        <div
          v-for="b in store.frameBoxes.value.slice(0, 6)"
          :key="b.trackId"
          class="prelabel-card"
          :class="{ selected: store.state.selectedTrackIds.includes(b.trackId) }"
          @click="store.setSelectedTracks([b.trackId])"
        >
          <div class="pl-row-top">
            <span class="pl-name">
              {{ store.state.workspace.ontology.categories[b.category]?.displayName.split(' ')[0] ?? b.category }}
              · {{ b.confidence.toFixed(2) }}
              <small v-if="b.confidence < 0.78" class="low-conf-tag">低置信</small>
            </span>
            <span
              class="pl-pill"
              :class="b.reviewState === 'accepted' ? 'ok' : b.reviewState === 'modified' ? 'info' : b.reviewState === 'rejected' ? 'bad' : 'warn'"
            >
              {{ reviewStateLabel(b.reviewState) }}
            </span>
          </div>
          <div class="pl-btn-row" @click.stop>
            <button
              :class="{ active: b.reviewState === 'accepted' }"
              :disabled="store.state.userRole === 'qa_reviewer'"
              @click="store.applyLocalOps([{ op: 'REVIEW_PRELABEL_TRACK', trackId: b.trackId, decision: 'accepted', actorId: store.state.actorId }], `接受预标注 (${b.trackId})`)"
            >
              接受 Tab
            </button>
            <button
              :class="{ active: b.reviewState === 'modified' }"
              :disabled="store.state.userRole === 'qa_reviewer'"
              @click="store.setSelectedTracks([b.trackId])"
            >
              修改 E
            </button>
            <button
              class="danger-btn"
              :disabled="store.state.userRole === 'qa_reviewer'"
              @click="store.openRejectPicker(b.trackId)"
            >
              拒绝 X
            </button>
          </div>
        </div>
      </div>
      <div class="muted-hint">Tab 接受并跳下个 · E 精修 · X 拒绝（必选原因 1–5）</div>

      <div class="card-header" style="margin-top: 6px">
        <strong>对象与属性 ({{ totalFrameTracks }})</strong>
        <button @click="store.triggerPrelabel()">重跑预标</button>
      </div>

      <div v-if="store.selectedPrimaryBox.value" class="selected-box-card compact">
        <div class="card-header">
          <strong># {{ store.selectedPrimaryBox.value.trackId }}</strong>
          <button
            class="danger-btn"
            :disabled="store.state.userRole === 'qa_reviewer'"
            @click="deleteSelectedTrack"
          >
            删除
          </button>
        </div>

        <label class="field-row">
          <span>类别 (1–9)</span>
          <select
            :value="store.selectedPrimaryBox.value.category"
            :disabled="store.state.userRole === 'qa_reviewer'"
            @change="changeSelectedCategory(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="(c, idx) in categories" :key="c.category" :value="c.category">
              {{ idx + 1 }}. {{ c.displayName }}
            </option>
          </select>
        </label>

        <div class="compact-attr-grid">
          <span class="attr-k">状态</span>
          <span>{{ reviewStateLabel(store.selectedPrimaryBox.value.reviewState) }}</span>
          <span class="attr-k">可见性</span>
          <span>{{ store.selectedPrimaryBox.value.visibility }}</span>
          <span class="attr-k">运动</span>
          <span>{{ store.selectedPrimaryBox.value.velocityMps > 0.3 ? `${store.selectedPrimaryBox.value.velocityMps} m/s` : '静止' }}</span>
          <span class="attr-k">朝向</span>
          <span>{{ ((store.selectedPrimaryBox.value.yaw * 180) / Math.PI).toFixed(1) }}°</span>
          <span class="attr-k">尺寸</span>
          <span>{{ store.selectedPrimaryBox.value.size.map((n) => n.toFixed(1)).join('×') }}m</span>
          <span class="attr-k">帧态</span>
          <span>{{ store.selectedPrimaryBox.value.isKeyframe ? '关键帧' : '插值帧' }}</span>
        </div>
      </div>

      <div class="track-list compact">
        <div
          v-for="b in store.frameBoxes.value"
          :key="b.trackId"
          class="track-item"
          :class="{ selected: store.state.selectedTrackIds.includes(b.trackId) }"
          @click="store.setSelectedTracks([b.trackId])"
        >
          <span
            class="cat-dot"
            :style="{
              background: store.state.workspace.ontology.categories[b.category]?.colorHex ?? '#5ba4f5',
            }"
          ></span>
          <div class="track-info">
            <strong># {{ b.trackId }}</strong>
            <small>{{ b.category }} · {{ (b.confidence * 100).toFixed(0) }}%</small>
          </div>
          <span
            class="pl-pill"
            :class="b.reviewState === 'accepted' ? 'ok' : b.reviewState === 'modified' ? 'info' : 'warn'"
          >
            {{ reviewStateLabel(b.reviewState) }}
          </span>
        </div>
      </div>
    </div>

    <!-- Tab 1: Residual Issues Queue -->
    <div v-else-if="activeTab === 'residuals'" class="panel-body">
      <div v-if="store.openIssues.value.length === 0" class="empty-clean-card">
        <h4>所有门禁残差已清零</h4>
        <p>物理几何、4D 动力学、跨任务一致性与 VLA 动作符号校验全部通过。</p>
        <button
          v-if="task && task.status !== 'approved' && task.status !== 'submitted_for_review'"
          class="primary-btn full-width"
          @click="store.commitOps([], { submitForReview: true, message: '残差清零提审 QA' })"
        >
          提交至 QA 复核仲裁
        </button>
      </div>

      <div
        v-for="iss in gate?.residualIssues"
        :key="iss.issueId"
        class="issue-card"
        :class="[iss.severity, { resolved: iss.resolution && iss.resolution.status !== 'open' }]"
      >
        <div class="issue-head">
          <span class="sev-pill">{{ iss.severity.toUpperCase() }}</span>
          <code>{{ iss.ruleCode }}</code>
          <span class="ts-pill">@{{ iss.timestampMs }}ms</span>
        </div>
        <p class="issue-msg">{{ iss.message }}</p>
        <div class="issue-actions">
          <button @click="focusIssue(iss)">定位 3D 锚点</button>
          <button
            v-if="!iss.resolution || iss.resolution.status === 'open'"
            class="fix-btn"
            @click="store.applyIssueSuggestedFix(iss)"
          >
            {{ iss.suggestedOps?.length ? '一键采纳 AI 修复' : '人工确认放行' }}
          </button>
          <span v-else class="resolved-tag">已解决 ({{ iss.resolution.status }})</span>
        </div>
      </div>
    </div>

    <!-- Tab 3: VLA Instruction-Action Alignment, CoT & RLHF Preference -->
    <div v-else-if="activeTab === 'vla'" class="panel-body">
      <div v-if="editingVla" class="vla-editor-card">
        <h4>VLA 语言指令—动作对齐</h4>
        <label class="field-col">
          <span>自然语言驾驶指令</span>
          <textarea v-model="editingVla.instructionText" rows="2"></textarea>
        </label>
        <label class="field-row">
          <span>意图标签</span>
          <select v-model="editingVla.intentTag">
            <option v-for="tag in intentOptions" :key="tag" :value="tag">{{ tag }}</option>
          </select>
        </label>
        <div class="span-inputs">
          <label>
            <span>执行起点 (ms)</span>
            <input v-model.number="editingVla.executionSpanMs[0]" type="number" step="500" />
          </label>
          <label>
            <span>执行终点 (ms)</span>
            <input v-model.number="editingVla.executionSpanMs[1]" type="number" step="500" />
          </label>
        </div>
        <div class="grounding-box">
          <span>4D 世界实体锚定 (Grounding Refs):</span>
          <div class="chip-wrap">
            <code v-for="g in editingVla.groundingRefs" :key="g.refId">
              {{ g.role }} → {{ g.refId }}
            </code>
          </div>
        </div>
        <button class="primary-btn full-width" @click="submitVlaEdit">
          保存 VLA 对齐并过门禁重验
        </button>
      </div>
      <p v-else class="muted-note">当前样本无 VLA 语言对齐段。</p>

      <div
        v-for="cot in store.state.workspace.snapshot.vla.reasoningChains"
        :key="cot.chainId"
        class="vla-editor-card"
      >
        <h4>驾驶因果思维链 CoT ({{ cot.riskLevel.toUpperCase() }})</h4>
        <p class="issue-msg">{{ cot.rationaleText }}</p>
        <div class="chip-wrap">
          <code v-for="eid in cot.salientEntityIds" :key="eid">{{ eid }}</code>
        </div>
      </div>

      <div
        v-for="pref in store.state.workspace.snapshot.vla.preferenceComparisons"
        :key="pref.comparisonId"
        class="vla-editor-card"
      >
        <h4>RLHF / DPO 规划轨迹偏好排序</h4>
        <div v-for="(cid, idx) in pref.preferredOrder" :key="cid" class="pref-row">
          <span class="rank-badge">#{{ idx + 1 }}</span>
          <span>{{ pref.candidates.find((c) => c.candidateId === cid)?.label }}</span>
        </div>
      </div>
    </div>

    <!-- Tab 4: Task Lease, Re-Gate Submission & QA Arbitration -->
    <div v-else-if="activeTab === 'qa'" class="panel-body">
      <div v-if="task" class="vla-editor-card">
        <h4>编排任务单: {{ task.taskId }}</h4>
        <div class="kv-grid">
          <div>状态: <strong>{{ task.status }}</strong></div>
          <div>技能路由: <code>{{ task.skillRequired }}</code></div>
          <div>当前轮次: Attempt #{{ task.attempt }}</div>
          <div>计价预算: {{ task.budgetUnits }} 残差单元</div>
          <div v-if="task.lease">租约持有人: {{ task.lease.assigneeId }}</div>
        </div>

        <div v-if="store.state.userRole === 'annotator'" class="stack-btns">
          <button @click="store.claimCurrentTask()">领取 / 续期任务租约</button>
          <button
            class="primary-btn"
            :disabled="task.status === 'approved'"
            @click="store.commitOps([], { submitForReview: true, message: '标注员提交复核' })"
          >
            提交复核（强制二次过自动门禁）
          </button>
        </div>

        <div v-else class="qa-arbitration-box">
          <h5>QA 交叉复核与仲裁裁决</h5>
          <textarea v-model="reviewComment" rows="2" placeholder="填写复核意见"></textarea>
          <input v-model="rejectReasonCode" placeholder="驳回原因码" />
          <div class="qa-btn-row">
            <button
              class="primary-btn"
              @click="store.arbitrateCurrentTask('approve', reviewComment)"
            >
              仲裁通过 → 合入 verified/main
            </button>
            <button
              class="danger-btn"
              @click="store.arbitrateCurrentTask('reject', reviewComment, rejectReasonCode)"
            >
              驳回返修 (New Attempt)
            </button>
          </div>
        </div>

        <div v-if="task.reviewHistory.length > 0" class="review-history">
          <h5>历史仲裁记录</h5>
          <div v-for="(rh, i) in task.reviewHistory" :key="i" class="rh-item">
            <strong>#{{ rh.attempt }} {{ rh.verdict.toUpperCase() }}</strong> by {{ rh.reviewerId }}:
            {{ rh.comment }}
          </div>
        </div>
      </div>
      <div v-else class="empty-clean-card">
        <h4>高置信自动免标入库</h4>
        <p>该样本在 L2 自动质检门禁直接判定为 AUTO_APPROVE，无需人工派单已合入 verified/main。</p>
      </div>
    </div>
  </aside>
</template>

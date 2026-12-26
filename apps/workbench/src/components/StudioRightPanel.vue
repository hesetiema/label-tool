<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { InstructionSegment, ResidualIssue, VlaIntentTag } from '@label-platform/kernel'
import { usePlatformStore } from '../state/usePlatformStore'

const store = usePlatformStore()
const activeTab = ref<'residuals' | 'tracks' | 'vla' | 'qa'>('residuals')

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
      <button :class="{ active: activeTab === 'residuals' }" @click="activeTab = 'residuals'">
        残差({{ store.openIssues.value.length }})
      </button>
      <button :class="{ active: activeTab === 'tracks' }" @click="activeTab = 'tracks'">
        4D对象({{ store.frameBoxes.value.length }})
      </button>
      <button :class="{ active: activeTab === 'vla' }" @click="activeTab = 'vla'">
        VLA/偏好
      </button>
      <button :class="{ active: activeTab === 'qa' }" @click="activeTab = 'qa'">
        派单/仲裁
      </button>
    </div>

    <!-- Tab 1: Residual Issues Queue -->
    <div v-if="activeTab === 'residuals'" class="panel-body">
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

    <!-- Tab 2: 4D Tracks & Prelabel Accept / Modify / Reject -->
    <div v-else-if="activeTab === 'tracks'" class="panel-body">
      <div class="card-header">
        <strong>预标复核与 4D 对象</strong>
        <button @click="store.triggerPrelabel()">重跑预标注</button>
      </div>

      <div v-if="store.selectedPrimaryBox.value" class="selected-box-card">
        <div class="card-header">
          <strong>当前选中: {{ store.selectedPrimaryBox.value.trackId }}</strong>
          <button class="danger-btn" @click="deleteSelectedTrack">删除轨迹</button>
        </div>

        <div class="issue-actions" style="margin-bottom: 8px">
          <button
            class="fix-btn"
            @click="store.triagePrelabelTrack(store.selectedPrimaryBox.value.trackId, 'accepted')"
          >
            接受 (A)
          </button>
          <button @click="store.autoFitSelectedBox()">修改/贴合</button>
          <button
            class="danger-btn"
            @click="store.triagePrelabelTrack(store.selectedPrimaryBox.value.trackId, 'rejected')"
          >
            拒绝 (X)
          </button>
        </div>

        <label class="field-row">
          <span>本体类别</span>
          <select
            :value="store.selectedPrimaryBox.value.category"
            @change="changeSelectedCategory(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="c in categories" :key="c.category" :value="c.category">
              {{ c.displayName }}
            </option>
          </select>
        </label>

        <div class="kv-grid">
          <div>复核状态: <strong>{{ reviewStateLabel(store.selectedPrimaryBox.value.reviewState) }}</strong></div>
          <div>位置 (m): {{ store.selectedPrimaryBox.value.center.map((n) => n.toFixed(2)).join(', ') }}</div>
          <div>尺寸 (L×W×H): {{ store.selectedPrimaryBox.value.size.map((n) => n.toFixed(2)).join(' × ') }}</div>
          <div>航向角 Yaw: {{ ((store.selectedPrimaryBox.value.yaw * 180) / Math.PI).toFixed(1) }}°</div>
          <div>速度: {{ store.selectedPrimaryBox.value.velocityMps }} m/s</div>
          <div>帧状态: {{ store.selectedPrimaryBox.value.isKeyframe ? '稀疏关键帧' : '4D插值帧' }}</div>
          <div>可见性: {{ store.selectedPrimaryBox.value.visibility }}</div>
        </div>
      </div>

      <div class="track-list">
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
              background: store.state.workspace.ontology.categories[b.category]?.colorHex ?? '#38bdf8',
            }"
          ></span>
          <div class="track-info">
            <strong>{{ b.trackId }} [{{ reviewStateLabel(b.reviewState) }}]</strong>
            <small>{{ b.category }} · conf {{ (b.confidence * 100).toFixed(0) }}%</small>
          </div>
          <div class="issue-actions" style="margin-left: auto" @click.stop>
            <button @click="store.triagePrelabelTrack(b.trackId, 'accepted')">A</button>
            <button class="danger-btn" @click="store.triagePrelabelTrack(b.trackId, 'rejected')">X</button>
          </div>
          <span v-if="store.issueTrackIds.value.has(b.trackId)" class="warn-dot" title="存在待办残差">!</span>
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

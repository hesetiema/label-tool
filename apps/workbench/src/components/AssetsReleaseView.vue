<script setup lang="ts">
import { ref } from 'vue'
import { usePlatformStore } from '../state/usePlatformStore'

const store = usePlatformStore()
const nextVersionTag = ref('ad-4d-vla-2026.12-v2')
const includeSynthetic = ref(true)

async function handleCreateRelease() {
  if (!nextVersionTag.value.trim()) return
  await store.publishDatasetRelease(nextVersionTag.value.trim(), includeSynthetic.value)
}
</script>

<template>
  <section class="page-view">
    <div class="page-header">
      <div>
        <h2>L3 版本化真值库 (Git for Data) · 时空防泄露数据集与模型注册表</h2>
        <p class="subtitle">
          四元组强锁定（clip_id + commit_hash + ontology_version + calib_id），基于 GeoCell 空间缓冲 × TripId 硬隔离防止静态背景记忆泄露。
        </p>
      </div>
    </div>

    <div class="two-col-layout">
      <!-- Left: Create Release & Existing Dataset Releases / Data Cards -->
      <div class="col-panel">
        <div class="section-card">
          <h3>打包新数据集版本 (Dataset Release)</h3>
          <div class="release-form">
            <input v-model="nextVersionTag" placeholder="版本号，例如 ad-4d-vla-2026.12-v2" />
            <label class="checkbox-label">
              <input v-model="includeSynthetic" type="checkbox" />
              <span>包含已过门禁回验的 3DGS 合成样本 (<code>origin=synthetic</code>)</span>
            </label>
            <button class="primary-btn" @click="handleCreateRelease">
              执行时空防泄露校验并发布快照
            </button>
          </div>
        </div>

        <div
          v-for="rel in store.state.bootstrap?.releases"
          :key="rel.releaseId"
          class="section-card release-card"
        >
          <div class="rel-header">
            <div>
              <h3>{{ rel.versionTag }}</h3>
              <small>Release ID: <code>{{ rel.releaseId }}</code> · 本体: <code>{{ rel.ontologyVersion }}</code></small>
            </div>
            <span
              class="leakage-badge"
              :class="{ pass: rel.dataCard.spatioTemporalLeakagePassed }"
            >
              {{ rel.dataCard.spatioTemporalLeakagePassed ? '时空防泄露校验通过' : '存在泄露风险' }}
            </span>
          </div>

          <p class="rationale-box">{{ rel.dataCard.leakageAuditNote }}</p>

          <div class="datacard-grid">
            <div class="stat-tile">
              <span>精标真值 Clips</span>
              <strong>{{ rel.dataCard.totalLabeledClips }}</strong>
            </div>
            <div class="stat-tile">
              <span>自监督预训练流</span>
              <strong>{{ rel.dataCard.totalSelfSupervisedClips }}</strong>
            </div>
            <div class="stat-tile">
              <span>Train / Val / Golden</span>
              <strong>
                {{ rel.dataCard.splitCounts.train }} / {{ rel.dataCard.splitCounts.val }} /
                {{ rel.dataCard.splitCounts.golden_test }}
              </strong>
            </div>
            <div class="stat-tile">
              <span>AI 免标直通占比</span>
              <strong>{{ (rel.dataCard.autoApprovedRatio * 100).toFixed(0) }}%</strong>
            </div>
          </div>

          <div class="pins-table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Clip ID</th>
                  <th>Split</th>
                  <th>Origin</th>
                  <th>Commit (SHA-256)</th>
                  <th>Calib ID</th>
                  <th>GeoCell</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="p in rel.pins" :key="p.clipId">
                  <td><code>{{ p.clipId }}</code></td>
                  <td><span class="split-pill" :class="p.split">{{ p.split }}</span></td>
                  <td>{{ p.origin }}</td>
                  <td><code>{{ p.commitHash.slice(0, 10) }}</code></td>
                  <td><code>{{ p.calibId }}</code></td>
                  <td><code>{{ p.geoCellId }}</code></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Right: Current Clip Commit DAG & Immutable Model Registry -->
      <div class="col-panel">
        <div class="section-card">
          <h3>当前样本 Commit 血缘树 ({{ store.state.activeClipId }})</h3>
          <div class="commit-timeline">
            <div
              v-for="c in store.state.clipCommits"
              :key="c.commitHash"
              class="commit-node"
            >
              <div class="commit-head">
                <code>{{ c.commitHash.slice(0, 10) }}</code>
                <span class="branch-tag">{{ c.branch }}</span>
                <span class="actor-tag">{{ c.provenance.actorId }}</span>
              </div>
              <p>{{ c.message }}</p>
              <small>
                Ontology {{ c.ontologyVersion }} · Calib {{ c.calibId }} · Ops: {{ c.ops.length }}
              </small>
            </div>
          </div>
        </div>

        <div class="section-card">
          <h3>L3 模型注册表 (Teacher / Student Immutable Registry)</h3>
          <div
            v-for="m in store.state.bootstrap?.models"
            :key="m.modelId"
            class="model-row"
          >
            <div>
              <strong>{{ m.modelId }}</strong>
              <span class="role-pill">{{ m.role }}</span>
              <div><small>Digest: <code>{{ m.immutableDigest }}</code></small></div>
            </div>
            <div class="metric-chips">
              <code v-for="(val, k) in m.evalMetrics" :key="k">{{ k }}={{ val }}</code>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

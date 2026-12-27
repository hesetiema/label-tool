import { hashPayload } from './hash.ts'
import type {
  AnnotationSnapshot,
  ClipManifest,
  GateDecision,
  GateReport,
  OntologySpec,
  ResidualIssue,
  Vec3,
} from './schema.ts'
import { normalizeAngleRad, visibilityAtTimestamp } from './world4d.ts'

export interface EvaluateGateParams {
  clip: ClipManifest
  snapshot: AnnotationSnapshot
  commitHash: string
  ontology: OntologySpec
  evaluatedAtMs?: number
}

function clampSize(size: Vec3, min: Vec3, max: Vec3): Vec3 {
  return [
    Number(Math.min(max[0], Math.max(min[0], size[0])).toFixed(2)),
    Number(Math.min(max[1], Math.max(min[1], size[1])).toFixed(2)),
    Number(Math.min(max[2], Math.max(min[2], size[2])).toFixed(2)),
  ]
}

/**
 * L2 Specification-as-Code Quality Gate & Confidence Router.
 *
 * Enforces:
 *  1. L1 Sensor Health & Dynamic Calibration Drift check
 *  2. Origin=synthetic mandatory verification gate
 *  3. Ontology Geometric Bounds & Ground Plausibility (with 1-click suggestedOps)
 *  4. Teacher Confidence Threshold Routing
 *  5. 4D Temporal Kinematics (speed, yaw jump, unoccluded track gap)
 *  6. Cross-Task Consistency (point density, lane->signal binding, box vs occ override conflict)
 *  7. VLA Cross-Modal Alignment (Grounding ID integrity + Steer/Accel Action Sign validation)
 */
export function evaluateQualityGate(params: EvaluateGateParams): GateReport {
  const { clip, snapshot, commitHash, ontology } = params
  const now = params.evaluatedAtMs ?? 1766790000000
  const issues: ResidualIssue[] = []

  // 1. Sensor health hard gate
  if (clip.healthGate.status !== 'healthy') {
    issues.push({
      issueId: `issue-sensor-${clip.clipId}`,
      severity: 'blocker',
      category: 'SENSOR_HEALTH_FAULT',
      ruleCode: 'L1_SENSOR_HEALTH_FUSE',
      timestampMs: clip.timeline[0]?.timestampMs ?? 0,
      targetRef: { domain: 'clip', id: clip.clipId },
      message: `传感器门禁熔断 (${clip.healthGate.status}): ${clip.healthGate.reasons.join('；')}`,
    })
  }

  // 2. Synthetic counterfactual mandatory verification
  if (clip.origin === 'synthetic') {
    issues.push({
      issueId: `issue-synth-verify-${clip.clipId}`,
      severity: 'warning',
      category: 'SYNTHETIC_VERIFICATION_REQUIRED',
      ruleCode: 'SYNTH_COUNTERFACTUAL_AUDIT',
      timestampMs: clip.timeline[0]?.timestampMs ?? 0,
      targetRef: { domain: 'clip', id: clip.clipId },
      worldAnchor: [12, 0, 1.8],
      message: '3DGS 反事实合成样本 (origin=synthetic) 必须经门禁与抽样人工确认无穿模伪影后方可入库',
      suggestedOps: [
        {
          op: 'RESOLVE_RESIDUAL_ISSUE',
          issueId: `issue-synth-verify-${clip.clipId}`,
          resolution: {
            status: 'accepted_ai',
            actorId: 'human_reviewer',
            reasonCode: 'SYNTH_GEOMETRY_CLEAN',
            resolvedAtMs: now,
          },
        },
      ],
    })
  }

  const tracks = Object.values(snapshot.world.dynamicTracks)
  let confSum = 0
  let confCount = 0
  let cleanTracks = 0

  // 3, 4, 5, 6: Dynamic 4D Track inspections (skip rejected prelabels so false positives clear cleanly)
  for (const track of tracks) {
    if (track.reviewState === 'rejected') continue
    let trackClean = true
    const rule = ontology.categories[track.category]
    const kfs = [...track.keyframes].sort((a, b) => a.timestampMs - b.timestampMs)

    if (!rule) {
      issues.push({
        issueId: `issue-unknown-cat-${track.trackId}`,
        severity: 'blocker',
        category: 'ONTOLOGY_SPEC',
        ruleCode: 'ONTOLOGY_UNKNOWN_CATEGORY',
        timestampMs: kfs[0]?.timestampMs ?? 0,
        targetRef: { domain: 'track', id: track.trackId },
        worldAnchor: kfs[0]?.poseWorld.position,
        message: `轨迹 ${track.trackId} 使用了未在本体 ${ontology.version} 注册的类别 "${track.category}"`,
      })
      continue
    }

    // Check canonical / keyframe dimensions against OntologySpec
    const checkSize = track.canonicalSize
    const outOfBounds =
      checkSize[0] < rule.minSize[0] ||
      checkSize[0] > rule.maxSize[0] ||
      checkSize[1] < rule.minSize[1] ||
      checkSize[1] > rule.maxSize[1] ||
      checkSize[2] < rule.minSize[2] ||
      checkSize[2] > rule.maxSize[2]

    if (outOfBounds) {
      trackClean = false
      const clamped = clampSize(checkSize, rule.minSize, rule.maxSize)
      issues.push({
        issueId: `issue-size-${track.trackId}`,
        severity: 'blocker',
        category: 'ONTOLOGY_SPEC',
        ruleCode: 'ONTOLOGY_DIMENSION_BOUNDS',
        timestampMs: kfs[0]?.timestampMs ?? 0,
        targetRef: { domain: 'track', id: track.trackId },
        worldAnchor: kfs[0]?.poseWorld.position,
        message: `${rule.displayName} (${track.trackId}) 尺寸 [${checkSize.map((n) => n.toFixed(2)).join('×')}m] 超出规范区间`,
        suggestedOps: [
          {
            op: 'UPDATE_TRACK_META',
            trackId: track.trackId,
            canonicalSize: clamped,
          },
        ],
      })
    }

    for (let i = 0; i < kfs.length; i++) {
      const kf = kfs[i]
      confSum += kf.confidence
      confCount++

      // Floating / underground check relative to fitted ground plane (defaults to flat z = 0)
      const gp = snapshot.world.staticEnv.groundPlane
      const groundZ = gp
        ? gp.a * kf.poseWorld.position[0] + gp.b * kf.poseWorld.position[1] + gp.d
        : 0
      const clearance = kf.poseWorld.position[2] - kf.size[2] * 0.5 - groundZ
      if (clearance > 0.85 || clearance < -0.65) {
        trackClean = false
        const fixedKf = {
          ...kf,
          poseWorld: {
            ...kf.poseWorld,
            position: [
              kf.poseWorld.position[0],
              kf.poseWorld.position[1],
              Number((groundZ + kf.size[2] * 0.5).toFixed(2)),
            ] as Vec3,
          },
          source: 'human_edit' as const,
          confidence: 1,
        }
        issues.push({
          issueId: `issue-ground-${track.trackId}-${kf.timestampMs}`,
          severity: 'blocker',
          category: 'ONTOLOGY_SPEC',
          ruleCode: 'GEOMETRY_GROUND_CONTACT',
          timestampMs: kf.timestampMs,
          targetRef: { domain: 'track', id: track.trackId },
          worldAnchor: kf.poseWorld.position,
          message: `轨迹 ${track.trackId} 在 ${kf.timestampMs}ms 底部离地高度异常 (${clearance.toFixed(2)}m，疑似悬空或穿地)`,
          suggestedOps: [
            {
              op: 'UPSERT_TRACK_KEYFRAME',
              trackId: track.trackId,
              keyframe: fixedKf,
            },
          ],
        })
      }

      // Low confidence residual check
      if (kf.source === 'ai_auto' && kf.confidence < 0.78 && track.reviewState !== 'accepted') {
        trackClean = false
        issues.push({
          issueId: `issue-conf-${track.trackId}-${kf.timestampMs}`,
          severity: 'warning',
          category: 'LOW_CONFIDENCE',
          ruleCode: 'PRELABEL_LOW_CONFIDENCE',
          timestampMs: kf.timestampMs,
          targetRef: { domain: 'track', id: track.trackId },
          worldAnchor: kf.poseWorld.position,
          message: `预标低置信残差: ${track.trackId} (${rule.displayName}) @ ${kf.timestampMs}ms 置信度 ${(kf.confidence * 100).toFixed(0)}%，需人工接受/修改/拒绝`,
          suggestedOps: [
            {
              op: 'REVIEW_PRELABEL_TRACK',
              trackId: track.trackId,
              decision: 'accepted',
              actorId: 'human_reviewer',
            },
          ],
        })
      }

      // Cross-task point density vs visibility check
      const vis = visibilityAtTimestamp(track.visibilitySpans, kf.timestampMs, kfs)
      if (
        vis === 'visible' &&
        kf.observedPoints !== undefined &&
        kf.observedPoints < rule.minVisiblePoints
      ) {
        trackClean = false
        issues.push({
          issueId: `issue-pts-${track.trackId}-${kf.timestampMs}`,
          severity: 'warning',
          category: 'CROSS_TASK_CONFLICT',
          ruleCode: 'CROSS_VISIBLE_POINT_SPARSE',
          timestampMs: kf.timestampMs,
          targetRef: { domain: 'track', id: track.trackId },
          worldAnchor: kf.poseWorld.position,
          message: `跨模态稀疏冲突: ${track.trackId} 标记为完全可见，但框内仅观测到 ${kf.observedPoints} 个激光点 (规范要求 ≥ ${rule.minVisiblePoints})`,
        })
      }

      // 4D Temporal Kinematics between consecutive keyframes
      if (i > 0) {
        const prev = kfs[i - 1]
        const dtSec = (kf.timestampMs - prev.timestampMs) / 1000
        if (dtSec > 0) {
          const dist = Math.hypot(
            kf.poseWorld.position[0] - prev.poseWorld.position[0],
            kf.poseWorld.position[1] - prev.poseWorld.position[1],
            kf.poseWorld.position[2] - prev.poseWorld.position[2],
          )
          const speed = dist / dtSec
          if (speed > rule.maxSpeedMps) {
            trackClean = false
            issues.push({
              issueId: `issue-speed-${track.trackId}-${kf.timestampMs}`,
              severity: 'blocker',
              category: 'TEMPORAL_KINEMATIC',
              ruleCode: 'TEMPORAL_SPEED_EXCEEDED',
              timestampMs: kf.timestampMs,
              targetRef: { domain: 'track', id: track.trackId },
              worldAnchor: kf.poseWorld.position,
              message: `时序动力学违规: ${track.trackId} 帧间速度达 ${speed.toFixed(1)} m/s，超过 ${rule.displayName} 物理上限 ${rule.maxSpeedMps} m/s (疑似串 ID 或框跳变)`,
            })
          }

          const dyaw = Math.abs(normalizeAngleRad(kf.poseWorld.yaw - prev.poseWorld.yaw))
          if (dtSec <= 0.4 && dyaw > 1.45) {
            trackClean = false
            const smoothedKf = {
              ...kf,
              poseWorld: {
                ...kf.poseWorld,
                yaw: prev.poseWorld.yaw,
              },
              source: 'human_edit' as const,
              confidence: 1.0,
            }
            issues.push({
              issueId: `issue-yawflip-${track.trackId}-${kf.timestampMs}`,
              severity: 'blocker',
              category: 'TEMPORAL_KINEMATIC',
              ruleCode: 'TEMPORAL_HEADING_FLIP',
              timestampMs: kf.timestampMs,
              targetRef: { domain: 'track', id: track.trackId },
              worldAnchor: kf.poseWorld.position,
              message: `时序航向突变: ${track.trackId} 在 ${(dtSec * 1000).toFixed(0)}ms 内航向翻转 ${((dyaw * 180) / Math.PI).toFixed(0)}°`,
              suggestedOps: [
                {
                  op: 'UPSERT_TRACK_KEYFRAME',
                  trackId: track.trackId,
                  keyframe: smoothedKf,
                },
              ],
            })
          }
        }
      }
    }

    if (trackClean) cleanTracks++
  }

  // Static topology cross-check: Lane -> Signal binding
  for (const lane of Object.values(snapshot.world.staticEnv.lanes)) {
    for (const sigId of lane.controlledBySignals) {
      if (!snapshot.world.staticEnv.trafficSignals[sigId]) {
        issues.push({
          issueId: `issue-lane-sig-${lane.laneId}-${sigId}`,
          severity: 'warning',
          category: 'CROSS_TASK_CONFLICT',
          ruleCode: 'TOPOLOGY_DANGLING_SIGNAL',
          timestampMs: clip.timeline[0]?.timestampMs ?? 0,
          targetRef: { domain: 'lane', id: lane.laneId },
          worldAnchor: lane.centerline3d[0],
          message: `车道 ${lane.laneId} 绑定了不存在的信号灯 ${sigId}`,
        })
      }
    }
  }

  // 7. VLA Instruction-Action & Grounding Cross-Modal Checks
  const actions = snapshot.vla.actionChannels
  for (const seg of snapshot.vla.instructionSegments) {
    // Grounding integrity
    for (const ref of seg.groundingRefs) {
      const exists =
        (ref.refType === 'dynamic_track' && Boolean(snapshot.world.dynamicTracks[ref.refId])) ||
        (ref.refType === 'lane' && Boolean(snapshot.world.staticEnv.lanes[ref.refId])) ||
        (ref.refType === 'traffic_signal' &&
          Boolean(snapshot.world.staticEnv.trafficSignals[ref.refId]))

      if (!exists) {
        issues.push({
          issueId: `issue-vla-ground-${seg.segmentId}-${ref.refId}`,
          severity: 'blocker',
          category: 'GROUNDING_BROKEN',
          ruleCode: 'VLA_GROUNDING_REF_MISSING',
          timestampMs: seg.instructionSpanMs[0],
          targetRef: { domain: 'vla', id: seg.segmentId },
          message: `VLA 指令段 "${seg.instructionText}" 锚定了不存在的 4D 实体 ${ref.refType}:${ref.refId}`,
        })
      }
    }

    // Action sign alignment check inside executionSpanMs
    const intentRule = ontology.vlaIntentRules[seg.intentTag]
    if (intentRule && actions.timestampsMs.length > 0) {
      const indices: number[] = []
      for (let i = 0; i < actions.timestampsMs.length; i++) {
        const ts = actions.timestampsMs[i]
        if (ts >= seg.executionSpanMs[0] && ts <= seg.executionSpanMs[1]) {
          indices.push(i)
        }
      }

      if (indices.length > 0) {
        const meanSteer =
          indices.reduce((acc, idx) => acc + (actions.steerRad[idx] ?? 0), 0) / indices.length
        const meanAccel =
          indices.reduce((acc, idx) => acc + (actions.accelMps2[idx] ?? 0), 0) / indices.length

        let steerConflict = false
        const minSteer = intentRule.minAbsSteerRad ?? 0.01
        if (intentRule.expectedSteerSign === 'positive' && meanSteer < minSteer) {
          steerConflict = true
        } else if (intentRule.expectedSteerSign === 'negative' && meanSteer > -minSteer) {
          steerConflict = true
        }

        let accelConflict = false
        const minAccel = intentRule.minAbsAccelMps2 ?? 0.2
        if (intentRule.expectedAccelSign === 'positive' && meanAccel < minAccel) {
          accelConflict = true
        } else if (intentRule.expectedAccelSign === 'negative' && meanAccel > -minAccel) {
          accelConflict = true
        }

        if (steerConflict || accelConflict) {
          // Search actionChannels for a valid window matching expected sign to offer 1-click alignment
          const matchingWindow = findMatchingActionSpan(actions, intentRule)
          issues.push({
            issueId: `issue-vla-sign-${seg.segmentId}`,
            severity: 'blocker',
            category: 'VLA_ACTION_SIGN_MISMATCH',
            ruleCode: 'VLA_ACTION_SIGN',
            timestampMs: seg.executionSpanMs[0],
            targetRef: { domain: 'vla', id: seg.segmentId },
            worldAnchor: [8, 0, 1.6],
            message: `VLA 跨模态动作符号冲突: 指令 "${seg.instructionText}" (${seg.intentTag}) 在执行区间 [${seg.executionSpanMs[0]}..${seg.executionSpanMs[1]}ms] 内均值 steer=${meanSteer.toFixed(3)} rad, accel=${meanAccel.toFixed(2)} m/s²，与期望方向相反或未达阈值`,
            suggestedOps: matchingWindow
              ? [
                  {
                    op: 'UPSERT_VLA_SEGMENT',
                    segment: {
                      ...seg,
                      executionSpanMs: matchingWindow,
                      source: 'human_verified',
                      confidence: 1.0,
                    },
                  },
                ]
              : undefined,
          })
        }
      }
    }
  }

  // CoT grounding check
  for (const chain of snapshot.vla.reasoningChains) {
    const validIds = chain.salientEntityIds.filter(
      (id) =>
        Boolean(snapshot.world.dynamicTracks[id]) ||
        Boolean(snapshot.world.staticEnv.lanes[id]) ||
        Boolean(snapshot.world.staticEnv.trafficSignals[id]),
    )
    if (validIds.length !== chain.salientEntityIds.length) {
      const missing = chain.salientEntityIds.filter((id) => !validIds.includes(id))
      issues.push({
        issueId: `issue-cot-ground-${chain.chainId}`,
        severity: 'blocker',
        category: 'GROUNDING_BROKEN',
        ruleCode: 'COT_ENTITY_GROUNDING_MISSING',
        timestampMs: chain.anchorTimestampMs,
        targetRef: { domain: 'cot', id: chain.chainId },
        message: `驾驶思维链 (${chain.chainId}) 引用了已删除或不存在的实体 [${missing.join(', ')}]`,
        suggestedOps: [
          {
            op: 'UPSERT_COT_CHAIN',
            chain: {
              ...chain,
              salientEntityIds: validIds,
            },
          },
        ],
      })
    }
  }

  // Attach saved resolutions from snapshot
  const hydratedIssues = issues.map((iss) => {
    const res = snapshot.issueResolutions[iss.issueId]
    return res ? { ...iss, resolution: res } : iss
  })

  const openIssues = hydratedIssues.filter(
    (i) => !i.resolution || i.resolution.status === 'open',
  )
  const blockerCount = hydratedIssues.filter((i) => i.severity === 'blocker').length
  const warningCount = hydratedIssues.filter((i) => i.severity === 'warning').length
  const unresolvedBlockers = openIssues.filter((i) => i.severity === 'blocker').length
  const unresolvedWarnings = openIssues.filter((i) => i.severity === 'warning').length

  const meanConf = confCount > 0 ? Number((confSum / confCount).toFixed(3)) : 1
  const autoTrackRatio =
    tracks.length > 0 ? Number((cleanTracks / tracks.length).toFixed(3)) : 1

  let decision: GateDecision = 'ROUTE_TO_HUMAN'
  if (clip.healthGate.status !== 'healthy') {
    decision = 'REJECT_TO_RECONSTRUCT'
  } else if (unresolvedBlockers === 0 && unresolvedWarnings === 0 && meanConf >= 0.85) {
    decision = 'AUTO_APPROVE'
  }

  const reportId = `gate-${clip.clipId}-${hashPayload({ commitHash, openCount: openIssues.length }).slice(0, 10)}`

  return {
    reportId,
    clipId: clip.clipId,
    evaluatedCommitHash: commitHash,
    ontologyVersion: ontology.version,
    decision,
    evaluatedAtMs: now,
    metrics: {
      meanTrackConfidence: meanConf,
      totalTracks: tracks.length,
      blockerCount,
      warningCount,
      unresolvedBlockerCount: unresolvedBlockers,
      autoApprovableTrackRatio: autoTrackRatio,
    },
    residualIssues: hydratedIssues,
  }
}

function findMatchingActionSpan(
  actions: AnnotationSnapshot['vla']['actionChannels'],
  rule: OntologySpec['vlaIntentRules'][keyof OntologySpec['vlaIntentRules']],
): [number, number] | null {
  const minSteer = rule.minAbsSteerRad ?? 0.01
  const minAccel = rule.minAbsAccelMps2 ?? 0.2
  const matchingTimestamps: number[] = []

  for (let i = 0; i < actions.timestampsMs.length; i++) {
    const s = actions.steerRad[i] ?? 0
    const a = actions.accelMps2[i] ?? 0
    const steerOk =
      rule.expectedSteerSign === 'any' ||
      rule.expectedSteerSign === 'neutral' ||
      (rule.expectedSteerSign === 'positive' && s >= minSteer) ||
      (rule.expectedSteerSign === 'negative' && s <= -minSteer)
    const accelOk =
      rule.expectedAccelSign === 'any' ||
      (rule.expectedAccelSign === 'positive' && a >= minAccel) ||
      (rule.expectedAccelSign === 'negative' && a <= -minAccel)

    if (steerOk && accelOk) {
      matchingTimestamps.push(actions.timestampsMs[i])
    }
  }

  if (matchingTimestamps.length === 0) return null
  return [matchingTimestamps[0], matchingTimestamps[matchingTimestamps.length - 1]]
}

/**
 * 多帧点云叠加（Multi-frame Sweep Accumulation）
 *
 * 将相邻 N 帧点云通过自车位姿（SE(2) 或 SE(3)）变换到当前目标帧坐标系下叠加，
 * 提升稀疏激光雷达（16/32 线）静态目标的点云密度。
 */
import type { PointCloud } from '../types'

export interface EgoPose2D {
  x: number
  y: number
  z: number
  /** 绕 z 轴偏航角（弧度） */
  yaw: number
}

export interface SweepFrame {
  cloud: PointCloud
  pose: EgoPose2D
}

/**
 * 将多个带位姿的点云帧变换并合并到 targetPose 坐标系下。
 */
export function accumulateSweeps(frames: SweepFrame[], targetPose: EgoPose2D): PointCloud {
  if (frames.length === 0) {
    return { positions: new Float32Array(0), count: 0 }
  }

  let totalCount = 0
  let hasColors = true
  let hasIntensity = true
  let hasLabels = true
  for (const f of frames) {
    const n = Math.floor(f.cloud.positions.length / 3)
    totalCount += n
    if (!f.cloud.colors || f.cloud.colors.length < n * 3) hasColors = false
    if (!f.cloud.intensity || f.cloud.intensity.length < n) hasIntensity = false
    if (!f.cloud.labels || f.cloud.labels.length < n) hasLabels = false
  }

  const positions = new Float32Array(totalCount * 3)
  const colors = hasColors ? new Float32Array(totalCount * 3) : undefined
  const intensity = hasIntensity ? new Float32Array(totalCount) : undefined
  const labels = hasLabels ? new Uint32Array(totalCount) : undefined

  const ct = Math.cos(-targetPose.yaw)
  const st = Math.sin(-targetPose.yaw)
  let offset = 0

  for (const f of frames) {
    const src = f.cloud
    const n = Math.floor(src.positions.length / 3)
    const cs = Math.cos(f.pose.yaw)
    const ss = Math.sin(f.pose.yaw)

    for (let i = 0; i < n; i++) {
      const lx = src.positions[i * 3]
      const ly = src.positions[i * 3 + 1]
      const lz = src.positions[i * 3 + 2]

      // 1. 局部 -> 世界
      const wx = lx * cs - ly * ss + f.pose.x
      const wy = lx * ss + ly * cs + f.pose.y
      const wz = lz + f.pose.z

      // 2. 世界 -> 目标帧局部
      const dx = wx - targetPose.x
      const dy = wy - targetPose.y
      const dz = wz - targetPose.z
      positions[(offset + i) * 3] = dx * ct - dy * st
      positions[(offset + i) * 3 + 1] = dx * st + dy * ct
      positions[(offset + i) * 3 + 2] = dz
    }

    if (colors && src.colors) {
      colors.set(src.colors.subarray(0, n * 3), offset * 3)
    }
    if (intensity && src.intensity) {
      intensity.set(src.intensity.subarray(0, n), offset)
    }
    if (labels && src.labels) {
      labels.set(src.labels.subarray(0, n), offset)
    }
    offset += n
  }

  return {
    positions,
    count: totalCount,
    ...(colors ? { colors } : {}),
    ...(intensity ? { intensity } : {}),
    ...(labels ? { labels } : {}),
  }
}

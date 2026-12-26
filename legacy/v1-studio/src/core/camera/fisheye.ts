/**
 * Kannala-Brandt 鱼眼相机畸变与投影模型
 *
 * 适用于自动驾驶环视/广角鱼眼相机（如 nuScenes / 环视感知）。
 * 投影公式：
 *   r = sqrt(x^2 + y^2), theta = atan2(r, z)
 *   theta_d = theta * (1 + k1*theta^2 + k2*theta^4 + k3*theta^6 + k4*theta^8)
 *   u = fx * (theta_d * x / r) + cx
 *   v = fy * (theta_d * y / r) + cy
 */

export interface FisheyeIntrinsics {
  fx: number
  fy: number
  cx: number
  cy: number
  /** Kannala-Brandt 4 阶径向畸变系数 [k1, k2, k3, k4] */
  k: [number, number, number, number]
}

export interface ProjectedPixel {
  u: number
  v: number
  depth: number
}

/**
 * 将相机坐标系下的 3D 点 (x, y, z)（z > 0 为前方）投影到鱼眼图像像素坐标。
 */
export function projectKannalaBrandt(
  x: number,
  y: number,
  z: number,
  intrinsics: FisheyeIntrinsics
): ProjectedPixel | null {
  if (z <= 1e-4) return null
  const r = Math.hypot(x, y)
  const theta = Math.atan2(r, z)
  const t2 = theta * theta
  const [k1, k2, k3, k4] = intrinsics.k
  const thetaD = theta * (1 + t2 * (k1 + t2 * (k2 + t2 * (k3 + t2 * k4))))

  const scale = r > 1e-8 ? thetaD / r : 1.0
  const u = intrinsics.fx * (x * scale) + intrinsics.cx
  const v = intrinsics.fy * (y * scale) + intrinsics.cy
  return { u, v, depth: z }
}

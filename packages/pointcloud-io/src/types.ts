export type Vec3Tuple = [number, number, number]

export interface PointCloudData {
  positions: Float32Array
  intensities?: Float32Array
  count: number
  bounds: {
    min: Vec3Tuple
    max: Vec3Tuple
  }
}

export interface OrientedBox3D {
  id: string
  category: string
  center: Vec3Tuple
  size: Vec3Tuple
  yaw: number
}

export interface CameraCalibration {
  calibId: string
  /** 4x4 row-major world-to-camera matrix */
  extrinsic: number[]
  /** 3x3 row-major camera intrinsic matrix */
  intrinsic: number[]
  /** Optional OpenCV [k1, k2, p1, p2, k3] */
  distortion?: number[]
  imageWidth?: number
  imageHeight?: number
}

export interface PixelPoint2D {
  u: number
  v: number
}

export interface ProjectedBox2D {
  id: string
  category: string
  corners: PixelPoint2D[]
}

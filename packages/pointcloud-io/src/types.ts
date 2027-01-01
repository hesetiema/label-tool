export type Vec3Tuple = [number, number, number]

export interface PointCloudSpatialGrid {
  cellSizeM: number
  minX: number
  minY: number
  gridWidth: number
  gridHeight: number
  /** CSR prefix sums of length gridWidth * gridHeight + 1 */
  cellOffsets: Int32Array
  /** Flat point indices grouped by cell, length === cloud.count */
  pointIndices: Int32Array
}

export interface PointCloudData {
  positions: Float32Array
  intensities?: Float32Array
  count: number
  bounds: {
    min: Vec3Tuple
    max: Vec3Tuple
  }
  /** Optional 2D CSR spatial index built off-thread for O(local cells) box queries & PCA fit */
  spatialGrid?: PointCloudSpatialGrid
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

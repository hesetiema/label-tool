import { DEFAULT_ONTOLOGY_V2_1 } from './ontology.ts'
import type { AnnotationSnapshot, ClipManifest, DynamicTrack4D, Vec3 } from './schema.ts'
import { createEmptySnapshot } from './world4d.ts'

/**
 * Real SUSTechPOINTS sample `000970` calibration from `public/data/calib_front.json`.
 * Image resolution of `public/data/front_000970.jpg` is 2048 x 1536.
 */
export const REAL_000970_CALIB_ID = 'calib-sustech-000970-front'

export const REAL_000970_FRONT_EXTRINSIC: number[] = [
  -0.9994466143126584, 0.033033376071303994, -0.003906559137689193, 0.20487898588180542,
  0.0025198193977806005, -0.0419178508124942, -0.9991178830816032, 0.0013696063542738557,
  -0.033167991334523576, -0.9985748293686324, 0.04181141593201179, -0.10943480581045151,
  0, 0, 0, 1,
]

export const REAL_000970_FRONT_INTRINSIC: number[] = [
  1210.062981, 0, 1022.429903,
  0, 1205.850714, 792.541644,
  0, 0, 1,
]

export const REAL_000970_IMAGE_WIDTH = 2048
export const REAL_000970_IMAGE_HEIGHT = 1536

/**
 * Least-squares ground plane fitted from the lowest-10% cells of `public/data/000970.pcd`
 * (66,899 roof-mounted LiDAR points within 40m): z = a*x + b*y + d.
 */
export const REAL_000970_GROUND_PLANE = {
  a: -0.0254,
  b: -0.0453,
  d: -1.515,
} as const

interface RawSustechObject {
  objId: string
  objType: 'Car' | 'Truck' | 'Bus' | 'Rider' | 'Motor' | 'Pedestrian'
  position: Vec3
  scale: Vec3
  yaw: number
  pitch?: number
  roll?: number
}

/**
 * All 24 real 3D objects from `public/data/000970.json` (compact browser-isomorphic representation,
 * omitting redundant precomputed 8-corner vertex arrays).
 */
export const REAL_000970_OBJECTS: readonly RawSustechObject[] = [
  { objId: '4', objType: 'Car', position: [6.1659, -44.8061, 1.1327], scale: [4.5, 1.7126, 1.7071], yaw: 1.437, roll: -0.0538, pitch: 0.0053 },
  { objId: '11', objType: 'Rider', position: [11.308, -38.0037, 0.6589], scale: [2.0251, 0.6606, 1.7], yaw: 1.6856 },
  { objId: '8', objType: 'Car', position: [7.0531, -33.91, 0.6034], scale: [4.5, 1.6789, 1.6569], yaw: 1.4802, roll: -0.0538, pitch: 0.0027 },
  { objId: '5', objType: 'Rider', position: [3.7709, -32.9133, 0.6916], scale: [1.6596, 0.6739, 1.7], yaw: 4.0056 },
  { objId: '20', objType: 'Car', position: [-0.4222, -31.8225, 0.8377], scale: [4.9216, 1.6458, 2.0018], yaw: 4.6871, roll: -0.0652, pitch: 0.0001 },
  { objId: '50', objType: 'Rider', position: [18.9404, -25.9131, -0.0644], scale: [1.7972, 1.3258, 1.8593], yaw: 1.4527 },
  { objId: '31', objType: 'Pedestrian', position: [-18.9734, -25.573, 0.9053], scale: [0.513, 0.5634, 1.7], yaw: 1.6649, roll: -0.0052 },
  { objId: '3', objType: 'Bus', position: [11.046, -25.5103, 0.8023], scale: [10.406, 2.6116, 3.2164], yaw: 1.501, roll: -0.0504, pitch: 0.0003 },
  { objId: '27', objType: 'Car', position: [36.9771, -22.4488, -0.1895], scale: [4.5, 1.8, 1.5], yaw: 6.039 },
  { objId: '15', objType: 'Car', position: [26.5017, -20.0179, -0.4834], scale: [4.5, 1.6458, 1.5], yaw: -0.257 },
  { objId: '13', objType: 'Car', position: [7.3843, -17.5313, -0.402], scale: [4.5905, 1.8, 1.4559], yaw: 1.5613, roll: -0.0531 },
  { objId: '1001', objType: 'Truck', position: [-21.2951, -12.7429, 0.1717], scale: [5.0833, 1.7025, 2.2705], yaw: 3.0999, roll: -0.0606, pitch: 0.0006 },
  { objId: '1', objType: 'Car', position: [4.7296, -13.4689, -0.3641], scale: [4.1584, 1.8679, 1.7512], yaw: -1.5632, roll: -0.0631, pitch: 0.0107 },
  { objId: '6', objType: 'Rider', position: [-9.8665, -9.6709, -0.4659], scale: [1.6596, 0.6739, 1.7], yaw: 4.6388 },
  { objId: '56', objType: 'Pedestrian', position: [31.3767, -6.1857, -0.8115], scale: [0.4, 0.5, 1.7], yaw: 4.6441 },
  { objId: '2', objType: 'Car', position: [3.7528, -2.3375, -1.084], scale: [4.2392, 1.5816, 1.5], yaw: 4.7406, roll: -0.0682, pitch: 0.002 },
  { objId: '55', objType: 'Pedestrian', position: [31.861, -1.747, -0.9479], scale: [0.5285, 0.4572, 1.7515], yaw: 4.6226 },
  { objId: '81', objType: 'Pedestrian', position: [-8.4888, 0.6505, -0.6299], scale: [0.8668, 0.7113, 1.7342], yaw: 4.2015, roll: -0.0052 },
  { objId: '82', objType: 'Pedestrian', position: [-9.0839, 1.1163, -0.5397], scale: [1.693, 0.7747, 1.9156], yaw: 4.3485, roll: -0.0052 },
  { objId: '12', objType: 'Car', position: [14.9201, 6.3779, -1.8177], scale: [4.3677, 1.6295, 1.7942], yaw: 1.5861, roll: -0.0534, pitch: 0.0311 },
  { objId: '53', objType: 'Pedestrian', position: [19.484, 9.9911, -1.6809], scale: [0.7413, 0.6807, 1.7], yaw: 4.6535 },
  { objId: '51', objType: 'Pedestrian', position: [23.1363, 13.8155, -1.9758], scale: [0.5285, 0.4572, 1.7515], yaw: 4.4236 },
  { objId: '54', objType: 'Motor', position: [23.8541, 26.472, -2.7656], scale: [1.7486, 1.0208, 1.5], yaw: -0.0379 },
  { objId: '23', objType: 'Car', position: [14.8646, 33.5555, -3.1861], scale: [4.2816, 1.6295, 1.7242], yaw: 1.6096, roll: -0.0629, pitch: 0.0441 },
]

function mapSustechCategory(objType: RawSustechObject['objType']): {
  category: string
  isRigid: boolean
} {
  switch (objType) {
    case 'Car':
      return { category: 'vehicle.car', isRigid: true }
    case 'Truck':
      return { category: 'vehicle.truck', isRigid: true }
    case 'Bus':
      return { category: 'vehicle.bus', isRigid: true }
    case 'Rider':
    case 'Motor':
      return { category: 'vru.cyclist', isRigid: false }
    case 'Pedestrian':
      return { category: 'vru.pedestrian', isRigid: false }
  }
}

export function buildReal000970ClipAndSnapshot(): {
  rawClip: Omit<ClipManifest, 'healthGate'> & {
    healthInput: Omit<ClipManifest['healthGate'], 'status' | 'reasons'>
  }
  snapshot: AnnotationSnapshot
} {
  const clipId = 'clip-sustech-000970'

  const rawClip: Omit<ClipManifest, 'healthGate'> & {
    healthInput: Omit<ClipManifest['healthGate'], 'status' | 'reasons'>
  } = {
    clipId,
    schemaVersion: '2.0.0',
    title: '真实点云标定 · SUSTechPOINTS 000970 (66,899 pts + 2048×1536 前视相机 + 24 目标)',
    origin: 'road_collect',
    tripId: 'trip-sustech-000970',
    geoCellId: 'sz-nanshan-h3-000970a',
    neighborGeoCells: ['sz-nanshan-h3-000970b'],
    durationMs: 100,
    calibId: REAL_000970_CALIB_ID,
    vehicleId: 'sustech-lidar-rig-01',
    vehicleModelVersion: 'sustech-open-v1.0',
    triggerRuleVersion: 'real-sensor-calib-v1',
    triggerTypes: ['fleet_query'],
    sceneTags: ['real_lidar', 'sustechpoints', 'urban', 'multi_object', 'calibrated_camera'],
    sceneDescription: '真实 66,899 点车顶 LiDAR 点云与 2048×1536 前视相机标定样本，含 24 个真实 3D 交通参与者及斜坡路面拟合',
    vlmEmbedding: [0.55, 0.62, 0.28, 0.51, 0.72, 0.44, 0.36, 0.81],
    uncertaintyScore: 0.78,
    shadowDivergenceScore: 0.72,
    sensors: {
      lidar_top: {
        sensorId: 'lidar_top',
        modality: 'lidar',
        calibId: REAL_000970_CALIB_ID,
        extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        streamUri: '/data/000970.pcd',
      },
      cam_front: {
        sensorId: 'cam_front',
        modality: 'camera',
        calibId: REAL_000970_CALIB_ID,
        extrinsic: [...REAL_000970_FRONT_EXTRINSIC],
        intrinsic: [...REAL_000970_FRONT_INTRINSIC],
        imageWidth: REAL_000970_IMAGE_WIDTH,
        imageHeight: REAL_000970_IMAGE_HEIGHT,
        streamUri: '/data/front_000970.jpg',
      },
    },
    timeline: [
      {
        frameIdx: 0,
        timestampMs: 0,
        egoPoseWorld: { position: [0, 0, 0], yaw: 0 },
        egoVelocityMps: 0,
        egoYawRateRadS: 0,
        lidarUri: '/data/000970.pcd',
        cameraUri: '/data/front_000970.jpg',
      },
    ],
    healthInput: {
      calibId: REAL_000970_CALIB_ID,
      dynamicExtrinsicDriftDeg: 0.04,
      frameDropRate: 0,
      clockSyncOffsetUs: 85,
      piiRedacted: true,
      geofenceCompliant: true,
    },
  }

  const snapshot = createEmptySnapshot(clipId, DEFAULT_ONTOLOGY_V2_1.version)
  snapshot.world.staticEnv.reconstructionLevel = 'rigid_point_agg'
  snapshot.world.staticEnv.groundPlane = { ...REAL_000970_GROUND_PLANE }

  const tracks: Record<string, DynamicTrack4D> = {}
  for (const obj of REAL_000970_OBJECTS) {
    const { category, isRigid } = mapSustechCategory(obj.objType)
    const dist = Math.hypot(obj.position[0], obj.position[1])
    const confidence =
      !isRigid && dist > 28 ? 0.74 : Number(Math.max(0.84, 0.96 - dist * 0.002).toFixed(3))
    const trackId = `sustech-${obj.objId}`
    tracks[trackId] = {
      trackId,
      category,
      isRigid,
      reviewState: 'pending',
      canonicalSize: [...obj.scale],
      keyframes: [
        {
          timestampMs: 0,
          poseWorld: {
            position: [...obj.position],
            yaw: obj.yaw,
            pitch: obj.pitch,
            roll: obj.roll,
          },
          size: [...obj.scale],
          attributes: {},
          source: 'ai_auto',
          confidence,
          reviewState: 'pending',
        },
      ],
      visibilitySpans: [{ startMs: 0, endMs: 100, state: 'visible' }],
    }
  }
  snapshot.world.dynamicTracks = tracks

  return { rawClip, snapshot }
}

import type { AnnotationSnapshot, OntologySpec } from './schema.ts'

export const DEFAULT_ONTOLOGY_V2_1: OntologySpec = {
  ontologyId: 'ad-urban-4d-vla',
  version: '2.1.0',
  publishedAtMs: 1766700000000,
  immutable: true,
  categories: {
    'vehicle.car': {
      category: 'vehicle.car',
      displayName: '乘用车 Car',
      colorHex: '#38bdf8',
      isRigid: true,
      defaultSize: [4.6, 1.9, 1.55],
      minSize: [3.0, 1.4, 1.2],
      maxSize: [5.8, 2.4, 2.2],
      maxSpeedMps: 42,
      minVisiblePoints: 15,
    },
    'vehicle.truck': {
      category: 'vehicle.truck',
      displayName: '卡车/厢货 Truck',
      colorHex: '#f59e0b',
      isRigid: true,
      defaultSize: [7.8, 2.5, 3.1],
      minSize: [4.8, 1.9, 2.0],
      maxSize: [16.5, 3.1, 4.4],
      maxSpeedMps: 34,
      minVisiblePoints: 25,
    },
    'vehicle.bus': {
      category: 'vehicle.bus',
      displayName: '公交/大巴 Bus',
      colorHex: '#fb923c',
      isRigid: true,
      defaultSize: [11.2, 2.55, 3.25],
      minSize: [6.5, 2.1, 2.4],
      maxSize: [18.0, 3.0, 4.2],
      maxSpeedMps: 30,
      minVisiblePoints: 30,
    },
    'vru.cyclist': {
      category: 'vru.cyclist',
      displayName: '两轮车/骑行者 Cyclist',
      colorHex: '#a78bfa',
      isRigid: false,
      defaultSize: [1.85, 0.75, 1.65],
      minSize: [1.1, 0.45, 1.1],
      maxSize: [2.7, 1.35, 2.1],
      maxSpeedMps: 15,
      minVisiblePoints: 8,
    },
    'vru.pedestrian': {
      category: 'vru.pedestrian',
      displayName: '行人 Pedestrian',
      colorHex: '#34d399',
      isRigid: false,
      defaultSize: [0.75, 0.72, 1.72],
      minSize: [0.4, 0.4, 0.95],
      maxSize: [1.3, 1.3, 2.15],
      maxSpeedMps: 8,
      minVisiblePoints: 6,
    },
    'static.cone': {
      category: 'static.cone',
      displayName: '交通锥桶 Cone',
      colorHex: '#f43f5e',
      isRigid: true,
      defaultSize: [0.45, 0.45, 0.75],
      minSize: [0.25, 0.25, 0.4],
      maxSize: [0.9, 0.9, 1.2],
      maxSpeedMps: 1.5,
      minVisiblePoints: 4,
    },
  },
  vlaIntentRules: {
    lane_change_left: {
      intentTag: 'lane_change_left',
      expectedSteerSign: 'positive',
      minAbsSteerRad: 0.015,
      expectedAccelSign: 'any',
    },
    lane_change_right: {
      intentTag: 'lane_change_right',
      expectedSteerSign: 'negative',
      minAbsSteerRad: 0.015,
      expectedAccelSign: 'any',
    },
    nudge_left: {
      intentTag: 'nudge_left',
      expectedSteerSign: 'positive',
      minAbsSteerRad: 0.01,
      expectedAccelSign: 'any',
    },
    nudge_right: {
      intentTag: 'nudge_right',
      expectedSteerSign: 'negative',
      minAbsSteerRad: 0.01,
      expectedAccelSign: 'any',
    },
    yield_stop: {
      intentTag: 'yield_stop',
      expectedSteerSign: 'any',
      expectedAccelSign: 'negative',
      minAbsAccelMps2: 0.25,
    },
    accelerate_pass: {
      intentTag: 'accelerate_pass',
      expectedSteerSign: 'any',
      expectedAccelSign: 'positive',
      minAbsAccelMps2: 0.2,
    },
    cruise_follow: {
      intentTag: 'cruise_follow',
      expectedSteerSign: 'neutral',
      expectedAccelSign: 'any',
    },
  },
}

export interface RoiBackfillCandidate {
  clipId: string
  trackId: string
  fromVersion: string
  toVersion: string
  targetCategoriesAdded: string[]
  keyframeTimestampsMs: number[]
}

/**
 * Targeted ROI Incremental Backfill Planner:
 * When ontology upgrades (e.g. v2.1.0 -> v2.2.0 adding 'vru.tricycle'),
 * identifies only affected historical Track ROIs instead of full-clip re-annotation.
 */
export function planOntologyBackfill(
  oldSpec: OntologySpec,
  newSpec: OntologySpec,
  snapshots: AnnotationSnapshot[],
  parentCategoryPrefix = 'vru.',
): RoiBackfillCandidate[] {
  const addedCategories = Object.keys(newSpec.categories).filter((c) => !(c in oldSpec.categories))
  if (addedCategories.length === 0) return []

  const candidates: RoiBackfillCandidate[] = []
  for (const snap of snapshots) {
    for (const track of Object.values(snap.world.dynamicTracks)) {
      if (track.category.startsWith(parentCategoryPrefix)) {
        candidates.push({
          clipId: snap.clipId,
          trackId: track.trackId,
          fromVersion: oldSpec.version,
          toVersion: newSpec.version,
          targetCategoriesAdded: addedCategories,
          keyframeTimestampsMs: track.keyframes.map((k) => k.timestampMs),
        })
      }
    }
  }
  return candidates
}

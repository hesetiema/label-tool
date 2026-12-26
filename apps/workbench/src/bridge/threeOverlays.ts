/**
 * ============================================================================
 * Three.js Custom Object Factory & `ThreeRuntime.overlayRoot` Visual Layers
 * ============================================================================
 *  1. `createTrackObbFactory`: CustomObjectHandle for 3D bounding boxes with
 *     in-place `update(params)` (solid/dashed wireframe, forward +X direction cone,
 *     translucent volume, and red residual-issue halo).
 *  2. `FourDOverlayManager`: Mounts high-frequency read-only visuals into
 *     `ThreeRuntime.registerOverlay(...)` so LiDAR point clouds, 4D trajectory lines,
 *     3D static lanes/signals, derived 3D Occupancy voxels, and Scene Flow arrows
 *     stay completely isolated from SceneDocument, gizmo picking, and GLB export.
 */
import * as THREE from 'three'
import type { CustomObjectDTO } from '@scenio/scene-editor'
import type { CustomObjectFactory, CustomObjectHandle, ThreeRuntime } from '@scenio/scene-editor/three'
import type {
  LanePolyline3D,
  OccupancyVoxel,
  OntologySpec,
  SceneFlowVector,
  TrafficSignal4D,
  TrackTrajectoryPolyline,
} from '@label-platform/kernel'
import { colorizePointCloud, type OrientedBox3D, type PointCloudData } from '@label-platform/pointcloud-io'
import type { TrackObbVisualParams } from './sceneBridge'

const UNIT_BOX_GEOM = new THREE.BoxGeometry(1, 1, 1)
const UNIT_EDGES_GEOM = new THREE.EdgesGeometry(UNIT_BOX_GEOM)

export function createTrackObbFactory(): CustomObjectFactory {
  return (dto: CustomObjectDTO): CustomObjectHandle => {
    const group = new THREE.Group()
    const rawParams = (dto.params ?? {}) as Partial<TrackObbVisualParams>

    const fillMat = new THREE.MeshBasicMaterial({
      color: rawParams.colorHex ?? '#38bdf8',
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
    })
    const fillMesh = new THREE.Mesh(UNIT_BOX_GEOM, fillMat)
    group.add(fillMesh)

    const edgeMat = new THREE.LineBasicMaterial({
      color: rawParams.colorHex ?? '#38bdf8',
      transparent: true,
      opacity: 0.95,
    })
    const edgeLines = new THREE.LineSegments(UNIT_EDGES_GEOM, edgeMat)
    group.add(edgeLines)

    // Forward (+X in local box frame) heading stem + cone
    const arrowGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0.62, 0, 0),
    ])
    const arrowMat = new THREE.LineBasicMaterial({ color: rawParams.colorHex ?? '#38bdf8' })
    const arrowLine = new THREE.Line(arrowGeo, arrowMat)
    group.add(arrowLine)

    const coneGeo = new THREE.ConeGeometry(0.08, 0.18, 8)
    coneGeo.rotateZ(-Math.PI / 2)
    coneGeo.translate(0.64, 0, 0)
    const coneMat = new THREE.MeshBasicMaterial({ color: rawParams.colorHex ?? '#38bdf8' })
    const coneMesh = new THREE.Mesh(coneGeo, coneMat)
    group.add(coneMesh)

    // Residual Issue Ring above box roof
    const ringGeo = new THREE.RingGeometry(0.28, 0.36, 20)
    const ringMat = new THREE.MeshBasicMaterial({
      color: '#f43f5e',
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.9,
    })
    const issueRing = new THREE.Mesh(ringGeo, ringMat)
    issueRing.position.set(0, 0, 0.56)
    group.add(issueRing)

    const applyParams = (p: Partial<TrackObbVisualParams>) => {
      const baseColor = p.hasOpenIssue ? '#fb7185' : (p.colorHex ?? '#38bdf8')
      fillMat.color.set(baseColor)
      fillMat.opacity = p.isOccluded ? 0.07 : p.isAiDraft ? 0.11 : 0.18
      edgeMat.color.set(baseColor)
      edgeMat.opacity = p.isOccluded ? 0.45 : p.isAiDraft ? 0.72 : 0.98
      arrowMat.color.set(baseColor)
      coneMat.color.set(baseColor)
      issueRing.visible = Boolean(p.hasOpenIssue)
    }

    applyParams(rawParams)

    return {
      object: group,
      update(nextParams) {
        applyParams((nextParams ?? {}) as Partial<TrackObbVisualParams>)
      },
      dispose() {
        fillMat.dispose()
        edgeMat.dispose()
        arrowGeo.dispose()
        arrowMat.dispose()
        coneGeo.dispose()
        coneMat.dispose()
        ringGeo.dispose()
        ringMat.dispose()
      },
    }
  }
}

export interface OverlayVisibilityToggles {
  showPointCloud: boolean
  showTrajectories: boolean
  showStaticMap: boolean
  showOccupancy: boolean
  showSceneFlow: boolean
  pointColorMode: 'height' | 'intensity' | 'box_focus'
}

export class FourDOverlayManager {
  private runtime: ThreeRuntime
  private root = new THREE.Group()
  private cloudGroup = new THREE.Group()
  private trajGroup = new THREE.Group()
  private mapGroup = new THREE.Group()
  private occGroup = new THREE.Group()
  private flowGroup = new THREE.Group()
  private unregisterOverlay: (() => void) | null = null

  constructor(runtime: ThreeRuntime) {
    this.runtime = runtime
    this.root.name = 'ad-4d-readonly-overlays'
    this.root.add(
      this.cloudGroup,
      this.trajGroup,
      this.mapGroup,
      this.occGroup,
      this.flowGroup,
    )
    const maybeDispose = this.runtime.registerOverlay(this.root)
    if (typeof maybeDispose === 'function') {
      this.unregisterOverlay = maybeDispose
    }
  }

  setVisibility(toggles: OverlayVisibilityToggles): void {
    this.cloudGroup.visible = toggles.showPointCloud
    this.trajGroup.visible = toggles.showTrajectories
    this.mapGroup.visible = toggles.showStaticMap
    this.occGroup.visible = toggles.showOccupancy
    this.flowGroup.visible = toggles.showSceneFlow
    this.runtime.invalidate()
  }

  updatePointCloud(
    cloud: PointCloudData | null,
    colorMode: OverlayVisibilityToggles['pointColorMode'],
    boxes: OrientedBox3D[],
  ): void {
    this.clearGroup(this.cloudGroup)
    if (!cloud || cloud.count === 0) {
      this.runtime.invalidateBounds()
      this.runtime.invalidate()
      return
    }

    const geom = new THREE.BufferGeometry()
    geom.setAttribute('position', new THREE.BufferAttribute(cloud.positions, 3))
    const colors = colorizePointCloud(cloud, colorMode, boxes)
    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3))

    const mat = new THREE.PointsMaterial({
      size: 0.11,
      vertexColors: true,
      sizeAttenuation: true,
    })
    const pts = new THREE.Points(geom, mat)
    this.cloudGroup.add(pts)
    this.runtime.invalidateBounds()
    this.runtime.invalidate()
  }

  updateTrajectories(
    trajectories: TrackTrajectoryPolyline[],
    ontology: OntologySpec,
    selectedIds: readonly string[],
  ): void {
    this.clearGroup(this.trajGroup)
    const selectedSet = new Set(selectedIds)
    const kfSphereGeo = new THREE.SphereGeometry(0.14, 10, 10)

    for (const traj of trajectories) {
      if (traj.points.length < 2) continue
      const colorHex = ontology.categories[traj.category]?.colorHex ?? '#38bdf8'
      const isSelected = selectedSet.has(traj.trackId)

      const pts = traj.points.map((p) => new THREE.Vector3(p.position[0], p.position[1], p.position[2]))
      const lineGeo = new THREE.BufferGeometry().setFromPoints(pts)
      const lineMat = new THREE.LineBasicMaterial({
        color: isSelected ? '#fde047' : colorHex,
        transparent: true,
        opacity: isSelected ? 1.0 : 0.65,
      })
      this.trajGroup.add(new THREE.Line(lineGeo, lineMat))

      for (const p of traj.points) {
        if (!p.isKeyframe) continue
        const dotMat = new THREE.MeshBasicMaterial({
          color: isSelected ? '#fde047' : colorHex,
        })
        const dot = new THREE.Mesh(kfSphereGeo.clone(), dotMat)
        dot.position.set(p.position[0], p.position[1], p.position[2])
        this.trajGroup.add(dot)
      }
    }
    kfSphereGeo.dispose()
    this.runtime.invalidate()
  }

  updateStaticMap(
    lanes: Record<string, LanePolyline3D>,
    signals: Record<string, TrafficSignal4D>,
    timestampMs: number,
  ): void {
    this.clearGroup(this.mapGroup)

    for (const lane of Object.values(lanes)) {
      if (lane.centerline3d.length < 2) continue
      const pts = lane.centerline3d.map((p) => new THREE.Vector3(p[0], p[1], p[2] + 0.03))
      const geo = new THREE.BufferGeometry().setFromPoints(pts)
      const mat = new THREE.LineBasicMaterial({
        color: lane.laneType === 'driving' ? '#334155' : '#475569',
      })
      this.mapGroup.add(new THREE.Line(geo, mat))

      // Left & right lane boundary lines
      for (const side of [-1, 1]) {
        const offsetPts = lane.centerline3d.map(
          (p) => new THREE.Vector3(p[0], p[1] + side * lane.widthM * 0.5, p[2] + 0.04),
        )
        const bGeo = new THREE.BufferGeometry().setFromPoints(offsetPts)
        const bMat = new THREE.LineBasicMaterial({
          color: lane.laneType === 'driving' ? '#64748b' : '#94a3b8',
          transparent: true,
          opacity: 0.55,
        })
        this.mapGroup.add(new THREE.Line(bGeo, bMat))
      }
    }

    for (const sig of Object.values(signals)) {
      const state =
        sig.stateTimeline.find((s) => timestampMs >= s.startMs && timestampMs <= s.endMs)
          ?.color ?? 'green'
      const sigColor =
        state === 'red' ? '#ef4444' : state === 'yellow' ? '#eab308' : '#22c55e'

      // Signal pole + lamp head
      const poleGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(sig.position3d[0], sig.position3d[1], 0),
        new THREE.Vector3(sig.position3d[0], sig.position3d[1], sig.position3d[2]),
      ])
      const poleMat = new THREE.LineBasicMaterial({ color: '#64748b' })
      this.mapGroup.add(new THREE.Line(poleGeo, poleMat))

      const bulbGeo = new THREE.SphereGeometry(0.32, 12, 12)
      const bulbMat = new THREE.MeshBasicMaterial({ color: sigColor })
      const bulb = new THREE.Mesh(bulbGeo, bulbMat)
      bulb.position.set(sig.position3d[0], sig.position3d[1], sig.position3d[2])
      this.mapGroup.add(bulb)
    }

    this.runtime.invalidate()
  }

  updateDerivedOccupancy(
    voxels: OccupancyVoxel[],
    voxelSizeM: number,
    ontology: OntologySpec,
  ): void {
    this.clearGroup(this.occGroup)
    if (voxels.length === 0) {
      this.runtime.invalidate()
      return
    }

    const geom = new THREE.BoxGeometry(voxelSizeM * 0.9, voxelSizeM * 0.9, voxelSizeM * 0.9)
    const mat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.34,
    })
    const inst = new THREE.InstancedMesh(geom, mat, voxels.length)
    const dummy = new THREE.Object3D()
    const col = new THREE.Color()

    voxels.forEach((v, idx) => {
      dummy.position.set(v.center[0], v.center[1], v.center[2])
      dummy.updateMatrix()
      inst.setMatrixAt(idx, dummy.matrix)
      col.set(ontology.categories[v.category]?.colorHex ?? '#22d3ee')
      inst.setColorAt(idx, col)
    })
    inst.instanceMatrix.needsUpdate = true
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true

    this.occGroup.add(inst)
    this.runtime.invalidate()
  }

  updateDerivedSceneFlow(vectors: SceneFlowVector[]): void {
    this.clearGroup(this.flowGroup)
    for (const vec of vectors) {
      const dir = new THREE.Vector3(vec.velocityMps[0], vec.velocityMps[1], vec.velocityMps[2])
      const len = Math.min(4.5, Math.max(0.6, dir.length() * 0.35))
      dir.normalize()
      const origin = new THREE.Vector3(vec.origin[0], vec.origin[1], vec.origin[2] + 0.9)
      const arrow = new THREE.ArrowHelper(dir, origin, len, 0x22d3ee, 0.35, 0.22)
      this.flowGroup.add(arrow)
    }
    this.runtime.invalidate()
  }

  dispose(): void {
    this.clearGroup(this.cloudGroup)
    this.clearGroup(this.trajGroup)
    this.clearGroup(this.mapGroup)
    this.clearGroup(this.occGroup)
    this.clearGroup(this.flowGroup)
    if (this.unregisterOverlay) {
      this.unregisterOverlay()
      this.unregisterOverlay = null
    } else if (this.root.parent) {
      this.root.parent.remove(this.root)
    }
  }

  private clearGroup(group: THREE.Group): void {
    while (group.children.length > 0) {
      const child = group.children.pop()!
      child.traverse((node) => {
        const mesh = node as THREE.Mesh
        if (mesh.geometry) mesh.geometry.dispose()
        if (mesh.material) {
          if (Array.isArray(mesh.material)) mesh.material.forEach((m) => m.dispose())
          else mesh.material.dispose()
        }
      })
    }
  }
}

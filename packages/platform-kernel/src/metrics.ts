import type {
  AnnotationSnapshot,
  ConsistencyMetrics,
  CorrectionDiffRecord,
  MaterializedBox4D,
} from './schema.ts'
import { materializeFrameBoxes, normalizeAngleRad } from './world4d.ts'

interface Point2D {
  x: number
  y: number
}

function rotatedRectCorners(box: {
  cx: number
  cy: number
  length: number
  width: number
  yaw: number
}): Point2D[] {
  const hx = box.length * 0.5
  const hy = box.width * 0.5
  const cos = Math.cos(box.yaw)
  const sin = Math.sin(box.yaw)
  // Counter-clockwise ordering for Sutherland-Hodgman clipping
  const local: [number, number][] = [
    [hx, hy],
    [-hx, hy],
    [-hx, -hy],
    [hx, -hy],
  ]
  return local.map(([lx, ly]) => ({
    x: box.cx + lx * cos - ly * sin,
    y: box.cy + lx * sin + ly * cos,
  }))
}

function polygonArea(poly: Point2D[]): number {
  if (poly.length < 3) return 0
  let sum = 0
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]
    const b = poly[(i + 1) % poly.length]
    sum += a.x * b.y - b.x * a.y
  }
  return Math.abs(sum) * 0.5
}

function isInsideEdge(p: Point2D, edgeStart: Point2D, edgeEnd: Point2D): boolean {
  return (edgeEnd.x - edgeStart.x) * (p.y - edgeStart.y) - (edgeEnd.y - edgeStart.y) * (p.x - edgeStart.x) >= -1e-9
}

function lineIntersection(s: Point2D, e: Point2D, cp1: Point2D, cp2: Point2D): Point2D {
  const dcX = cp1.x - cp2.x
  const dcY = cp1.y - cp2.y
  const dpX = s.x - e.x
  const dpY = s.y - e.y
  const n1 = cp1.x * cp2.y - cp1.y * cp2.x
  const n2 = s.x * e.y - s.y * e.x
  const denom = dcX * dpY - dcY * dpX
  if (Math.abs(denom) < 1e-12) return e
  return {
    x: (n1 * dpX - n2 * dcX) / denom,
    y: (n1 * dpY - n2 * dcY) / denom,
  }
}

function clipPolygon(subject: Point2D[], clipper: Point2D[]): Point2D[] {
  let output = subject
  for (let i = 0; i < clipper.length; i++) {
    const cp1 = clipper[i]
    const cp2 = clipper[(i + 1) % clipper.length]
    const input = output
    output = []
    if (input.length === 0) break
    let s = input[input.length - 1]
    for (let j = 0; j < input.length; j++) {
      const e = input[j]
      if (isInsideEdge(e, cp1, cp2)) {
        if (!isInsideEdge(s, cp1, cp2)) {
          output.push(lineIntersection(s, e, cp1, cp2))
        }
        output.push(e)
      } else if (isInsideEdge(s, cp1, cp2)) {
        output.push(lineIntersection(s, e, cp1, cp2))
      }
      s = e
    }
  }
  return output
}

/**
 * Exact rotated 2D BEV rectangle IoU via Sutherland-Hodgman convex polygon clipping.
 */
export function orientedRectBevIoU(
  a: { cx: number; cy: number; length: number; width: number; yaw: number },
  b: { cx: number; cy: number; length: number; width: number; yaw: number },
): number {
  const areaA = Math.max(0, a.length) * Math.max(0, a.width)
  const areaB = Math.max(0, b.length) * Math.max(0, b.width)
  if (areaA <= 1e-9 || areaB <= 1e-9) return 0

  // Fast bounding-circle rejection
  const rA = Math.hypot(a.length, a.width) * 0.5
  const rB = Math.hypot(b.length, b.width) * 0.5
  if (Math.hypot(a.cx - b.cx, a.cy - b.cy) >= rA + rB) return 0

  const polyA = rotatedRectCorners(a)
  const polyB = rotatedRectCorners(b)
  const inter = polygonArea(clipPolygon(polyA, polyB))
  const union = areaA + areaB - inter
  if (union <= 1e-9) return 0
  return Math.max(0, Math.min(1, inter / union))
}

function boxToBevRect(box: MaterializedBox4D) {
  return {
    cx: box.center[0],
    cy: box.center[1],
    length: box.size[0],
    width: box.size[1],
    yaw: box.yaw,
  }
}

export function computeCohenKappa(pairs: Array<[string, string]>): number {
  const n = pairs.length
  if (n === 0) return 1
  let agree = 0
  const refCounts = new Map<string, number>()
  const candCounts = new Map<string, number>()
  const labels = new Set<string>()
  for (const [r, c] of pairs) {
    if (r === c) agree++
    refCounts.set(r, (refCounts.get(r) ?? 0) + 1)
    candCounts.set(c, (candCounts.get(c) ?? 0) + 1)
    labels.add(r)
    labels.add(c)
  }
  const po = agree / n
  let pe = 0
  for (const lbl of labels) {
    pe += ((refCounts.get(lbl) ?? 0) / n) * ((candCounts.get(lbl) ?? 0) / n)
  }
  if (Math.abs(1 - pe) < 1e-9) {
    return po >= 1 - 1e-9 ? 1 : 0
  }
  return Number(Math.max(-1, Math.min(1, (po - pe) / (1 - pe))).toFixed(3))
}

/**
 * Compute BEV rotated IoU, detection F1, category Cohen's kappa, and composite consistency score
 * across `sampleTimestampsMs` between two snapshots (e.g. `auto/prelabel` vs `verified/main`).
 */
export function computeSnapshotConsistency(
  referenceSnap: AnnotationSnapshot,
  candidateSnap: AnnotationSnapshot,
  sampleTimestampsMs: number[],
  iouThreshold = 0.3,
): ConsistencyMetrics {
  const timestamps = sampleTimestampsMs.length > 0 ? sampleTimestampsMs : [0]
  let iouSum = 0
  let matchedPairs = 0
  let falsePositives = 0
  let falseNegatives = 0
  const catPairs: Array<[string, string]> = []

  for (const ts of timestamps) {
    const refBoxes = materializeFrameBoxes(referenceSnap.world, ts)
    const candBoxes = materializeFrameBoxes(candidateSnap.world, ts)
    const usedCand = new Set<number>()

    // Prefer same trackId match first when above threshold, then greedy max IoU
    const refMatched = new Set<number>()
    for (let ri = 0; ri < refBoxes.length; ri++) {
      const rb = refBoxes[ri]
      const sameIdx = candBoxes.findIndex((cb, ci) => !usedCand.has(ci) && cb.trackId === rb.trackId)
      if (sameIdx >= 0) {
        const iou = orientedRectBevIoU(boxToBevRect(rb), boxToBevRect(candBoxes[sameIdx]))
        if (iou >= iouThreshold) {
          refMatched.add(ri)
          usedCand.add(sameIdx)
          matchedPairs++
          iouSum += iou
          catPairs.push([rb.category, candBoxes[sameIdx].category])
        }
      }
    }

    const candidates: Array<{ ri: number; ci: number; iou: number }> = []
    for (let ri = 0; ri < refBoxes.length; ri++) {
      if (refMatched.has(ri)) continue
      for (let ci = 0; ci < candBoxes.length; ci++) {
        if (usedCand.has(ci)) continue
        const iou = orientedRectBevIoU(boxToBevRect(refBoxes[ri]), boxToBevRect(candBoxes[ci]))
        if (iou >= iouThreshold) {
          candidates.push({ ri, ci, iou })
        }
      }
    }
    candidates.sort((a, b) => b.iou - a.iou)
    for (const pair of candidates) {
      if (refMatched.has(pair.ri) || usedCand.has(pair.ci)) continue
      refMatched.add(pair.ri)
      usedCand.add(pair.ci)
      matchedPairs++
      iouSum += pair.iou
      catPairs.push([refBoxes[pair.ri].category, candBoxes[pair.ci].category])
    }

    falseNegatives += refBoxes.length - refMatched.size
    falsePositives += candBoxes.length - usedCand.size
  }

  const totalPredRef = matchedPairs + falsePositives + falseNegatives
  const meanBevIoU = matchedPairs > 0 ? iouSum / matchedPairs : totalPredRef === 0 ? 1 : 0
  const detectionF1 =
    totalPredRef === 0 ? 1 : (2 * matchedPairs) / (2 * matchedPairs + falsePositives + falseNegatives)
  const cohenKappa = computeCohenKappa(catPairs)
  const consistencyScore = 0.5 * meanBevIoU + 0.3 * detectionF1 + 0.2 * Math.max(0, cohenKappa)

  return {
    meanBevIoU: Number(meanBevIoU.toFixed(3)),
    detectionF1: Number(detectionF1.toFixed(3)),
    cohenKappa,
    consistencyScore: Number(consistencyScore.toFixed(3)),
    matchedPairs,
    falsePositives,
    falseNegatives,
  }
}

/**
 * Extract structured correction diffs (`accepted` / `modified` / `rejected` / `human_added`)
 * by comparing `auto/prelabel` against `verified/main` to feed Teacher model retraining.
 */
export function extractCorrectionDiff(
  clipId: string,
  prelabelSnap: AnnotationSnapshot,
  verifiedSnap: AnnotationSnapshot,
  anchorTimestampMs = 0,
): CorrectionDiffRecord[] {
  const records: CorrectionDiffRecord[] = []
  const preTracks = prelabelSnap.world.dynamicTracks
  const verTracks = verifiedSnap.world.dynamicTracks
  const allIds = new Set([...Object.keys(preTracks), ...Object.keys(verTracks)])

  for (const trackId of allIds) {
    const pre = preTracks[trackId]
    const ver = verTracks[trackId]

    if (!pre && ver) {
      if (ver.reviewState === 'rejected') continue
      records.push({
        clipId,
        trackId,
        outcome: 'human_added',
        verifiedCategory: ver.category,
      })
      continue
    }

    if (pre && (!ver || ver.reviewState === 'rejected')) {
      records.push({
        clipId,
        trackId,
        outcome: 'rejected',
        prelabelCategory: pre.category,
        reasonCode: ver?.rejectReasonCode ?? 'PRELABEL_FALSE_POSITIVE',
      })
      continue
    }

    if (pre && ver) {
      const preBox =
        materializeFrameBoxes(prelabelSnap.world, anchorTimestampMs, true).find(
          (b) => b.trackId === trackId,
        ) ?? materializeFrameBoxes(prelabelSnap.world, pre.keyframes[0]?.timestampMs ?? 0, true)[0]
      const verBox =
        materializeFrameBoxes(verifiedSnap.world, anchorTimestampMs, true).find(
          (b) => b.trackId === trackId,
        ) ?? materializeFrameBoxes(verifiedSnap.world, ver.keyframes[0]?.timestampMs ?? 0, true)[0]

      const bevIoU =
        preBox && verBox
          ? Number(orientedRectBevIoU(boxToBevRect(preBox), boxToBevRect(verBox)).toFixed(3))
          : 1
      const deltaCenterM =
        preBox && verBox
          ? Number(
              Math.hypot(
                verBox.center[0] - preBox.center[0],
                verBox.center[1] - preBox.center[1],
                verBox.center[2] - preBox.center[2],
              ).toFixed(3),
            )
          : 0
      const deltaYawDeg =
        preBox && verBox
          ? Number(((Math.abs(normalizeAngleRad(verBox.yaw - preBox.yaw)) * 180) / Math.PI).toFixed(2))
          : 0

      const geomChanged =
        pre.category !== ver.category ||
        bevIoU < 0.99 ||
        deltaCenterM > 0.05 ||
        deltaYawDeg > 0.5
      const explicitlyModified = ver.reviewState === 'modified' || geomChanged

      records.push({
        clipId,
        trackId,
        outcome: explicitlyModified ? 'modified' : 'accepted',
        prelabelCategory: pre.category,
        verifiedCategory: ver.category,
        bevIoU,
        deltaCenterM,
        deltaYawDeg,
      })
    }
  }

  return records
}

import { boundsOfPoints, polygonContains, polygonsOverlap, signedArea, unionBounds } from './math'
import type { PlanPoint, PlanRect, Room, Wall, WallOpening } from './types'

// Wall geometry — the band a wall paints, the gaps its openings leave, where a new opening goes, and the rooms walls
// close. File-level helpers behind `seatPlan`; not public API on their own.

// An edge of a wall's centre line — from point `index` to the next (the last back to the first on a closed wall).
// `along` is the unit direction, zero on an edge with no length.
export type WallEdge = { index: number; a: PlanPoint; b: PlanPoint; length: number; along: PlanPoint }

// Where an opening is drawn: the stretch of the centre line it takes (`from` → `to`) and the box across the band.
export type OpeningShape = { index: number; opening: WallOpening; from: PlanPoint; to: PlanPoint; points: PlanPoint[] }

// A corner sharper than this (the mitre this many half-thicknesses long) is cut off square instead.
const MITRE_LIMIT = 4

const ARC_STEP = Math.PI / 36

// A turn smaller than this (radians) is too slight to curve.
const BEND_LEAST = 1e-3

// Corners within this of each other (plan units) are one meeting point of walls.
const MEET = 0.01

// How far two walls sharing a curve overlap (plan units).
const SEAM = 0.5

// Points drawn along one span of a run's spline.
const SPAN_STEPS = 12

// Points closer than this (plan units) are one node when rooms are found — float crumbs of intersections.
const NODE_EPSILON = 1e-3

// Parameters this close to an edge's ends count as on them.
const EPSILON = 1e-9

// How far past the end of its edge an opening still fits it (plan units) — crumbs of the edge's length, as many as the
// schema lets pass.
const FIT_SLACK = 1e-6

export function wallEdgesOf(wall: Pick<Wall, 'points' | 'closed'>): WallEdge[] {
  const { points } = wall
  const count = wall.closed && points.length > 2 ? points.length : points.length - 1
  const edges: WallEdge[] = []

  for (let index = 0; index < count; index++) {
    const a = points[index]!
    const b = points[(index + 1) % points.length]!
    const length = Math.hypot(b.x - a.x, b.y - a.y)
    const along = length === 0 ? { x: 0, y: 0 } : { x: (b.x - a.x) / length, y: (b.y - a.y) / length }
    edges.push({ index, a, b, length, along })
  }

  return edges
}

// The edge of a wall nearest a point — the one a tap on the wall means. Edges of no length are passed over.
export function wallEdgeAt(wall: Pick<Wall, 'points' | 'closed'>, point: PlanPoint): number {
  let best = 0
  let nearest = Infinity

  for (const edge of wallEdgesOf(wall)) {
    if (edge.length === 0) continue

    const t = Math.min(
      edge.length,
      Math.max(0, (point.x - edge.a.x) * edge.along.x + (point.y - edge.a.y) * edge.along.y),
    )

    const distance = Math.hypot(point.x - (edge.a.x + edge.along.x * t), point.y - (edge.a.y + edge.along.y * t))

    if (distance < nearest) {
      nearest = distance
      best = edge.index
    }
  }

  return best
}

// Whether a wall goes round — a closed one needs three corners; with two it is a line drawn there and back.
export function isClosed(wall: Pick<Wall, 'points' | 'closed'>): boolean {
  return wall.closed === true && wall.points.length > 2
}

// The point `at` units along an edge.
export function pointAlong(edge: WallEdge, at: number): PlanPoint {
  return { x: edge.a.x + edge.along.x * at, y: edge.a.y + edge.along.y * at }
}

// The outline of what a wall paints — closed rings in plan units, to fill with the nonzero rule: the band along its
// centre line, `thickness` across, corners mitred (cut square past MITRE_LIMIT), broken where its openings are. A
// free end runs half the thickness past its last point, so two walls whose ends meet fill the corner between them; an
// end at an opening stops square on it. A closed wall without openings is two rings — the outer one and the inner one
// the other way round, which leaves the hole.
export function wallOutlineOf(wall: Wall, bends: readonly WallBend[] = []): PlanPoint[][] {
  const half = wall.thickness / 2

  return piecesOf(wall).flatMap((raw) => {
    const piece = bentOf(wall, raw, bends)

    if (piece.closed) {
      const left = piece.points.map((p, i, all) =>
        joinOf(all[(i - 1 + all.length) % all.length]!, p, all[(i + 1) % all.length]!, half),
      )

      return [left.flatMap((join) => join.left), left.flatMap((join) => join.right).reverse()]
    }

    const { points } = piece

    if (points.length < 2) return []

    const joins = points.map((p, i) => {
      const previous = points[i - 1]
      const next = points[i + 1]

      if (previous && next) return joinOf(previous, p, next, half)
      const from = previous ?? p
      const to = next ?? p
      const d = unit(from, to)
      // A free end runs past its point; an end at an opening stops on it.
      const cap = (i === 0 ? piece.capStart : piece.capEnd) ? half : 0
      const end = i === 0 ? { x: p.x - d.x * cap, y: p.y - d.y * cap } : { x: p.x + d.x * cap, y: p.y + d.y * cap }
      const n = normalOf(d)

      return {
        left: [{ x: end.x + n.x * half, y: end.y + n.y * half }],
        right: [{ x: end.x - n.x * half, y: end.y - n.y * half }],
      }
    })

    return [[...joins.flatMap((join) => join.left), ...joins.flatMap((join) => join.right).reverse()]]
  })
}

// A corner of the walls' centre lines curved round (see `wallBendsOf`). `point` is the wall's corner (its index),
// `at` where it is and `arc` the points this wall draws, in its
// own direction. Where two walls meet end to end they share the curve: the wall ending there draws the first half
// (`part: 'in'`) and the wall starting there the rest (`'out'`); a corner inside one wall is drawn `'whole'`.
export type WallBend = { point: number; at: PlanPoint; arc: PlanPoint[]; part: 'whole' | 'in' | 'out' }

type Arm = { wall: Wall; edge: WallEdge; start: boolean }

// Every corner where the walls turn, curved — found from how the walls meet, the way fences join: a point exactly two
// runs of wall meet at turns round, whether it is a corner of one wall or where two walls' ends touch. Three or more
// runs meeting, or a run ending against another wall's side, stay as they are.
//
// A corner alone between long walls curves along a circle that takes `radius` of wall on each side (a right angle
// turns by that radius, a gentler turn wider). Corners joined by short edges — edges too short to keep a straight as
// long as a curve between them, with no opening — are a round wall drawn in pieces: the whole run is one uniform
// cubic B-spline with its corners as control points (the curve d3's `curveBasis` draws), so it stays inside them, has
// no straight between corners and bends with continuous curvature. At each end two more control points on the long
// wall, `radius` and twice that before the corner, start the spline exactly `radius` along that wall, heading along it
// and not yet bending. Each corner is handed the stretch of curve around it, the run's ends to its neighbours' halfway
// points. A curve never reaches into an opening and takes at most half of an edge it shares with a wall's free end.
//
// A curve takes a little of the room inside its corner. `standing` holds the outlines (convex, like `outlineOf` draws)
// of what stands by the walls, and a corner whose curve would cut into one stays square, as it is without a radius.
export function wallBendsOf(
  walls: readonly Wall[],
  radius: number,
  standing: readonly (readonly PlanPoint[])[] = [],
): Map<string, WallBend[]> {
  const bends = new Map<string, WallBend[]>()

  if (radius <= 0) return bends
  const laid = walls.map((wall) => ({ wall, edges: wallEdgesOf(wall) }))

  const corners = meetingsOf(armsOf(laid)).flatMap((arms) => {
    if (arms.length !== 2) return []
    // SAFETY: the line above checks there are exactly two arms.
    const corner = cornerFrom(arms as [Arm, Arm], radius)

    return corner && !laid.some((run) => crosses(run, corner.at, arms)) ? [corner] : []
  })

  const obstacles = standing.map((outline) => ({ outline, bounds: boundsOfPoints(outline) }))

  for (const { parts } of clearCurvesOf(corners, radius, obstacles)) {
    for (const { wall, bend } of parts) bends.set(wall.id, [...(bends.get(wall.id) ?? []), bend])
  }

  return bends
}

// A corner with its curve, handed to the wall it is in — or half to each of the two it joins.
type Curve = { corner: Corner; parts: { wall: Wall; bend: WallBend }[] }

type Obstacle = { outline: readonly PlanPoint[]; bounds: PlanRect }

function curvesOf(corners: readonly Corner[], radius: number): Curve[] {
  return runsOf(corners, radius).flatMap((run) => {
    const arcs = run.corners.length === 1 && !run.closed ? [arcOfCorner(run.corners[0]!)] : splineArcsOf(run)

    return run.corners.map((corner, i) => ({ corner, parts: partsOf(corner, arcs[i]!) }))
  })
}

// The curves that leave what stands by the walls clear. Without the corners left square the rest of their runs curves
// another way, so it is looked at again until nothing is in the way.
function clearCurvesOf(corners: readonly Corner[], radius: number, obstacles: readonly Obstacle[]): Curve[] {
  const curves = curvesOf(corners, radius)

  const clear = curves.filter(({ parts }) =>
    parts.every(({ wall, bend }) => !cutsInto(bend.arc, wall.thickness / 2, obstacles)),
  )

  if (clear.length === curves.length) return curves

  return clearCurvesOf(
    clear.map(({ corner }) => corner),
    radius,
    obstacles,
  )
}

// Whether the band along a curve, `half` to either side of it, cuts into any of the obstacles.
function cutsInto(arc: readonly PlanPoint[], half: number, obstacles: readonly Obstacle[]): boolean {
  const { x, y, w, h } = boundsOfPoints(arc)

  return obstacles.some(
    ({ outline, bounds }) =>
      bounds.x < x + w + half &&
      x - half < bounds.x + bounds.w &&
      bounds.y < y + h + half &&
      y - half < bounds.y + bounds.h &&
      arc.some((to, i) => i > 0 && polygonsOverlap(bandBetween(arc[i - 1]!, to, half), outline)),
  )
}

function bandBetween(a: PlanPoint, b: PlanPoint, half: number): PlanPoint[] {
  const n = normalOf(unit(a, b))

  return [offset(a, n, half), offset(b, n, half), offset(b, n, -half), offset(a, n, -half)]
}

// A corner two arms make, oriented from `into` to `out`; null when it hardly turns, or turns straight back.
type Corner = {
  into: Arm
  out: Arm
  at: PlanPoint
  d1: PlanPoint
  d2: PlanPoint
  turn: number
  before: number
  after: number
}

function cornerFrom([into, out]: [Arm, Arm], radius: number): Corner | null {
  const at = cornerOf(into, out)

  if (!at) return null
  const towards = awayOf(into)
  const d1 = { x: -towards.x, y: -towards.y }
  const d2 = awayOf(out)
  const turn = Math.acos(Math.min(1, Math.max(-1, d1.x * d2.x + d1.y * d2.y)))

  if (turn < BEND_LEAST || turn > Math.PI - BEND_LEAST) return null
  const before = reachOn(into, at, radius)
  const after = reachOn(out, at, radius)

  return before <= EPSILON || after <= EPSILON ? null : { into, out, at, d1, d2, turn, before, after }
}

function flipped(corner: Corner): Corner {
  const d1 = { x: -corner.d2.x, y: -corner.d2.y }
  const d2 = { x: -corner.d1.x, y: -corner.d1.y }

  return { ...corner, into: corner.out, out: corner.into, d1, d2, before: corner.after, after: corner.before }
}

// Corners linked through the short edges between them, in order — a closed run goes all the way round.
function runsOf(corners: readonly Corner[], radius: number): { corners: Corner[]; closed: boolean }[] {
  const keyOf = (arm: Arm) => `${arm.wall.id}#${arm.edge.index}`
  const linking = (arm: Arm) => shortEdge(arm, radius)
  const byEdge = new Map<string, Corner[]>()

  for (const corner of corners) {
    for (const arm of [corner.into, corner.out]) {
      if (linking(arm)) byEdge.set(keyOf(arm), [...(byEdge.get(keyOf(arm)) ?? []), corner])
    }
  }

  // A corner and its flipped copy hold the same two arms, and an arm belongs to one corner only.
  const same = (a: Corner, b: Corner) => a.into === b.into || a.into === b.out

  const across = (corner: Corner, arm: Arm) =>
    linking(arm) ? byEdge.get(keyOf(arm))?.find((other) => !same(other, corner)) : undefined

  const seen = new Set<Arm>()
  const runs: { corners: Corner[]; closed: boolean }[] = []

  const walk = (first: Corner) => {
    const run = [first]
    seen.add(first.into).add(first.out)
    let closed = false

    for (let current = first; ;) {
      const next = across(current, current.out)

      if (!next) break

      if (same(next, first)) {
        closed = true
        break
      }

      if (seen.has(next.into)) break
      const oriented = keyOf(next.into) === keyOf(current.out) ? next : flipped(next)
      seen.add(next.into).add(next.out)
      run.push(oriented)
      current = oriented
    }

    return { corners: run, closed }
  }

  const starts = corners.filter((corner) => !across(corner, corner.into) || !across(corner, corner.out))

  for (const corner of starts) {
    if (seen.has(corner.into)) continue
    runs.push(walk(across(corner, corner.into) ? flipped(corner) : corner))
  }

  for (const corner of corners) if (!seen.has(corner.into)) runs.push(walk(corner))

  return runs
}

// An edge too short to keep a straight as long as a curve between the curves at its ends, and without an opening.
function shortEdge(arm: Arm, radius: number): boolean {
  return arm.edge.length < 3 * radius && !(arm.wall.openings ?? []).some((o) => o.edge === arm.edge.index)
}

// A corner alone: the circle through it taking `before` and `after` of wall on each side.
function arcOfCorner(corner: Corner): PlanPoint[] {
  const { at, d1, d2, before, after, turn } = corner
  const from = { x: at.x - d1.x * before, y: at.y - d1.y * before }
  const to = { x: at.x + d2.x * after, y: at.y + d2.y * after }

  return conicOf(from, at, to, turn)
}

// A run of corners as one uniform cubic B-spline: each corner's stretch, from halfway along the span before it to
// halfway along the span after it (the run's own ends at the first and last corner).
function splineArcsOf(run: { corners: Corner[]; closed: boolean }): PlanPoint[][] {
  const { corners, closed } = run
  const at = corners.map((corner) => corner.at)

  if (closed) {
    const count = at.length
    const controls = (span: number) => [-1, 0, 1, 2].map((k) => at[(((span + k) % count) + count) % count]!)

    return at.map((_, i) => [...sampleOf(controls(i - 1), 0.5, 1), ...sampleOf(controls(i), 0, 0.5).slice(1)])
  }

  const first = corners[0]!
  const last = corners.at(-1)!
  const along = (p: PlanPoint, d: PlanPoint, by: number) => ({ x: p.x + d.x * by, y: p.y + d.y * by })

  const points = [
    along(first.at, first.d1, -2 * first.before),
    along(first.at, first.d1, -first.before),
    ...at,
    along(last.at, last.d2, last.after),
    along(last.at, last.d2, 2 * last.after),
  ]

  const span = (j: number) => points.slice(j, j + 4)
  const lastSpan = points.length - 4

  return at.map((_, i) => [
    ...sampleOf(span(i), i === 0 ? 0 : 0.5, 1),
    ...sampleOf(span(i + 1), 0, i + 1 === lastSpan ? 1 : 0.5).slice(1),
  ])
}

// Points of one span of a uniform cubic B-spline (four control points) from parameter `from` to `to`.
function sampleOf(q: readonly PlanPoint[], from: number, to: number): PlanPoint[] {
  const steps = Math.max(1, Math.round((to - from) * SPAN_STEPS))

  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = from + ((to - from) * i) / steps
    const u = 1 - t
    const w = [u * u * u, 3 * t * t * t - 6 * t * t + 4, -3 * t * t * t + 3 * t * t + 3 * t + 1, t * t * t]

    return {
      x: (w[0]! * q[0]!.x + w[1]! * q[1]!.x + w[2]! * q[2]!.x + w[3]! * q[3]!.x) / 6,
      y: (w[0]! * q[0]!.y + w[1]! * q[1]!.y + w[2]! * q[2]!.y + w[3]! * q[3]!.y) / 6,
    }
  })
}

// A corner's curve as its walls draw it — whole when the corner is inside one wall, half by each of two walls meeting.
function partsOf(corner: Corner, arc: PlanPoint[]): Curve['parts'] {
  const { into, out, at } = corner
  const pointOf = (arm: Arm) => (arm.start ? arm.edge.index : (arm.edge.index + 1) % arm.wall.points.length)

  const free = (arm: Arm) => !isClosed(arm.wall) && (pointOf(arm) === 0 || pointOf(arm) === arm.wall.points.length - 1)

  // One corner of one wall — a point repeated there still makes one corner, but an open wall's two ends meeting are
  // two ends.
  if (into.wall === out.wall && samePoint(endOf(into), endOf(out)) && !(free(into) && free(out))) {
    const whole = into.start ? [...arc].reverse() : arc

    return [{ wall: into.wall, bend: { point: pointOf(into), at, arc: whole, part: 'whole' } }]
  }

  const middle = Math.floor((arc.length - 1) / 2)

  const partOf = (arm: Arm, half: PlanPoint[]): Curve['parts'][number] => {
    const ahead = (arm === into) !== arm.start
    const part = arm.start ? 'out' : 'in'

    return { wall: arm.wall, bend: { point: pointOf(arm), at, arc: ahead ? half : [...half].reverse(), part } }
  }

  return [partOf(into, arc.slice(0, middle + 1)), partOf(out, arc.slice(middle))]
}

// A room's floor with each corner curved the way the walls round it are — the outline to paint, where `points` stays
// the one to measure and hit-test.
export function roomFloorOf(room: Room, bends: ReadonlyMap<string, readonly WallBend[]>): PlanPoint[] {
  const around = room.walls.flatMap((id) => bends.get(id) ?? [])

  if (around.length === 0) return room.points

  return room.points.flatMap((p, i, all) => {
    const here = around.filter(({ at }) => Math.hypot(at.x - p.x, at.y - p.y) < NODE_EPSILON)
    const whole = here.find((bend) => bend.part === 'whole')
    const halves = here.filter((bend) => bend.part !== 'whole')
    const toMiddle = (bend: WallBend) => (bend.part === 'in' ? bend.arc : [...bend.arc].reverse())

    const arc = whole
      ? whole.arc
      : halves.length === 2
        ? [...toMiddle(halves[0]!), ...toMiddle(halves[1]!).reverse().slice(1)]
        : null

    if (!arc) return [p]
    const previous = all[(i - 1 + all.length) % all.length]!
    const first = arc[0]!
    const last = arc.at(-1)!

    return Math.hypot(first.x - previous.x, first.y - previous.y) <=
      Math.hypot(last.x - previous.x, last.y - previous.y)
      ? arc
      : [...arc].reverse()
  })
}

// The ends of every edge with a length, grouped by the point they are at.
function armsOf(laid: readonly { wall: Wall; edges: readonly WallEdge[] }[]): Arm[][] {
  const nodes = new Map<string, Arm[]>()

  for (const { wall, edges } of laid) {
    for (const edge of edges) {
      if (edge.length === 0) continue

      for (const start of [true, false]) {
        const key = nodeOf(start ? edge.a : edge.b)

        nodes.set(key, [...(nodes.get(key) ?? []), { wall, edge, start }])
      }
    }
  }

  return [...nodes.values()]
}

// Every point arms meet at, with the lone ends that come close paired up.
function meetingsOf(groups: Arm[][]): Arm[][] {
  return [...groups.filter((arms) => arms.length !== 1), ...pairsOf(groups)]
}

// Open ends that stop short of each other or run past — within half a wall's thickness — meet, the way fence posts
// placed side by side join: each such pair of lone ends becomes one meeting point.
function pairsOf(groups: Arm[][]): [Arm, Arm][] {
  const lone = groups.flatMap((arms) => (arms.length === 1 ? arms : []))
  const paired = new Set<Arm>()
  const met: [Arm, Arm][] = []

  for (const arm of lone) {
    if (paired.has(arm)) continue

    const p = endOf(arm)

    const other = lone.find(
      (candidate) =>
        candidate !== arm &&
        !paired.has(candidate) &&
        Math.hypot(endOf(candidate).x - p.x, endOf(candidate).y - p.y) <=
          Math.max(arm.wall.thickness, candidate.wall.thickness) / 2,
    )

    if (!other) continue
    paired.add(arm)
    paired.add(other)
    met.push([arm, other])
  }

  return met
}

// Where two arms meet: their shared end, or where their centre lines cross when their ends only come close.
function cornerOf(a: Arm, b: Arm): PlanPoint | null {
  const p = endOf(a)
  const q = endOf(b)

  if (samePoint(p, q)) return p
  const turn = a.edge.along.x * b.edge.along.y - a.edge.along.y * b.edge.along.x

  if (Math.abs(turn) < EPSILON) return null
  const t = ((q.x - p.x) * b.edge.along.y - (q.y - p.y) * b.edge.along.x) / turn
  const at = { x: p.x + a.edge.along.x * t, y: p.y + a.edge.along.y * t }
  const reach = Math.max(a.wall.thickness, b.wall.thickness)

  // Ends close together but nearly parallel cross far off — no corner there.
  return Math.hypot(at.x - p.x, at.y - p.y) > reach || Math.hypot(at.x - q.x, at.y - q.y) > reach ? null : at
}

function endOf(arm: Arm): PlanPoint {
  return arm.start ? arm.edge.a : arm.edge.b
}

// The way along an arm away from the point it meets the others at.
function awayOf(arm: Arm): PlanPoint {
  return arm.start ? arm.edge.along : { x: -arm.edge.along.x, y: -arm.edge.along.y }
}

// How far a curve runs along an arm from the meeting point `at`: `radius`, or half the edge when what would stay
// straight between the curves at its two ends is shorter than a curve — a short edge is part of the curve, not a
// straight of its own. Never into an opening. Measured from `at`, which lies off the arm's end when ends only come close.
function reachOn(arm: Arm, at: PlanPoint, radius: number): number {
  const end = endOf(arm)
  const away = awayOf(arm)
  const behind = (at.x - end.x) * away.x + (at.y - end.y) * away.y
  const length = arm.edge.length - behind
  const openings = (arm.wall.openings ?? []).filter((o) => o.edge === arm.edge.index)
  const clear = openings.map((o) => (arm.start ? o.at : arm.edge.length - o.at - o.width) - behind)
  const reach = length - 2 * radius < radius ? length / 2 : radius

  return Math.min(reach, ...clear)
}

// A wall other than the two arms' edges running within half its thickness of a meeting point — a third run there. The
// arms' own wall carrying on from their far ends is no third run: that is a jog shorter than the wall is thick.
function crosses(run: { wall: Wall; edges: readonly WallEdge[] }, at: PlanPoint, arms: readonly Arm[]): boolean {
  const { wall, edges } = run
  const own = arms.filter((arm) => arm.wall === wall)

  return edges.some(
    (edge) =>
      edge.length > 0 &&
      !own.some(
        (arm) =>
          arm.edge.index === edge.index || (arm.start ? samePoint(edge.a, arm.edge.b) : samePoint(edge.b, arm.edge.a)),
      ) &&
      distanceToEdge(edge, at).distance < wall.thickness / 2,
  )
}

// A hair past `to` coming from `from` — two walls sharing a curve overlap there, so no seam shows between them.
function past(from: PlanPoint, to: PlanPoint): PlanPoint {
  const d = unit(from, to)

  return { x: to.x + d.x * SEAM, y: to.y + d.y * SEAM }
}

function nodeOf(p: PlanPoint): string {
  return `${Math.round(p.x / MEET)}|${Math.round(p.y / MEET)}`
}

// A piece's centre line with the corners its bends curve swapped for their arcs, and its ends opened where a bend
// carries it on into another wall.
function bentOf(wall: Wall, piece: ReturnType<typeof piecesOf>[number], bends: readonly WallBend[]) {
  if (bends.length === 0) return piece
  const last = wall.points.length - 1
  const starting = piece.capStart ? bends.find((b) => b.part === 'out' && b.point === 0) : undefined
  const ending = piece.capEnd ? bends.find((b) => b.part === 'in' && b.point === last) : undefined

  const points = piece.points.flatMap((p, i) => {
    if (i === 0 && starting) return [past(starting.arc[1]!, starting.arc[0]!), ...starting.arc]

    if (i === piece.points.length - 1 && ending) return [...ending.arc, past(ending.arc.at(-2)!, ending.arc.at(-1)!)]
    const inner = piece.closed || (i > 0 && i < piece.points.length - 1)
    const bend = inner ? bends.find((b) => b.part === 'whole' && samePoint(b.at, p)) : undefined

    return bend ? bend.arc : [p]
  })

  return {
    ...piece,
    points: withoutRepeats(points, piece.closed),
    capStart: piece.capStart && !starting,
    capEnd: piece.capEnd && !ending,
  }
}

// The rectangle around everything a wall paints, its openings filled in.
export function wallBoundsOf(wall: Wall): PlanRect {
  return boundsOfPoints(wallOutlineOf({ ...wall, openings: [] }).flat())
}

// Whether a point lies on a wall's band — within half its thickness of the centre line, openings included.
export function wallContains(wall: Wall, point: PlanPoint, slack = 0): boolean {
  return wallEdgesOf(wall).some((edge) => distanceToEdge(edge, point).distance <= wall.thickness / 2 + slack)
}

// Where each opening is drawn — the stretch of the centre line it takes and the box across the band. Openings whose
// edge is gone are left out.
export function openingShapesOf(wall: Wall): OpeningShape[] {
  const edges = wallEdgesOf(wall)
  const half = wall.thickness / 2

  return (wall.openings ?? []).flatMap((opening, index) => {
    const edge = edges[opening.edge]

    if (!edge || edge.length === 0) return []
    const from = pointAlong(edge, Math.max(0, opening.at))
    const to = pointAlong(edge, Math.min(edge.length, opening.at + opening.width))
    const n = normalOf(edge.along)
    const across = (p: PlanPoint, side: number) => ({ x: p.x + n.x * half * side, y: p.y + n.y * half * side })

    return [{ index, opening, from, to, points: [across(from, 1), across(to, 1), across(to, -1), across(from, -1)] }]
  })
}

// The last whole unit along an edge an opening `width` wide can start at and still end on it — negative when the edge is
// shorter than the opening.
export function lastStartOn(edge: Pick<WallEdge, 'length'>, width: number): number {
  return Math.floor(edge.length - width + FIT_SLACK)
}

// Where an opening `width` wide goes for a point: in the nearest wall edge within `reach`, centred where the point
// meets it and kept within the edge, at a whole unit. `far` when no wall is that near, `short` when the nearest edge
// is shorter than the opening, `taken` when it would cut into an opening already there.
export function openingAt(
  walls: readonly Wall[],
  point: PlanPoint,
  width: number,
  reach: number,
): { wall: string; opening: WallOpening } | 'far' | 'short' | 'taken' {
  let nearest: { wall: Wall; edge: WallEdge; t: number; distance: number } | null = null

  for (const wall of walls) {
    for (const edge of wallEdgesOf(wall)) {
      if (edge.length === 0) continue
      const { t, distance } = distanceToEdge(edge, point)

      if (distance <= reach + wall.thickness / 2 && (nearest === null || distance < nearest.distance))
        nearest = { wall, edge, t, distance }
    }
  }

  if (nearest === null) return 'far'
  const { wall, edge, t } = nearest
  const last = lastStartOn(edge, width)

  if (last < 0) return 'short'
  const at = Math.min(last, Math.max(0, Math.round(t * edge.length - width / 2)))
  const clash = (wall.openings ?? []).some((o) => o.edge === edge.index && o.at < at + width && at < o.at + o.width)

  if (clash) return 'taken'

  return { wall: wall.id, opening: { edge: edge.index, at, width } }
}

// The rooms walls close — every area their centre lines go all the way round, however many walls that takes: a
// partition across a room makes two, rooms built side by side share their wall. An open wall's end within a wall's
// half thickness of another wall meets it there. Openings do not break a room. Each room once, its points running
// clockwise; an area inside another is a room of its own (the outer one does not leave a hole for it).
export function roomsOf(walls: readonly Wall[]): Room[] {
  const segments = segmentsOf(walls)
  // Every point where a segment meets another splits it there.
  const cuts = segments.map(() => [0, 1])

  for (let i = 0; i < segments.length; i++) {
    for (let j = i + 1; j < segments.length; j++) {
      const [u, v] = meetingOf(segments[i]!, segments[j]!)
      cuts[i]!.push(...u)
      cuts[j]!.push(...v)
    }
  }

  const nodes = new Map<string, PlanPoint>()
  const edges = new Map<string, { from: string; to: string; walls: Set<string> }>()

  const nodeOf = (p: PlanPoint) => {
    const key = `${Math.round(p.x / NODE_EPSILON)}:${Math.round(p.y / NODE_EPSILON)}`

    if (!nodes.has(key)) nodes.set(key, p)

    return key
  }

  segments.forEach((segment, i) => {
    const ts = [...new Set(cuts[i]!.map((t) => Math.min(1, Math.max(0, t))))].sort((p, q) => p - q)

    for (let k = 1; k < ts.length; k++) {
      const from = nodeOf(lerp(segment.a, segment.b, ts[k - 1]!))
      const to = nodeOf(lerp(segment.a, segment.b, ts[k]!))

      if (from === to) continue
      const key = from < to ? `${from}|${to}` : `${to}|${from}`
      const edge = edges.get(key)

      if (edge) edge.walls.add(segment.wall)
      else edges.set(key, { from, to, walls: new Set([segment.wall]) })
    }
  })
  // Neighbours by node — ends that lead nowhere are pruned, so a wall sticking out of a room does not split its outline.
  const neighbours = new Map<string, Set<string>>()

  for (const { from, to } of edges.values()) {
    neighbours.set(from, (neighbours.get(from) ?? new Set()).add(to))
    neighbours.set(to, (neighbours.get(to) ?? new Set()).add(from))
  }

  const loose = [...neighbours.keys()].filter((key) => neighbours.get(key)!.size < 2)

  while (loose.length > 0) {
    const key = loose.pop()!

    for (const other of neighbours.get(key) ?? []) {
      const rest = neighbours.get(other)!
      rest.delete(key)

      if (rest.size === 1) loose.push(other)
    }

    neighbours.delete(key)
  }

  // Each node's neighbours by the direction they lie in; walking a half edge, the next one turns as far right as it
  // can — that walks every bounded area clockwise (positive area, y down) and the outside of each cluster the other way.
  const sorted = new Map(
    [...neighbours].map(([key, around]) => {
      const p = nodes.get(key)!
      const angle = (other: string) => Math.atan2(nodes.get(other)!.y - p.y, nodes.get(other)!.x - p.x)

      return [key, [...around].sort((a, b) => angle(a) - angle(b))]
    }),
  )

  const seen = new Set<string>()
  const rooms: Room[] = []

  for (const [start, around] of sorted) {
    for (const first of around) {
      if (seen.has(`${start}>${first}`)) continue
      const cycle: string[] = []
      const ids = new Set<string>()
      let from = start
      let to = first

      while (!seen.has(`${from}>${to}`)) {
        seen.add(`${from}>${to}`)
        cycle.push(from)
        const key = from < to ? `${from}|${to}` : `${to}|${from}`

        for (const id of edges.get(key)!.walls) ids.add(id)
        const list = sorted.get(to)!
        const back = list.indexOf(from)
        const next = list[(back - 1 + list.length) % list.length]!
        from = to
        to = next
      }

      const points = withoutStraights(cycle.map((key) => nodes.get(key)!))

      if (points.length >= 3 && signedArea(points) > NODE_EPSILON) rooms.push({ points, walls: [...ids].sort() })
    }
  }

  return rooms
}

// The innermost room containing a point, or null.
export function roomAt(rooms: readonly Room[], point: PlanPoint): Room | null {
  let found: Room | null = null

  for (const room of rooms) {
    if (!polygonContains(room.points, point)) continue

    if (found === null || Math.abs(signedArea(room.points)) < Math.abs(signedArea(found.points))) found = room
  }

  return found
}

// The rectangle around several walls' bands, or null for none.
export function wallsBoundsOf(walls: readonly Wall[]): PlanRect | null {
  return unionBounds(walls.map(wallBoundsOf))
}

type EdgeDistance = { t: number; distance: number }

// How far a point lies from an edge, and where along it (0 at `a`, 1 at `b`) its nearest point is.
export function distanceToEdge(edge: WallEdge, point: PlanPoint): EdgeDistance {
  if (edge.length === 0) return { t: 0, distance: Math.hypot(point.x - edge.a.x, point.y - edge.a.y) }
  const u = (point.x - edge.a.x) * edge.along.x + (point.y - edge.a.y) * edge.along.y
  const t = Math.min(1, Math.max(0, u / edge.length))
  const foot = pointAlong(edge, t * edge.length)

  return { t, distance: Math.hypot(point.x - foot.x, point.y - foot.y) }
}

// A wall's centre line cut where its openings are — the pieces left standing, in order. A piece starting or ending at
// the wall's own end has a free end there (`capStart`, `capEnd`); a closed wall without openings is one closed piece.
function piecesOf(wall: Wall): { points: PlanPoint[]; closed: boolean; capStart: boolean; capEnd: boolean }[] {
  const edges = wallEdgesOf(wall)
  const closed = isClosed(wall)
  const openings = (wall.openings ?? []).filter((o) => edges[o.edge] !== undefined && o.width > 0)

  if (openings.length === 0) {
    const points = withoutRepeats(wall.points, closed)

    return [{ points, closed, capStart: !closed, capEnd: !closed }]
  }

  // What stands of each edge, from its start.
  const runs = edges.flatMap((edge) => {
    const gaps = openings
      .filter((o) => o.edge === edge.index)
      .map((o) => [Math.max(0, o.at), Math.min(edge.length, o.at + o.width)] as const)
      .sort((p, q) => p[0] - q[0])

    const standing: { edge: WallEdge; from: number; to: number }[] = []
    let t = 0

    for (const [from, to] of gaps) {
      if (from > t) standing.push({ edge, from: t, to: from })
      t = Math.max(t, to)
    }

    if (t < edge.length || (edge.length === 0 && gaps.length === 0)) standing.push({ edge, from: t, to: edge.length })

    return standing
  })

  const chains: (typeof runs)[] = []

  for (const run of runs) {
    const last = chains.at(-1)?.at(-1)

    const joins =
      last !== undefined && last.to === last.edge.length && run.from === 0 && run.edge.index === last.edge.index + 1

    if (joins) chains.at(-1)!.push(run)
    else chains.push([run])
  }

  // Round a closed wall, the piece through its first corner is one.
  const first = chains[0]?.[0]
  const tail = chains.at(-1)?.at(-1)

  if (closed && chains.length > 1 && first && tail && first.from === 0 && first.edge.index === 0) {
    if (tail.to === tail.edge.length && tail.edge.index === edges.length - 1)
      chains[0] = [...chains.pop()!, ...chains[0]!]
  }

  return chains.map((chain) => {
    const start = chain[0]!
    const end = chain.at(-1)!

    const points = withoutRepeats(
      [pointAlong(start.edge, start.from), ...chain.map((run) => pointAlong(run.edge, run.to))],
      false,
    )

    return {
      points,
      closed: false,
      capStart: !closed && start.edge.index === 0 && start.from === 0,
      capEnd: !closed && end.edge.index === edges.length - 1 && end.to === end.edge.length,
    }
  })
}

// The band's sides at a point between two others: the outside of a turn follows a circle round the point, half the
// thickness out, and the inside meets in a mitre — or in a square cut when the turn is too sharp (or turns straight
// back).
function joinOf(previous: PlanPoint, p: PlanPoint, next: PlanPoint, half: number) {
  const d2 = unit(p, next)
  const n1 = normalOf(unit(previous, p))
  const n2 = normalOf(d2)
  const sum = { x: n1.x + n2.x, y: n1.y + n2.y }
  const size = Math.hypot(sum.x, sum.y)
  const m = size < EPSILON ? null : { x: sum.x / size, y: sum.y / size }
  const reach = m ? half / (m.x * n1.x + m.y * n1.y) : Infinity

  if (!m || reach > half * MITRE_LIMIT) {
    return {
      left: [offset(p, n1, half), offset(p, n2, half)],
      right: [offset(p, n1, -half), offset(p, n2, -half)],
    }
  }

  const inward = n1.x * d2.x + n1.y * d2.y

  if (Math.abs(inward) < EPSILON) return { left: [offset(p, m, reach)], right: [offset(p, m, -reach)] }

  return inward > 0
    ? { left: [offset(p, m, reach)], right: arcOf(p, { x: -n1.x, y: -n1.y }, { x: -n2.x, y: -n2.y }, half) }
    : { left: arcOf(p, n1, n2, half), right: [offset(p, m, -reach)] }
}

// The curve from `from` to `to` that leaves along the wall coming into `corner` and arrives along the wall going out of
// it — a rational quadratic with `corner` as its control point, weighted so that equal lengths each side make a
// circular arc; unequal ones still meet both walls without a kink. An even number of steps, each turning at most
// ARC_STEP, so a curve shared by two walls splits at a point on it.
function conicOf(from: PlanPoint, corner: PlanPoint, to: PlanPoint, turn: number): PlanPoint[] {
  const w = Math.cos(turn / 2)
  const least = Math.max(2, Math.ceil(turn / ARC_STEP))
  const steps = least + (least % 2)

  return Array.from({ length: steps + 1 }, (_, i) => {
    if (i === 0) return from

    if (i === steps) return to

    const t = i / steps
    const a = (1 - t) * (1 - t)
    const b = 2 * w * t * (1 - t)
    const c = t * t
    const sum = a + b + c

    return {
      x: (a * from.x + b * corner.x + c * to.x) / sum,
      y: (a * from.y + b * corner.y + c * to.y) / sum,
    }
  })
}

// Points on the circle of a radius round a point, from one direction to another the short way, a step at most
// ARC_STEP apart.
function arcOf(p: PlanPoint, from: PlanPoint, to: PlanPoint, radius: number): PlanPoint[] {
  const start = Math.atan2(from.y, from.x)
  const sweep = Math.atan2(from.x * to.y - from.y * to.x, from.x * to.x + from.y * to.y)
  const steps = Math.max(1, Math.ceil(Math.abs(sweep) / ARC_STEP))

  return Array.from({ length: steps + 1 }, (_, i) => {
    const angle = start + (sweep * i) / steps

    return { x: p.x + Math.cos(angle) * radius, y: p.y + Math.sin(angle) * radius }
  })
}

type Segment = { a: PlanPoint; b: PlanPoint; wall: string; half: number }

// Every edge of every wall with a length, an open wall's ends moved onto the wall they stop within half a thickness
// of — onto its centre line, where they meet.
function segmentsOf(walls: readonly Wall[]): Segment[] {
  const all = walls.flatMap((wall) =>
    wallEdgesOf(wall).flatMap((edge) =>
      edge.length === 0 ? [] : [{ a: edge.a, b: edge.b, wall: wall.id, half: wall.thickness / 2, edge: edge.index }],
    ),
  )

  const moved = new Map<string, PlanPoint>()
  const endKey = (arm: Arm) => `${arm.wall.id}:${arm.start ? arm.edge.index : arm.edge.index + 1}`

  // Ends that meet each other go to where their centre lines cross — the corner their curve is drawn round.
  for (const pair of pairsOf(armsOf(walls.map((wall) => ({ wall, edges: wallEdgesOf(wall) }))))) {
    const at = cornerOf(...pair)

    if (at) for (const arm of pair) moved.set(endKey(arm), at)
  }

  for (const wall of walls) {
    if (isClosed(wall) || wall.points.length < 2) continue
    const last = wall.points.length - 1

    for (const end of [0, last]) {
      if (moved.has(`${wall.id}:${end}`)) continue
      const p = wall.points[end]!
      let best: { point: PlanPoint; distance: number } | null = null

      for (const s of all) {
        // Not onto the wall's own edge at that end.
        if (s.wall === wall.id && (s.edge === end || s.edge === end - 1)) continue

        const edge = {
          index: 0,
          a: s.a,
          b: s.b,
          length: Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y),
          along: unit(s.a, s.b),
        }

        const { t, distance } = distanceToEdge(edge, p)

        if (distance > EPSILON && distance <= s.half + 0.5 && (best === null || distance < best.distance))
          best = { point: pointAlong(edge, t * edge.length), distance }
      }

      if (best) moved.set(`${wall.id}:${end}`, best.point)
    }
  }

  return walls.flatMap((wall) =>
    wallEdgesOf(wall).flatMap((edge): Segment[] => {
      if (edge.length === 0) return []
      const next = (edge.index + 1) % wall.points.length
      const a = moved.get(`${wall.id}:${edge.index}`) ?? edge.a
      const b = moved.get(`${wall.id}:${next}`) ?? edge.b

      return [{ a, b, wall: wall.id, half: wall.thickness / 2 }]
    }),
  )
}

// Where two segments meet, as parameters along each (0 at `a`, 1 at `b`): a crossing or a touch, or — lying along
// one line — each one's ends that fall on the other.
function meetingOf(s: Segment, t: Segment): [number[], number[]] {
  const r = { x: s.b.x - s.a.x, y: s.b.y - s.a.y }
  const q = { x: t.b.x - t.a.x, y: t.b.y - t.a.y }
  const w = { x: t.a.x - s.a.x, y: t.a.y - s.a.y }
  const denom = cross(r, q)
  const rr = r.x * r.x + r.y * r.y
  const qq = q.x * q.x + q.y * q.y
  const tolerance = 1e-9 * Math.sqrt(rr * qq)

  if (Math.abs(denom) > tolerance) {
    const u = cross(w, q) / denom
    const v = cross(w, r) / denom
    const slackU = NODE_EPSILON / Math.sqrt(rr)
    const slackV = NODE_EPSILON / Math.sqrt(qq)

    if (u < -slackU || u > 1 + slackU || v < -slackV || v > 1 + slackV) return [[], []]

    return [[u], [v]]
  }

  // Parallel — they meet only lying along one line.
  if (Math.abs(cross(w, r)) / Math.sqrt(rr) > NODE_EPSILON) return [[], []]
  const along = (p: PlanPoint, a: PlanPoint, d: PlanPoint, dd: number) => ((p.x - a.x) * d.x + (p.y - a.y) * d.y) / dd
  const onS = [along(t.a, s.a, r, rr), along(t.b, s.a, r, rr)].filter((u) => u > -EPSILON && u < 1 + EPSILON)
  const onT = [along(s.a, t.a, q, qq), along(s.b, t.a, q, qq)].filter((v) => v > -EPSILON && v < 1 + EPSILON)

  return [onS, onT]
}

// A closed outline without corners that lie straight between their neighbours.
function withoutStraights(points: readonly PlanPoint[]): PlanPoint[] {
  return points.filter((p, i) => {
    const previous = points[(i - 1 + points.length) % points.length]!
    const next = points[(i + 1) % points.length]!

    return Math.abs(cross({ x: p.x - previous.x, y: p.y - previous.y }, { x: next.x - p.x, y: next.y - p.y })) > 1e-6
  })
}

// Points without one repeated right after itself (round the end too, for a closed line).
function withoutRepeats(points: readonly PlanPoint[], closed: boolean): PlanPoint[] {
  const kept = points.filter((p, i) => i === 0 || !samePoint(p, points[i - 1]!))

  if (closed && kept.length > 1 && samePoint(kept[0]!, kept.at(-1)!)) kept.pop()

  return kept
}

function samePoint(a: PlanPoint, b: PlanPoint): boolean {
  return Math.abs(a.x - b.x) < EPSILON && Math.abs(a.y - b.y) < EPSILON
}

function unit(from: PlanPoint, to: PlanPoint): PlanPoint {
  const length = Math.hypot(to.x - from.x, to.y - from.y)

  return length === 0 ? { x: 1, y: 0 } : { x: (to.x - from.x) / length, y: (to.y - from.y) / length }
}

// The left normal of a direction (y down: a quarter turn anticlockwise on screen).
function normalOf(d: PlanPoint): PlanPoint {
  return { x: d.y, y: -d.x }
}

function offset(p: PlanPoint, n: PlanPoint, distance: number): PlanPoint {
  return { x: p.x + n.x * distance, y: p.y + n.y * distance }
}

function lerp(a: PlanPoint, b: PlanPoint, t: number): PlanPoint {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

function cross(a: PlanPoint, b: PlanPoint): number {
  return a.x * b.y - a.y * b.x
}

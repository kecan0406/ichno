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

// How far two walls sharing a corner overlap (plan units).
const SEAM = 0.5

// A wall coming at another within this much (the sine of the angle) of running along it does not end against it.
const LEAST_CROSSING = 0.1

// Points drawn along one span of a run's spline, and along a curve its walls narrow in.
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
export function wallOutlineOf(wall: Wall, joins: readonly WallJoin[] = []): PlanPoint[][] {
  const half = wall.thickness / 2
  const last = wall.points.length - 1

  return piecesOf(wall).flatMap(({ points, closed, capStart, capEnd }) => {
    if (points.length < 2) return []

    const sides = points.map((p, i, all): Sides => {
      const previous = all[i - 1] ?? (closed ? all.at(-1) : undefined)
      const next = all[i + 1] ?? (closed ? all[0] : undefined)

      if (previous && next) {
        return joins.find((join) => join.part === 'whole' && samePoint(join.at, p)) ?? mitred(previous, p, next, half)
      }

      const from = previous ?? p
      const to = next ?? p
      const free = previous ? capEnd : capStart
      const end = previous ? last : 0
      const join = free ? joins.find((candidate) => candidate.part !== 'whole' && candidate.point === end) : undefined

      if (join) return join.part === 'end' ? join : overlapping(join)
      const d = unit(from, to)
      const n = normalOf(d)
      // A free end runs past its point; an end at an opening stops on it.
      const cap = free ? (previous ? half : -half) : 0
      const tip = { x: p.x + d.x * cap, y: p.y + d.y * cap }

      return { left: [offset(tip, n, half)], right: [offset(tip, n, -half)] }
    })

    const left = sides.flatMap((side) => side.left)
    const right = sides.flatMap((side) => side.right).reverse()

    return closed ? [left, right] : [[...left, ...right]]
  })
}

// The two faces of a wall along a stretch of it, in the wall's own direction.
type Sides = { left: readonly PlanPoint[]; right: readonly PlanPoint[] }

// A half of a corner two walls share, a hair past the middle of it along either face — the walls overlap there, so no
// seam shows between them.
function overlapping({ part, left, right }: WallJoin): Sides {
  const [middle, before] = part === 'in' ? [-1, -2] : [0, 1]
  const across = unit(right.at(middle)!, left.at(middle)!)
  const on = part === 'in' ? { x: -across.y, y: across.x } : { x: across.y, y: -across.x }

  const past = (face: readonly PlanPoint[]) => {
    const p = face.at(middle)!
    const d = unit(face.at(before) ?? p, p)

    // Straight on where the face turns about one point, or folds back inside a tight curve.
    return offset(p, d.x * on.x + d.y * on.y > FOLLOWS ? d : on, SEAM)
  }

  return part === 'in'
    ? { left: [...left, past(left)], right: [...right, past(right)] }
    : { left: [past(left), ...left], right: [past(right), ...right] }
}

// How closely (the cosine) a face has to run the way its wall goes to be followed past the middle of a corner.
const FOLLOWS = 0.7

// How a wall goes round a corner, or ends where it meets others (see `wallJoinsOf`). `point` is the wall's corner (its
// index), `at` where it is and `arc` the centre line this wall draws there, in its own direction; `left` and `right` are
// its two faces beside it, a point of each for every point of `arc` — the wall runs straight up to the first of them and
// on from the last. Where two walls meet end to end they share the corner: the wall ending there draws the first half
// (`part: 'in'`) and the wall starting there the rest (`'out'`); a corner inside one wall is drawn `'whole'`, and listed
// only when it curves. `'end'` is a wall's own end, stopped at the far face of a wall it runs into.
export type WallJoin = {
  point: number
  at: PlanPoint
  part: 'whole' | 'in' | 'out' | 'end'
  curved: boolean
  arc: readonly PlanPoint[]
  left: readonly PlanPoint[]
  right: readonly PlanPoint[]
}

type Arm = { wall: Wall; edge: WallEdge; start: boolean }

// How the walls meet — found from where they lie, the way fences join. A point exactly two runs of wall meet at turns
// round, curved with a `radius`, whether it is a corner of one wall or where two walls' ends touch; three or more runs
// meeting, or a run ending against another wall's side, stay straight.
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
// of what stands by the walls, and a corner whose curve would cut into one stays square, as it is without a radius. It
// leaves a little on the outside, too: where the end of another wall would show there or lose touch, the curve starts
// only past it, and where there is no room for that the corner stays square.
//
// Walls of different thickness meet without a step: along a curve the band narrows from one to the other, and at a square
// corner their faces run on until they cross. An end that meets a wall any other way — against its side, or where three
// or more runs meet — stops a hair inside that wall's far face instead of showing on the other side or in the face
// itself; one that does not reach it is left as it is.
export function wallJoinsOf(
  walls: readonly Wall[],
  radius: number,
  standing: readonly (readonly PlanPoint[])[] = [],
): Map<string, WallJoin[]> {
  const laid = walls.map((wall) => ({ wall, edges: wallEdgesOf(wall) }))

  const corners = meetingsOf(armsOf(laid)).flatMap((arms) => {
    if (arms.length !== 2) return []
    // SAFETY: the line above checks there are exactly two arms.
    const corner = cornerFrom(arms as [Arm, Arm], radius)

    return corner && !laid.some((run) => crosses(run, corner.at, arms)) ? [corner] : []
  })

  const ends = laid.flatMap(({ wall, edges }) =>
    endsOf(wall, edges).map((arm): End => ({ arm, join: stoppedAt(arm, laid) })),
  )

  const cornered = armsIn(corners)

  const curves = clearCurvesOf(
    corners.filter((corner) => corner.before > EPSILON && corner.after > EPSILON),
    radius,
    standing.map((outline) => ({ outline, bounds: boundsOfPoints(outline) })),
    ends.filter(({ arm }) => !cornered.has(keyOf(arm))),
  )

  const curved = armsIn(curves.map(({ corner }) => corner))

  const square = corners.flatMap((corner) => {
    const rims = curved.has(keyOf(corner.into)) || isInside(corner) ? null : squareOf(corner)

    return rims ? [{ corner, parts: partsOf(corner, rims, false) }] : []
  })

  const drawn = [...curves, ...square]
  const joined = armsIn(drawn.map(({ corner }) => corner))
  const stopped = ends.flatMap(({ arm, join }) => (join && !joined.has(keyOf(arm)) ? [{ wall: arm.wall, join }] : []))

  const joins = new Map<string, WallJoin[]>()

  for (const { wall, join } of [...drawn.flatMap(({ parts }) => parts), ...stopped]) {
    joins.set(wall.id, [...(joins.get(wall.id) ?? []), join])
  }

  return joins
}

function armsIn(corners: readonly Corner[]): Set<string> {
  return new Set(corners.flatMap(({ into, out }) => [keyOf(into), keyOf(out)]))
}

// A corner with its curve, handed to the wall it is in — or half to each of the two it joins.
type Curve = { corner: Corner; parts: { wall: Wall; join: WallJoin }[] }

type Obstacle = { outline: readonly PlanPoint[]; bounds: PlanRect }

function curvesOf(corners: readonly Corner[], radius: number): Curve[] {
  return runsOf(corners, radius).flatMap((run) => {
    const alone = run.corners.length === 1 && !run.closed
    const bands = alone ? [roundOf(run.corners[0]!)] : splineArcsOf(run).map((arc, i) => bandOf(run.corners[i]!, arc))

    return run.corners.map((corner, i) => ({ corner, parts: partsOf(corner, bands[i]!, true) }))
  })
}

// A point of a centre line and the way the line runs there.
type Step = { p: PlanPoint; d: PlanPoint }

// A wall cut across: its centre line's point there and one of each face.
type Rim = { at: PlanPoint; left: PlanPoint; right: PlanPoint }

// The band along a corner's curve, narrowing from the thickness of the wall it comes from to the one it goes on in.
function bandOf({ into, out }: Corner, arc: readonly Step[]): Rim[] {
  const from = into.wall.thickness / 2
  const to = out.wall.thickness / 2

  return arc.map(({ p, d }, i) => {
    const half = from + (to - from) * eased(i / (arc.length - 1))
    const n = normalOf(d)

    return { at: p, left: offset(p, n, half), right: offset(p, n, -half) }
  })
}

// 0 to 1, leaving and arriving level.
function eased(t: number): number {
  return t * t * (3 - 2 * t)
}

// Where the faces of a corner's two walls cross: how far `before` the corner the inner ones do along the one wall and how
// far `after` it along the other, that point, and the one the outer ones cross at — as far the other way, for the corner
// looks the same from both sides of its point. `inside` is 1 when the inner side is the left one, -1 when the right.
function crossingOf({ into, out, at, d1, d2, turn }: Corner) {
  const from = into.wall.thickness / 2
  const to = out.wall.thickness / 2
  const before = (to - from * Math.cos(turn)) / Math.sin(turn)
  const after = (from - to * Math.cos(turn)) / Math.sin(turn)
  const inside = cross(d1, d2) > 0 ? -1 : 1
  const inner = offset(offset(at, d1, -before), normalOf(d1), inside * from)

  return { from, to, before, after, inside, inner, outer: { x: 2 * at.x - inner.x, y: 2 * at.y - inner.y } }
}

function rimOf(inside: number, at: PlanPoint, outer: PlanPoint, inner: PlanPoint): Rim {
  return inside > 0 ? { at, left: inner, right: outer } : { at, left: outer, right: inner }
}

// A corner alone, curved: its centre line follows the circle through it taking `before` and `after` of wall on each side,
// and each face a curve of its own from the one wall's to the other's, round the point they cross at — with one thickness
// the circles beside that one, with two neither a step nor a dent. Where the inner faces cross before the curve starts,
// they meet there.
function roundOf(corner: Corner): Rim[] {
  const { at, d1, d2, turn } = corner
  const crossing = crossingOf(corner)
  const { inside, inner, outer, from, to } = crossing
  const start = offset(at, d1, -corner.before)
  const end = offset(at, d2, corner.after)
  const least = from === to ? 2 : SPAN_STEPS
  const arc = conicOf(start, at, end, turn, least)

  // A thick wall going almost straight on into a thin one: its outer face would have to turn before the curve does.
  if (crossing.before < -corner.before / 2 || crossing.after < -corner.after / 2) return bandOf(corner, arc)

  const face = (way: number, corner: PlanPoint) =>
    conicOf(offset(start, normalOf(d1), way * from), corner, offset(end, normalOf(d2), way * to), turn, least)

  const outside = face(-inside, outer)

  const within = crossing.before < corner.before && crossing.after < corner.after ? face(inside, inner) : null

  const last = arc.length - 1

  return arc.map(({ p, d }, i) => {
    const ends = i === 0 ? from : i === last ? to : null
    const near = ends === null ? inner : offset(p, normalOf(d), inside * ends)

    return rimOf(inside, p, outside[i]!.p, within?.[i]!.p ?? near)
  })
}

// The corner two walls' ends make left square: inside it their faces run on until they cross, and outside it too, the tip
// rounded off the way a corner of one wall is — half the thinner one's thickness. null when their faces cross too far off
// (a thick wall going almost straight on into a thin one keeps its step), or past a door or the middle of an edge.
function squareOf(corner: Corner): Rim[] | null {
  const { into, out, at, d1, d2, turn } = corner
  const { from, to, before, after, inside, inner, outer } = crossingOf(corner)
  const radius = Math.min(from, to)
  const rounded = radius * Math.tan(turn / 2)
  const start = Math.max(before, rounded - before)
  const end = Math.max(after, rounded - after)
  const most = Math.max(from, to)

  if (Math.max(start, end) > MITRE_LIMIT * most || Math.min(before, after) < -most) return null

  if (start > reachOn(into, at, Infinity) || end > reachOn(out, at, Infinity)) return null
  const centre = offset(offset(outer, d1, -rounded), normalOf(d1), inside * radius)

  const flat = (p: PlanPoint, d: PlanPoint, half: number) =>
    rimOf(inside, p, offset(p, normalOf(d), -inside * half), offset(p, normalOf(d), inside * half))

  // The walls share the corner along the line from its inner point through the centre of the rounding — straight across
  // the outer edge there, so where they overlap neither shows outside the other.
  const outwards = offset(ORIGIN, normalOf(d1), -inside)
  const across = unit(inner, centre)
  const shared = Math.acos(Math.min(1, Math.max(-1, outwards.x * across.x + outwards.y * across.y)))
  const steps = Math.max(1, Math.ceil(turn / ARC_STEP / 2))

  const round = Array.from({ length: 2 * steps + 1 }, (_, i) => {
    const along = i <= steps ? (shared * i) / steps : shared + ((turn - shared) * (i - steps)) / steps
    const angle = Math.atan2(outwards.y, outwards.x) - inside * along
    const p = { x: centre.x + Math.cos(angle) * radius, y: centre.y + Math.sin(angle) * radius }

    return rimOf(inside, at, p, inner)
  })

  return [flat(offset(at, d1, -start), d1, from), ...round, flat(offset(at, d2, end), d2, to)]
}

// The free ends of an open wall — none where an opening takes the end away.
function endsOf(wall: Wall, edges: readonly WallEdge[]): Arm[] {
  if (isClosed(wall)) return []
  const long = edges.filter((edge) => edge.length > 0)
  const [first, last] = [long[0], long.at(-1)]

  if (!first || !last) return []

  return [
    { wall, edge: first, start: true },
    { wall, edge: last, start: false },
  ].filter((arm) => reachOn(arm, endOf(arm), Infinity) > EPSILON)
}

// The far face of a wall another one runs into, as that one sees it from its end: how far past its last point it may
// go, `at` on its centre line and `slope` more for every unit to its left. `depth` is how far the near face is in front
// of the far one, `through` whether the wall goes on past both sides of the one that meets it rather than ending there
// too, and `beside` whether it then goes the same way as that one, close by its side, rather than away from it.
type FarFace = { at: number; slope: number; depth: number; through: boolean; beside: boolean }

// A wall's free end stopped at the far face of every wall it meets — the walls whose band its last point is in. null
// when it stays clear of them, half its thickness past that point.
function stoppedAt(arm: Arm, laid: readonly { wall: Wall; edges: readonly WallEdge[] }[]): WallJoin | null {
  const p = endOf(arm)
  const away = awayOf(arm)
  const d = { x: -away.x, y: -away.y }
  const n = normalOf(d)
  const half = arm.wall.thickness / 2
  const reaches = (face: FarFace, across: number) => face.at + face.slope * across

  const faces = laid
    .flatMap(({ wall, edges }) => farFacesOf(wall, edges, arm))
    .filter((face) => Math.min(reaches(face, half), reaches(face, -half)) < half - EPSILON)

  if (faces.length === 0) return null
  const sides = faces.filter((face) => face.through || face.beside)
  const ends = faces.filter((face) => !face.through && !face.beside)

  // Against the side of a wall it runs on until both its faces are in that wall.
  const most = Math.max(
    half,
    ...sides.flatMap((face) =>
      face.through ? [half, -half].map((across) => reaches(face, across) - face.depth + 2 * SEAM) : [],
    ),
  )

  // A wall that ends there as well and goes away from it stops it behind their meeting point only.
  const past = (across: number) =>
    Math.min(
      ...sides.map((face) => reaches(face, across)),
      Math.max(0, Math.min(most, ...ends.map((face) => reaches(face, across)))),
    )

  const lines = [{ at: most, slope: 0 }, { at: 0, slope: 0 }, ...sides, ...ends]

  const turns = lines.flatMap((a, i) =>
    lines.slice(i + 1).flatMap((b) => {
      const across = (b.at - a.at) / (a.slope - b.slope)

      return Math.abs(across) < half ? [across] : []
    }),
  )

  // The end from its left face across to its right one, only where it turns.
  const end: { across: number; past: number }[] = []

  for (const across of [half, ...turns.sort((a, b) => b - a), -half]) {
    const q = { across, past: past(across) }
    const [first, second] = [end.at(-2), end.at(-1)]

    const straightOn =
      first !== undefined &&
      second !== undefined &&
      Math.abs(
        (second.past - first.past) * (q.across - second.across) -
          (q.past - second.past) * (second.across - first.across),
      ) < EPSILON

    if (straightOn) end.pop()
    end.push(q)
  }

  if (end.every((q) => Math.abs(q.past - half) < EPSILON)) return null
  const straight = Math.min(...end.map((q) => q.past))

  if (straight < -reachOn(arm, p, Infinity)) return null
  const spot = (across: number, by: number) => offset(offset(p, d, by), n, across)
  const rims: Rim[] = [{ at: spot(0, straight), left: spot(half, straight), right: spot(-half, straight) }]

  if (end.some((q) => q.past - straight > EPSILON)) {
    const last = spot(-half, end.at(-1)!.past)

    for (const q of end.slice(0, -1)) {
      const left = spot(q.across, q.past)
      rims.push({ at: lerp(left, last, 0.5), left, right: last })
    }
  }

  return joinFrom(arm, p, 'end', false, arm.start ? turnedRound(rims) : rims)
}

// The far faces of a wall's edges the free end of another is in, but those it runs along rather than into.
function farFacesOf(wall: Wall, edges: readonly WallEdge[], arm: Arm): FarFace[] {
  const p = endOf(arm)
  const d = awayOf(arm)
  const n = normalOf({ x: -d.x, y: -d.y })
  const [own, half] = [arm.wall.thickness / 2, wall.thickness / 2]

  return edges.flatMap((edge) => {
    if (edge.length === 0 || (wall === arm.wall && Math.abs(edge.index - arm.edge.index) <= 1)) return []

    if (distanceToEdge(edge, p).distance >= half) return []
    const across = normalOf(edge.along)
    const crossing = across.x * d.x + across.y * d.y

    if (Math.abs(crossing) < LEAST_CROSSING) return []
    // Towards the side the other wall comes from.
    const towards = { x: across.x * Math.sign(crossing), y: across.y * Math.sign(crossing) }
    const steep = Math.abs(crossing)
    const at = ((p.x - edge.a.x) * towards.x + (p.y - edge.a.y) * towards.y + half) / steep
    const slope = (n.x * towards.x + n.y * towards.y) / steep

    const through = [own, -own].every((side) => {
      const { x, y } = offset(offset(p, n, side), d, -(at + slope * side))
      const station = (x - edge.a.x) * edge.along.x + (y - edge.a.y) * edge.along.y

      return station >= 0 && station <= edge.length
    })

    const mine = Math.hypot(edge.a.x - p.x, edge.a.y - p.y) < Math.hypot(edge.b.x - p.x, edge.b.y - p.y) ? 1 : -1
    const beside = !through && mine * (edge.along.x * d.x + edge.along.y * d.y) > 0

    // A hair inside the face, so the two never lie in one plane.
    return [{ at: at - SEAM, slope, depth: (2 * half) / steep, through, beside }]
  })
}

// The curves that leave what stands by the walls clear, and the ends of other walls in them. Without the corners left
// square, or with less of a curve in some, the rest of their runs curves another way, so it is looked at again until
// nothing is in the way.
function clearCurvesOf(
  corners: readonly Corner[],
  radius: number,
  obstacles: readonly Obstacle[],
  ends: readonly End[],
): Curve[] {
  const curves = curvesOf(corners, radius)

  const clear = curves.flatMap(({ corner, parts }) => {
    if (parts.some(({ join }) => cutsInto(join, obstacles))) return []
    const shown = ends.filter((end) => comesOut(end, corner, curves))

    return shown.length === 0 ? [corner] : tightened(corner, shown)
  })

  if (clear.length === curves.length && clear.every((corner, i) => corner === curves[i]!.corner)) return curves

  return clearCurvesOf(clear, radius, obstacles, ends)
}

// The free end of a wall, and where others stop it.
type End = { arm: Arm; join: WallJoin | null }

// The edge a free end is cut off along, from one face of its wall to the other — its corners and the middle between them.
function tipOf({ arm, join }: End): PlanPoint[] {
  const away = awayOf(arm)
  const past = offset(endOf(arm), away, -arm.wall.thickness / 2)

  // An end others stop starts with a cut straight across, which is not where it ends if more follow.
  const last = (face: readonly PlanPoint[]) =>
    face.length === 1 ? face : arm.start ? face.slice(0, -1) : face.slice(1)

  const corners = join
    ? [...last(join.left), ...last(join.right)]
    : [1, -1].map((way) => offset(past, normalOf(away), (way * arm.wall.thickness) / 2))

  return corners.flatMap((p, i) => (i === 0 ? [p] : [lerp(corners[i - 1]!, p, 0.5), p]))
}

// Whether an end that lies in a corner's straight walls comes out of them once they curve — it shows on the far side, or
// no longer touches them.
function comesOut(end: End, { into, out, at, before, after }: Corner, curves: readonly Curve[]): boolean {
  const within = (p: PlanPoint, arm: Arm, reach: number, other: Arm) => {
    const { by, off } = seenFrom(arm, at, p)

    return by > MEET - other.wall.thickness / 2 && by < reach - MEET && Math.abs(off) < arm.wall.thickness / 2 - MEET
  }

  return tipOf(end).some(
    (p) =>
      (within(p, into, before, out) || within(p, out, after, into)) &&
      !curves.some(({ parts }) => parts.some(({ join }) => coversPoint(join, p))),
  )
}

function coversPoint({ left, right }: Sides, point: PlanPoint): boolean {
  return left.some((l, i) => i > 0 && polygonContains([left[i - 1]!, l, right[i]!, right[i - 1]!], point))
}

// A corner whose curve starts past the walls that end in it — none when it did already.
function tightened(corner: Corner, ends: readonly End[]): Corner[] {
  const { at } = corner

  const sideOf = (side: Side): Side => ({
    ...side,
    clear: Math.min(side.clear, ...ends.map(({ arm }) => clearOf(side, at, arm))),
  })

  const [into, out] = [sideOf(corner.into), sideOf(corner.out)]
  const [before, after] = [Math.min(corner.before, into.clear), Math.min(corner.after, out.clear)]

  if (Math.min(before, after) <= EPSILON || (before === corner.before && after === corner.after)) return []

  return [{ ...corner, into, out, before, after }]
}

// How far from `at` an arm runs before the end of another wall lies over it, more than along its face.
function clearOf(arm: Arm, at: PlanPoint, other: Arm): number {
  const own = arm.wall.thickness / 2 - MEET
  const half = other.wall.thickness / 2
  const away = awayOf(other)
  const n = normalOf(away)
  const from = offset(endOf(other), away, -half)
  const to = offset(endOf(other), away, other.edge.length)
  const outline = [offset(from, n, half), offset(to, n, half), offset(to, n, -half), offset(from, n, -half)]
  const seen = outline.map((p) => seenFrom(arm, at, p))

  // Where the other wall's outline is inside this one's faces, or crosses them.
  const stations = seen.flatMap((a, i) => {
    const b = seen[(i + 1) % seen.length]!

    const crossed = [own, -own].flatMap((side) =>
      (a.off - side) * (b.off - side) < 0 ? [a.by + ((b.by - a.by) * (side - a.off)) / (b.off - a.off)] : [],
    )

    return Math.abs(a.off) <= own ? [a.by, ...crossed] : crossed
  })

  return Math.max(...stations) > 0 ? Math.max(0, Math.min(...stations)) : Infinity
}

// Where a point is as an arm runs: how far along it from `at`, and how far off its centre line.
type Seen = { by: number; off: number }

function seenFrom(arm: Arm, at: PlanPoint, point: PlanPoint): Seen {
  const along = awayOf(arm)
  const n = normalOf(along)
  const [x, y] = [point.x - at.x, point.y - at.y]

  return { by: x * along.x + y * along.y, off: x * n.x + y * n.y }
}

// Whether a stretch of a wall cuts into any of the obstacles.
function cutsInto({ left, right }: Sides, obstacles: readonly Obstacle[]): boolean {
  const { x, y, w, h } = boundsOfPoints([...left, ...right])

  return obstacles.some(
    ({ outline, bounds }) =>
      bounds.x < x + w &&
      x < bounds.x + bounds.w &&
      bounds.y < y + h &&
      y < bounds.y + bounds.h &&
      left.some((l, i) => i > 0 && polygonsOverlap([left[i - 1]!, l, right[i]!, right[i - 1]!], outline)),
  )
}

// An arm of a corner — `clear` is how far it runs from there before the end of another wall a curve has to leave alone.
type Side = Arm & { clear: number }

// A corner two arms make, oriented from `into` to `out`; null when it hardly turns, or turns straight back.
type Corner = {
  into: Side
  out: Side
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
  const sideOf = (arm: Arm): Side => ({ ...arm, clear: Infinity })
  const [before, after] = [reachOn(into, at, radius), reachOn(out, at, radius)]

  return { into: sideOf(into), out: sideOf(out), at, d1, d2, turn, before, after }
}

function flipped(corner: Corner): Corner {
  const d1 = { x: -corner.d2.x, y: -corner.d2.y }
  const d2 = { x: -corner.d1.x, y: -corner.d1.y }

  return { ...corner, into: corner.out, out: corner.into, d1, d2, before: corner.after, after: corner.before }
}

// Corners linked through the short edges between them, in order — a closed run goes all the way round.
function runsOf(corners: readonly Corner[], radius: number): { corners: Corner[]; closed: boolean }[] {
  const linking = (side: Side) => shortEdge(side, radius)
  const byEdge = new Map<string, Corner[]>()

  for (const corner of corners) {
    for (const arm of [corner.into, corner.out]) {
      if (linking(arm)) byEdge.set(edgeOf(arm), [...(byEdge.get(edgeOf(arm)) ?? []), corner])
    }
  }

  // A corner and its flipped copy hold the same two arms, and an arm belongs to one corner only.
  const same = (a: Corner, b: Corner) => a.into === b.into || a.into === b.out

  const across = (corner: Corner, side: Side) =>
    linking(side) ? byEdge.get(edgeOf(side))?.find((other) => !same(other, corner)) : undefined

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
      const oriented = edgeOf(next.into) === edgeOf(current.out) ? next : flipped(next)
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

function edgeOf(arm: Arm): string {
  return `${arm.wall.id}#${arm.edge.index}`
}

function keyOf(arm: Arm): string {
  return `${edgeOf(arm)}${arm.start ? '<' : '>'}`
}

// An edge too short to keep a straight as long as a curve between the curves at its ends, without an opening or the end
// of another wall they have to leave alone.
function shortEdge({ wall, edge, clear }: Side, radius: number): boolean {
  return edge.length < 3 * radius && clear === Infinity && !(wall.openings ?? []).some((o) => o.edge === edge.index)
}

// A run of corners as one uniform cubic B-spline: each corner's stretch, from halfway along the span before it to
// halfway along the span after it (the run's own ends at the first and last corner).
function splineArcsOf(run: { corners: Corner[]; closed: boolean }): Step[][] {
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
function sampleOf(q: readonly PlanPoint[], from: number, to: number): Step[] {
  const steps = Math.max(1, Math.round((to - from) * SPAN_STEPS))

  const mixed = (w: readonly number[]) => ({
    x: q.reduce((sum, p, k) => sum + p.x * w[k]!, 0),
    y: q.reduce((sum, p, k) => sum + p.y * w[k]!, 0),
  })

  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = from + ((to - from) * i) / steps
    const u = 1 - t
    const at = [u * u * u, 3 * t * t * t - 6 * t * t + 4, -3 * t * t * t + 3 * t * t + 3 * t + 1, t * t * t]
    const way = [-u * u, 3 * t * t - 4 * t, -3 * t * t + 2 * t + 1, t * t]

    return { p: mixed(at.map((w) => w / 6)), d: unit(ORIGIN, mixed(way)) }
  })
}

// A corner's band as its walls draw it — whole when the corner is inside one wall, half by each of two walls meeting.
function partsOf(corner: Corner, rims: readonly Rim[], curved: boolean): Curve['parts'] {
  const { into, out, at } = corner

  if (isInside(corner)) {
    return [{ wall: into.wall, join: joinFrom(into, at, 'whole', curved, into.start ? turnedRound(rims) : rims) }]
  }

  const middle = Math.floor((rims.length - 1) / 2)

  const partOf = (arm: Arm, half: readonly Rim[]): Curve['parts'][number] => {
    const ahead = (arm === into) !== arm.start
    const part = arm.start ? 'out' : 'in'

    return { wall: arm.wall, join: joinFrom(arm, at, part, curved, ahead ? half : turnedRound(half)) }
  }

  return [partOf(into, rims.slice(0, middle + 1)), partOf(out, rims.slice(middle))]
}

// Whether a corner is one corner of one wall — a point repeated there still makes one, but an open wall's two ends
// meeting are two ends.
function isInside({ into, out }: Corner): boolean {
  const free = (arm: Arm) => !isClosed(arm.wall) && (pointOf(arm) === 0 || pointOf(arm) === arm.wall.points.length - 1)

  return into.wall === out.wall && samePoint(endOf(into), endOf(out)) && !(free(into) && free(out))
}

// The corner of its wall an arm meets the others at.
function pointOf(arm: Arm): number {
  return arm.start ? arm.edge.index : (arm.edge.index + 1) % arm.wall.points.length
}

function joinFrom(arm: Arm, at: PlanPoint, part: WallJoin['part'], curved: boolean, rims: readonly Rim[]): WallJoin {
  return {
    point: pointOf(arm),
    at,
    part,
    curved,
    arc: rims.map((rim) => rim.at),
    left: rims.map((rim) => rim.left),
    right: rims.map((rim) => rim.right),
  }
}

// The same stretch of wall gone along the other way.
function turnedRound(rims: readonly Rim[]): Rim[] {
  return [...rims].reverse().map(({ at, left, right }) => ({ at, left: right, right: left }))
}

// A room's floor with each corner curved the way the walls round it are — the outline to paint, where `points` stays
// the one to measure and hit-test.
export function roomFloorOf(room: Room, joins: ReadonlyMap<string, readonly WallJoin[]>): PlanPoint[] {
  const around = room.walls.flatMap((id) => (joins.get(id) ?? []).filter((join) => join.curved))

  if (around.length === 0) return room.points

  return room.points.flatMap((p, i, all) => {
    const here = around.filter(({ at }) => Math.hypot(at.x - p.x, at.y - p.y) < NODE_EPSILON)
    const whole = here.find((join) => join.part === 'whole')
    const halves = here.filter((join) => join.part !== 'whole')
    const toMiddle = (join: WallJoin) => (join.part === 'in' ? join.arc : [...join.arc].reverse())

    const arc = whole
      ? whole.arc
      : halves.length === 2
        ? [...toMiddle(halves[0]!), ...[...toMiddle(halves[1]!)].reverse().slice(1)]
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

function nodeOf(p: PlanPoint): string {
  return `${Math.round(p.x / MEET)}|${Math.round(p.y / MEET)}`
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
function mitred(previous: PlanPoint, p: PlanPoint, next: PlanPoint, half: number): Sides {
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
// circular arc; unequal ones still meet both walls without a kink. An even number of steps, `least` of them or more, each
// turning at most ARC_STEP, so a curve shared by two walls splits at a point on it.
function conicOf(from: PlanPoint, corner: PlanPoint, to: PlanPoint, turn: number, least: number): Step[] {
  const w = Math.cos(turn / 2)
  const wanted = Math.max(least, Math.ceil(turn / ARC_STEP))
  const steps = wanted + (wanted % 2)

  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps
    const a = (1 - t) * (1 - t)
    const b = 2 * w * t * (1 - t)
    const c = t * t
    const sum = a + b + c

    const mixed = (p: number, q: number, r: number) => ({
      x: p * (corner.x - from.x) + q * (to.x - from.x) + r * (to.x - corner.x),
      y: p * (corner.y - from.y) + q * (to.y - from.y) + r * (to.y - corner.y),
    })

    return {
      p:
        i === 0
          ? from
          : i === steps
            ? to
            : { x: (a * from.x + b * corner.x + c * to.x) / sum, y: (a * from.y + b * corner.y + c * to.y) / sum },
      d: unit(ORIGIN, mixed(w * a, t * (1 - t), w * c)),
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

const ORIGIN: PlanPoint = { x: 0, y: 0 }

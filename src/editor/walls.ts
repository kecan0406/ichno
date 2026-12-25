import { seatPlan } from '../core/geometry'
import { polygonContains, signedArea } from '../core/math'
import type { PlanHandle, PlanObject, PlanPoint, SeatPlan, Wall, WallOpening } from '../core/types'
import { distanceToEdge, isClosed, lastStartOn, wallEdgesOf, wallOutlineOf } from '../core/walls'
import { against, alongFrom, onLine, pushRange } from './edges'
import type { Snap } from './operations'

// Wall edits — adding walls and their openings, what a closed wall carries when it moves, and reshaping a wall from
// its handles with the walls joined to it following. Pure; `planEdits` and `planHandles` hand them out.
//
// A wall's vertices land on the walls' step when snapping (`Snap.wall`, half a cell unless given), and stay on the plan;
// where they are worked out (a wall built or joined, a run of it followed) they keep a hundredth of a unit. Its
// openings keep their place along their edge as the wall changes shape — moved back within an edge that got shorter,
// dropped from one shorter than they are wide. Another wall whose corner or end lies on a wall (within half its
// thickness) is joined to it: when that wall is reshaped, the joint goes with the edge it is on.

// How close (screen pixels) a dragged vertex comes to its neighbour to merge with it.
const MERGE_PX = 8

// How far (plan units) a corner where runs join may lie off the line through its neighbours and still be left out as
// straight — the most whole units put between corners of a slanted line.
const STRAIGHT = 1

// How close (plan units) a fixture's outline comes to a wall's face to stand against it.
const TOUCH = 1

const EPSILON = 1e-9

// Adds a wall — its points to a hundredth of a unit on the plan, a point repeated right after itself dropped; a closed wall
// needs three corners, an open one two. Its id is `wall-<n>`. Openings that do not fit their edge are moved back
// within it or dropped. null when too few points remain.
export function addWall<S extends string>(
  plan: SeatPlan<S>,
  wall: Omit<Wall, 'id'>,
): { plan: SeatPlan<S>; ids: string[] } | null {
  const points = wall.points
    .map((p) => ({
      x: Math.min(plan.width, Math.max(0, hundredth(p.x))),
      y: Math.min(plan.height, Math.max(0, hundredth(p.y))),
    }))
    .filter((p, i, all) => i === 0 || !samePoint(p, all[i - 1]!))

  if (wall.closed && points.length > 1 && samePoint(points[0]!, points.at(-1)!)) points.pop()
  const closed = wall.closed === true && points.length >= 3

  if (points.length < 2 || (wall.closed && !closed)) return null
  const id = seatPlan.nextObjectId(plan, 'wall')
  const made: Wall = { id, points, thickness: Math.max(1, Math.round(wall.thickness)) }

  if (closed) made.closed = true

  if (wall.openings?.length) made.openings = wall.openings

  return { plan: { ...plan, walls: [...plan.walls, fitted(made)] }, ids: [id] }
}

// Adds a run of wall — `points` to a hundredth of a unit, `thickness` across — joined to the open walls its ends meet, the way a
// housing game builds a wall a piece at a time: it carries one on (a straight continuation lengthens that wall's last
// edge rather than adding a corner), links two into one, or closes one round into a room. The wall it carries on keeps
// its id and thickness; one it links in is folded into it, openings and all. Straight on means within a unit of it:
// the corners of a slanted wall sit on whole units. A run that meets no wall's end is a new
// wall, `wall-<n>`. Returns the id of the wall the run is part of; null when the run has no length, leaves the plan,
// or runs along an edge a wall has already.
export function buildWall<S extends string>(
  plan: SeatPlan<S>,
  run: { points: readonly PlanPoint[]; thickness: number },
): { plan: SeatPlan<S>; ids: string[] } | null {
  const points = run.points
    .map((p) => ({ x: hundredth(p.x), y: hundredth(p.y) }))
    .filter((p, i, all) => i === 0 || !samePoint(p, all[i - 1]!))

  if (points.length < 2) return null

  if (points.some((p) => p.x < 0 || p.y < 0 || p.x > plan.width || p.y > plan.height)) return null

  if (points.some((p, i) => i > 0 && alongWall(plan.walls, points[i - 1]!, p))) return null
  const from = openEndAt(plan.walls, points[0]!)
  const to = openEndAt(plan.walls, points.at(-1)!)

  if (!from && !to) return addWall(plan, { points, thickness: run.thickness })
  // Carried on from the wall at its start — or, meeting one at its end only, from that one the other way round.
  const path = from ? points : [...points].reverse()
  const head = endingAt(from ?? to!, path[0]!)
  const tail = from && to ? to : null
  const run2 = path.slice(1)
  let made: Wall

  if (tail && tail.id === head.id) {
    // Back at its own start — round into a room.
    made = joinedWall(head, [...head.points, ...run2.slice(0, -1)], true, stationsOf(head), [head.points.length - 1, 0])
  } else if (tail) {
    const next = endingAt(tail, path.at(-1)!, true)
    const offset = lengthOf([...head.points, ...run2])
    made = joinedWall(
      head,
      [...head.points, ...run2.slice(0, -1), ...next.points],
      false,
      [...stationsOf(head), ...stationsOf(next).map((o) => ({ ...o, start: o.start + offset }))],
      [head.points.length - 1, head.points.length + run2.length - 1],
    )
  } else {
    made = joinedWall(head, [...head.points, ...run2], false, stationsOf(head), [head.points.length - 1])
  }

  const walls = plan.walls.flatMap((w) => (w.id === head.id ? [made] : tail && w.id === tail.id ? [] : [w]))

  return { plan: { ...plan, walls }, ids: [made.id] }
}

// Puts an opening in a wall — `seatPlan.openingAt` says where one goes for a point. null when the wall is missing,
// or the opening does not fit its edge or cuts into one already there.
export function addOpening<S extends string>(
  plan: SeatPlan<S>,
  wallId: string,
  opening: WallOpening,
): SeatPlan<S> | null {
  const wall = seatPlan.wallOf(plan, wallId)
  const edge = wall ? wallEdgesOf(wall)[opening.edge] : undefined

  if (!wall || !edge || opening.at < 0 || opening.at + opening.width > edge.length + EPSILON) return null
  const others = wall.openings ?? []

  if (others.some((o) => o.edge === opening.edge && o.at < opening.at + opening.width && opening.at < o.at + o.width))
    return null

  const at = Math.min(Math.round(opening.at), lastStartOn(edge, opening.width))

  return withWall(plan, { ...wall, openings: [...others, { ...opening, at }] })
}

// Takes an opening out of a wall, by its index in the wall's list.
export function removeOpening<S extends string>(plan: SeatPlan<S>, wallId: string, index: number): SeatPlan<S> {
  const wall = seatPlan.wallOf(plan, wallId)

  if (!wall?.openings?.[index]) return plan
  const openings = wall.openings.filter((_, i) => i !== index)
  const { openings: _, ...rest } = wall

  return withWall(plan, openings.length > 0 ? { ...rest, openings } : rest)
}

// Replaces a wall's points — on the walls' step when snapping, to a hundredth of a unit otherwise, on the plan — its
// openings kept within their edges.
export function reshapeWall<S extends string>(
  plan: SeatPlan<S>,
  id: string,
  points: readonly PlanPoint[],
  snap: Snap | null = null,
): SeatPlan<S> {
  const wall = seatPlan.wallOf(plan, id)

  if (!wall) return plan
  const step = wallStepOf(snap)

  const placed = points.map((p) =>
    snap
      ? onPlan(plan, p, step)
      : { x: Math.min(plan.width, Math.max(0, hundredth(p.x))), y: Math.min(plan.height, Math.max(0, hundredth(p.y))) },
  )

  return withWall(plan, fitted({ ...wall, points: placed }))
}

// Unit ids (a group by its own) and wall ids — what a closed wall carries.
type WallContents = { units: string[]; walls: string[] }

// What the closed walls among `ids` carry when they move — the units standing in them (a group whole when one of
// its members stands there, a loose object by its centre) and the walls inside them — but nothing `ids` holds itself.
export function wallContents(plan: SeatPlan<string>, ids: readonly string[]): WallContents {
  const listed = new Set(ids)
  const units = new Set<string>()
  const walls = new Set<string>()

  for (const id of ids) {
    const wall = seatPlan.wallOf(plan, id)

    if (!wall || !isClosed(wall)) continue

    for (const o of plan.objects) {
      if (o.kind === 'label' || listed.has(o.id) || (o.group !== undefined && listed.has(o.group))) continue

      if (polygonContains(wall.points, seatPlan.centerOf(o))) units.add(o.group ?? o.id)
    }

    for (const other of plan.walls) {
      if (!listed.has(other.id) && other.points.every((p) => polygonContains(wall.points, p))) walls.add(other.id)
    }
  }

  return { units: [...units], walls: [...walls] }
}

// The handles a selected wall shows — every vertex, and the middle of every edge (dragging it pushes the edge; with
// Alt it adds a vertex there).
export function wallHandlesOf<S extends string>(wall: Wall): PlanHandle<S>[] {
  const owner = { kind: 'wall' as const, id: wall.id }

  return [
    ...wall.points.map((point, i) => ({ owner, name: `vertex-${i}`, point })),
    ...wallEdgesOf(wall).flatMap((edge) =>
      edge.length === 0
        ? []
        : [{ owner, name: `edge-${edge.index}`, point: middle(edge.a, edge.b), angle: angleOf(edge.a, edge.b) + 90 }],
    ),
  ]
}

// The outline drawn round a wall in the editor — its band, the outer ring of a closed one.
export function wallFrameOf(wall: Wall): PlanPoint[] | null {
  const rings = wallOutlineOf({ ...wall, openings: [] })
  let widest: PlanPoint[] | null = null

  for (const ring of rings) {
    if (widest === null || Math.abs(signedArea(ring)) > Math.abs(signedArea(widest))) widest = ring
  }

  return widest
}

// The plan with a wall's handle dragged by `total` — a vertex moved (merged into its neighbour when dropped on it, as
// long as the wall keeps enough corners), an edge pushed straight out or in, or with `alt` a vertex added in the
// middle of the edge and moved. Joined walls follow a moved vertex or a pushed edge; loose fixtures standing against a
// pushed edge go with it, the way furniture stays against its wall.
export function dragWallHandle<S extends string>(
  plan: SeatPlan<S>,
  id: string,
  name: string,
  total: PlanPoint,
  snap: Snap | null,
  constrain: boolean,
  pixel: number,
  alt: boolean,
): SeatPlan<S> {
  const wall = seatPlan.wallOf(plan, id)
  const [kind, at] = name.split('-')
  const index = Number(at)

  if (!wall || (kind !== 'vertex' && kind !== 'edge') || !Number.isInteger(index)) return plan
  const step = wallStepOf(snap)
  const by = constrain ? alongAxisOf(total) : total
  const { points } = wall

  if (kind === 'edge' && !alt) return pushedEdge(plan, wall, index, total, snap)

  if (kind === 'edge') {
    const edge = wallEdgesOf(wall)[index]

    if (!edge || edge.length === 0) return plan
    const point = onPlan(plan, add(middle(edge.a, edge.b), by), step)
    const half = edge.length / 2

    const openings = wall.openings?.map((o) =>
      o.edge > index
        ? { ...o, edge: o.edge + 1 }
        : o.edge === index && o.at + o.width / 2 > half
          ? { ...o, edge: index + 1, at: Math.max(0, o.at - half) }
          : o,
    )

    const next = { ...wall, points: [...points.slice(0, index + 1), point, ...points.slice(index + 1)] }

    return withWall(plan, fitted(openings ? { ...next, openings } : next))
  }

  const from = points[index]

  if (!from) return plan
  const onGrid = onPlan(plan, add(from, by), step)

  return withCornerAt(plan, wall, index, constrain ? alongFrom(from, by, onGrid) : onGrid, MERGE_PX * pixel)
}

// The plan with a wall's corner put at `point` — merged into its neighbour within `merge` of it, as long as the wall
// keeps enough corners — and the walls joined to it following.
function withCornerAt<S extends string>(
  plan: SeatPlan<S>,
  wall: Wall,
  index: number,
  point: PlanPoint,
  merge: number,
): SeatPlan<S> {
  const { points } = wall
  const closed = isClosed(wall)
  const count = points.length
  const previous = closed || index > 0 ? points[(index - 1 + count) % count] : undefined
  const next = closed || index < count - 1 ? points[(index + 1) % count] : undefined

  const near = (other: PlanPoint | undefined) =>
    other !== undefined && Math.hypot(other.x - point.x, other.y - point.y) <= merge

  if (count > (closed ? 3 : 2) && (near(previous) || near(next))) {
    return withWall(plan, fitted(withoutVertex(wall, index)))
  }

  const moved = fitted({ ...wall, points: points.map((p, i) => (i === index ? point : p)) })

  return joined(withWall(plan, moved), wall, moved)
}

// A wall with one edge pushed straight out or in by as much of `total` as runs across it — both its ends together,
// onto a line of the walls' step when snapping a level or upright edge, by whole units otherwise. It stops a step short of any
// corner it would pass over, and at the plan's edge.
function pushedEdge<S extends string>(
  plan: SeatPlan<S>,
  wall: Wall,
  index: number,
  total: PlanPoint,
  snap: Snap | null,
): SeatPlan<S> {
  const edge = wallEdgesOf(wall)[index]

  if (!edge || edge.length === 0) return plan
  const { points } = wall
  const next = (index + 1) % points.length
  const across = { x: -edge.along.y, y: edge.along.x }
  const step = wallStepOf(snap)
  const [low, high] = pushRange(plan, points, index, next, edge, across, step)
  const wanted = Math.min(high, Math.max(low, total.x * across.x + total.y * across.y))
  const level = across.x === 0 || across.y === 0
  let push = level ? onLine(edge.a, across, wanted, step) : wanted

  if (push > high) push -= step

  if (push < low) push += step
  // What is carried moves by whole units, and so does a slanted edge; a level one goes right onto its line.
  const whole = { x: Math.round(across.x * push), y: Math.round(across.y * push) }
  const d = level ? { x: across.x * push, y: across.y * push } : whole

  if (d.x === 0 && d.y === 0) return plan
  const reach = wall.thickness / 2 + TOUCH

  const carried = new Set<PlanObject<S>>(
    plan.objects.flatMap((o) =>
      o.kind === 'fixture' && o.group === undefined && against(o, edge, across, reach) ? [o] : [],
    ),
  )

  const moved = fitted({
    ...wall,
    points: points.map((p, i) =>
      i === index || i === next ? { x: hundredth(p.x + d.x), y: hundredth(p.y + d.y) } : p,
    ),
  })

  const pushed = withWall(plan, moved)

  return joined(
    carried.size === 0
      ? pushed
      : {
          ...pushed,
          objects: pushed.objects.map((o) => (carried.has(o) ? seatPlan.translate(o, whole.x, whole.y) : o)),
        },
    wall,
    moved,
  )
}

// The plan after `before` became `after` (the same edges, reshaped), with every other wall's corner or end that lay
// on one of its edges kept on it: where the edge still runs through it, it stays; otherwise it goes to the same place
// along the edge as it was. Those walls' openings are kept within their edges.
function joined<S extends string>(plan: SeatPlan<S>, before: Wall, after: Wall): SeatPlan<S> {
  const old = wallEdgesOf(before)
  const now = wallEdgesOf(after)

  if (old.length !== now.length) return plan
  const reach = before.thickness / 2 + 0.5
  let changed = false

  const walls = plan.walls.map((wall) => {
    if (wall.id === before.id) return wall
    let moved = false

    const points = wall.points.map((p) => {
      let best: { index: number; t: number; distance: number } | null = null

      for (const edge of old) {
        const { t, distance } = distanceToEdge(edge, p)

        if (distance <= reach && (best === null || distance < best.distance)) best = { index: edge.index, t, distance }
      }

      if (best === null) return p
      const edge = now[best.index]!

      if (distanceToEdge(edge, p).distance <= reach) return p
      moved = true

      return {
        x: hundredth(edge.a.x + (edge.b.x - edge.a.x) * best.t),
        y: hundredth(edge.a.y + (edge.b.y - edge.a.y) * best.t),
      }
    })

    if (!moved) return wall
    changed = true

    return fitted({ ...wall, points })
  })

  return changed ? { ...plan, walls } : plan
}

// A wall without one vertex — the edges either side become one (an open wall's end edge goes); openings on a
// vanished edge go, the rest keep their edges.
function withoutVertex(wall: Wall, k: number): Wall {
  const edges = wallEdgesOf(wall)
  const closed = isClosed(wall)
  const last = wall.points.length - 1

  const openings = wall.openings?.flatMap((o): WallOpening[] => {
    if (!closed && ((k === 0 && o.edge === 0) || (k === last && o.edge === last - 1))) return []

    if (o.edge === k && (closed || k > 0)) {
      const before = edges[(k - 1 + edges.length) % edges.length]!

      return [{ ...o, edge: k === 0 ? edges.length - 2 : k - 1, at: o.at + before.length }]
    }

    return [o.edge > k ? { ...o, edge: o.edge - 1 } : o]
  })

  const next = { ...wall, points: wall.points.filter((_, i) => i !== k) }

  return openings ? { ...next, openings } : next
}

// The plan without one edge of a wall — the rest of an open wall as up to two walls (the first keeping its id), a
// closed one as one open wall from the far end of the edge round to its near end. Doors on the edge go with it; the
// others keep their place. null when the wall or the edge is missing or has no length.
export function removeWallEdge<S extends string>(plan: SeatPlan<S>, id: string, edge: number): SeatPlan<S> | null {
  const wall = seatPlan.wallOf(plan, id)
  const runs = wall ? runsWithout(wall, edge) : null

  return wall && runs ? replacedWall(plan, wall, runs).plan : null
}

// The plan with one edge of a wall made `length` long — its far corner moved along the edge, to a hundredth of a unit and
// no further than the plan goes, the next edge and the walls joined there following as when that corner is dragged. null
// when the wall or the edge is missing, the length is under a unit, or a door would no longer fit.
export function resizeWallEdge<S extends string>(
  plan: SeatPlan<S>,
  id: string,
  edge: number,
  length: number,
): SeatPlan<S> | null {
  const wall = seatPlan.wallOf(plan, id)
  const target = wall ? wallEdgesOf(wall)[edge] : undefined

  if (!wall || !target || target.length === 0 || length < 1) return null

  const room = Math.min(
    spanFrom(target.a.x, target.along.x, plan.width),
    spanFrom(target.a.y, target.along.y, plan.height),
  )

  // An edge past the plan's already is not pulled back in — it only grows no longer.
  const reach = Math.min(length, Math.max(room, target.length))
  const to = { x: hundredth(target.a.x + target.along.x * reach), y: hundredth(target.a.y + target.along.y * reach) }

  if (samePoint(to, target.b)) return null
  const next = withCornerAt(plan, wall, (edge + 1) % wall.points.length, to, 0)
  const moved = seatPlan.wallOf(next, id)

  return moved && next !== plan && (moved.openings?.length ?? 0) === (wall.openings?.length ?? 0) ? next : null
}

// The plan with one edge of a wall split off as a wall of its own `thickness` thick, its doors with it — the rest of
// the wall as `removeWallEdge` leaves it. A wall of one edge just changes thickness. Returns the new wall's id (the
// wall's own when it was not split); null when nothing changes.
export function splitWallEdge<S extends string>(
  plan: SeatPlan<S>,
  id: string,
  edge: number,
  thickness: number,
): { plan: SeatPlan<S>; id: string } | null {
  const wall = seatPlan.wallOf(plan, id)
  const target = wall ? wallEdgesOf(wall)[edge] : undefined
  const runs = wall ? runsWithout(wall, edge) : null

  if (!wall || !target || !runs || thickness === wall.thickness || thickness <= 0) return null

  if (wallEdgesOf(wall).filter((e) => e.length > 0).length === 1) {
    return { plan: withWall(plan, { ...wall, thickness }), id }
  }

  const doors = (wall.openings ?? []).flatMap((o) => (o.edge === edge ? [{ ...o, edge: 0 }] : []))
  const piece: Omit<Wall, 'id'> = { points: [target.a, target.b], thickness }

  if (doors.length > 0) piece.openings = doors

  const made = replacedWall(plan, wall, [...runs, piece])

  return { plan: made.plan, id: made.ids.at(-1)! }
}

// The band one edge of a wall covers — the frame drawn round it when that edge alone is selected.
export function wallEdgeFrameOf(wall: Wall, edge: number): PlanPoint[] | null {
  const side = wallEdgesOf(wall)[edge]

  if (!side || side.length === 0) return null
  const half = wall.thickness / 2
  const across = { x: -side.along.y * half, y: side.along.x * half }

  return [
    { x: side.a.x + across.x, y: side.a.y + across.y },
    { x: side.b.x + across.x, y: side.b.y + across.y },
    { x: side.b.x - across.x, y: side.b.y - across.y },
    { x: side.a.x - across.x, y: side.a.y - across.y },
  ]
}

// The handles of one edge — its two corners and the push across it.
export function wallEdgeHandlesOf<S extends string>(wall: Wall, edge: number): PlanHandle<S>[] {
  const names = new Set([`vertex-${edge}`, `vertex-${(edge + 1) % wall.points.length}`, `edge-${edge}`])

  return wallHandlesOf<S>(wall).filter((handle) => names.has(handle.name))
}

// What is left of a wall without one edge, as open walls (no id), each with the openings that stand on it.
function runsWithout(wall: Wall, edge: number): Omit<Wall, 'id'>[] | null {
  const edges = wallEdgesOf(wall)
  const target = edges[edge]

  if (!target || target.length === 0) return null
  const { points } = wall
  const stations = stationsOf(wall)
  const total = edges.reduce((sum, e) => sum + e.length, 0)
  const from = edges.slice(0, edge).reduce((sum, e) => sum + e.length, 0)
  const to = from + target.length
  const { openings: _, closed: __, ...rest } = wall

  const run = (line: PlanPoint[], start: number): Omit<Wall, 'id'>[] => {
    if (line.length < 2) return []
    const length = lengthOf(line)

    const own = stations.flatMap((o) => {
      const at = o.start - start < -EPSILON ? o.start - start + total : o.start - start

      return at >= -EPSILON && at + o.width <= length + EPSILON ? [{ ...o, start: at }] : []
    })

    const { id: _id, ...piece } = withStations({ ...rest, id: wall.id, points: line }, own)

    return [piece]
  }

  if (isClosed(wall)) {
    const line = [...points.slice(edge + 1), ...points.slice(0, edge + 1)]

    return run(line, to % total)
  }

  return [...run(points.slice(0, edge + 1), 0), ...run(points.slice(edge + 1), to)]
}

// A plan with a wall replaced by pieces, and the pieces' ids in order.
type Replaced<S extends string> = { plan: SeatPlan<S>; ids: string[] }

// The plan with a wall replaced by pieces — the first keeps its id and place in the list, the others get new ids
// after it.
function replacedWall<S extends string>(
  plan: SeatPlan<S>,
  wall: Wall,
  pieces: readonly Omit<Wall, 'id'>[],
): Replaced<S> {
  const made: Wall[] = []

  for (const piece of pieces) {
    const id = made.length === 0 ? wall.id : seatPlan.nextObjectId({ ...plan, walls: [...plan.walls, ...made] }, 'wall')
    made.push({ ...piece, id })
  }

  const at = plan.walls.findIndex((w) => w.id === wall.id)

  return {
    plan: { ...plan, walls: [...plan.walls.slice(0, at), ...made, ...plan.walls.slice(at + 1)] },
    ids: made.map((w) => w.id),
  }
}

// An opening by how far along the whole wall it starts — what survives a wall turned round or joined to another.
type Stationed = { start: number; width: number; role?: string }

function stationsOf(wall: Wall): Stationed[] {
  const edges = wallEdgesOf(wall)
  const before = edges.map((_, i) => edges.slice(0, i).reduce((sum, e) => sum + e.length, 0))

  return (wall.openings ?? []).flatMap((o) => {
    if (!edges[o.edge]) return []
    const station: Stationed = { start: before[o.edge]! + o.at, width: o.width }

    if (o.role) station.role = o.role

    return [station]
  })
}

// An open wall ending at `point` (starting there with `start`) — turned round when it is the other way.
function endingAt(wall: Wall, point: PlanPoint, start = false): Wall {
  const atEnd = samePoint(wall.points.at(-1)!, point)

  if (atEnd !== start) return wall
  const total = lengthOf(wall.points)
  const openings = stationsOf(wall).map((o) => ({ ...o, start: total - o.start - o.width }))

  return withStations({ ...wall, points: [...wall.points].reverse() }, openings)
}

// A wall through `points` (closed or not) with `base`'s id and thickness and the openings at their stations — the
// corners at `junctions` (indices into `points`) left out where the line runs straight through them, to within a unit.
function joinedWall(
  base: Wall,
  points: readonly PlanPoint[],
  closed: boolean,
  stations: readonly Stationed[],
  junctions: readonly number[],
): Wall {
  const straight = new Set(
    junctions.filter((i) => {
      const previous = points[i - 1] ?? (closed ? points.at(-1) : undefined)
      const next = points[i + 1] ?? (closed ? points[0] : undefined)
      const p = points[i]

      if (!previous || !next || !p) return false
      const a = { x: p.x - previous.x, y: p.y - previous.y }
      const b = { x: next.x - p.x, y: next.y - p.y }
      // Within a unit of the line between its neighbours — corners on whole units leave a slanted wall that far off.
      const chord = Math.hypot(next.x - previous.x, next.y - previous.y)
      const off = chord === 0 ? Infinity : Math.abs(a.x * (next.y - previous.y) - a.y * (next.x - previous.x)) / chord

      return off < STRAIGHT && a.x * b.x + a.y * b.y > 0
    }),
  )

  const kept = points.filter((_, i) => !straight.has(i))
  const { closed: _, openings: __, ...rest } = base
  const joined: Wall = { ...rest, points: kept }

  if (closed) joined.closed = true

  return withStations(joined, stations)
}

// A wall with openings placed at their stations along it, each on the edge it falls within.
function withStations(wall: Wall, stations: readonly Stationed[]): Wall {
  const { openings: _, ...rest } = wall
  const edges = wallEdgesOf(wall)
  let before = 0

  const starts = edges.map((edge) => {
    const at = before
    before += edge.length

    return at
  })

  const openings = stations.flatMap((o): WallOpening[] => {
    const i = edges.findIndex(
      (edge, k) => o.start >= starts[k]! - EPSILON && o.start + o.width <= starts[k]! + edge.length + 0.5,
    )

    const last = i < 0 ? -1 : lastStartOn(edges[i]!, o.width)

    if (last < 0) return []
    const at = Math.min(last, Math.max(0, Math.round(o.start - starts[i]!)))
    const opening: WallOpening = { edge: i, at, width: o.width }

    if (o.role) opening.role = o.role

    return [opening]
  })

  return openings.length > 0 ? { ...rest, openings } : rest
}

function lengthOf(points: readonly PlanPoint[]): number {
  return points.reduce(
    (sum, p, i) => (i === 0 ? sum : sum + Math.hypot(p.x - points[i - 1]!.x, p.y - points[i - 1]!.y)),
    0,
  )
}

// The open wall one of whose ends is `point`.
function openEndAt(walls: readonly Wall[], point: PlanPoint): Wall | undefined {
  return walls.find(
    (wall) =>
      !isClosed(wall) &&
      wall.points.length > 1 &&
      (samePoint(wall.points[0]!, point) || samePoint(wall.points.at(-1)!, point)),
  )
}

// Whether a stretch from `a` to `b` lies along an edge a wall has already.
function alongWall(walls: readonly Wall[], a: PlanPoint, b: PlanPoint): boolean {
  return walls.some((wall) =>
    wallEdgesOf(wall).some((edge) => distanceToEdge(edge, a).distance < 0.5 && distanceToEdge(edge, b).distance < 0.5),
  )
}

// The step walls' corners snap to — `Snap.wall`, half a cell unless given, whole units without snapping.
export function wallStepOf(snap: Snap | null): number {
  return snap ? (snap.wall ?? snap.cell / 2) : 1
}

// A wall with its openings kept within their edges — moved back within one that got shorter, whole units, dropped
// from an edge that is gone or shorter than they are wide.
export function fitted(wall: Wall): Wall {
  if (!wall.openings) return wall
  const edges = wallEdgesOf(wall)

  const openings = wall.openings.flatMap((o) => {
    const edge = edges[o.edge]
    const last = edge ? lastStartOn(edge, o.width) : -1

    if (last < 0) return []
    const at = Math.min(last, Math.max(0, Math.round(o.at)))

    return [at === o.at ? o : { ...o, at }]
  })

  const { openings: _, ...rest } = wall

  return openings.length > 0 ? { ...rest, openings } : rest
}

function withWall<S extends string>(plan: SeatPlan<S>, wall: Wall): SeatPlan<S> {
  return { ...plan, walls: plan.walls.map((w) => (w.id === wall.id ? wall : w)) }
}

// A point on the step grid, on the plan.
function onPlan(plan: Pick<SeatPlan, 'width' | 'height'>, point: PlanPoint, step: number): PlanPoint {
  return {
    x: Math.min(Math.floor(plan.width / step) * step, Math.max(0, roundTo(point.x, step))),
    y: Math.min(Math.floor(plan.height / step) * step, Math.max(0, roundTo(point.y, step))),
  }
}

// How far a line starting at `start` and going `way` a unit stays within [0, extent].
function spanFrom(start: number, way: number, extent: number): number {
  if (Math.abs(way) < EPSILON) return Infinity

  return way > 0 ? (extent - start) / way : -start / way
}

function alongAxisOf(delta: PlanPoint): PlanPoint {
  return Math.abs(delta.x) >= Math.abs(delta.y) ? { x: delta.x, y: 0 } : { x: 0, y: delta.y }
}

function middle(a: PlanPoint, b: PlanPoint): PlanPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

function angleOf(from: PlanPoint, to: PlanPoint): number {
  return (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI
}

function add(a: PlanPoint, b: PlanPoint): PlanPoint {
  return { x: a.x + b.x, y: a.y + b.y }
}

function samePoint(a: PlanPoint, b: PlanPoint): boolean {
  return a.x === b.x && a.y === b.y
}

function roundTo(value: number, step: number): number {
  return Math.round(value / step) * step
}

// A coordinate of a wall's corner — to a hundredth of a unit, so a metre turned any way measures a metre.
function hundredth(value: number): number {
  return Math.round(value * 100) / 100
}

// The point on a wall nearest `point` within `reach` plan units of its band — a corner or end first, then anywhere
// along a centre line, to a hundredth — so a wall drawn there meets the wall. null when no wall is that near.
export function onWalls(plan: Pick<SeatPlan, 'walls'>, point: PlanPoint, reach: number): PlanPoint | null {
  let corner: { point: PlanPoint; distance: number } | null = null
  let line: { point: PlanPoint; distance: number } | null = null

  for (const wall of plan.walls) {
    const near = wall.thickness / 2 + reach

    for (const p of wall.points) {
      const distance = Math.hypot(p.x - point.x, p.y - point.y)

      if (distance <= near && (corner === null || distance < corner.distance)) corner = { point: p, distance }
    }

    for (const edge of wallEdgesOf(wall)) {
      const { t, distance } = distanceToEdge(edge, point)

      if (distance > near || (line !== null && distance >= line.distance)) continue
      const foot = { x: edge.a.x + (edge.b.x - edge.a.x) * t, y: edge.a.y + (edge.b.y - edge.a.y) * t }
      line = { point: { x: hundredth(foot.x), y: hundredth(foot.y) }, distance }
    }
  }

  return corner?.point ?? line?.point ?? null
}

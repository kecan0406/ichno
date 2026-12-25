import { describe, expect, it } from 'vitest'
import { seatPlan } from './geometry'
import { signedArea } from './math'
import type { PlanObject, PlanPoint, Wall } from './types'
import type { WallJoin } from './walls'

// The four corners, clockwise from the top left.
function rect(x: number, y: number, w: number, h: number): [PlanPoint, PlanPoint, PlanPoint, PlanPoint] {
  return [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ]
}

function room(id: string, points: PlanPoint[], extra: Partial<Wall> = {}): Wall {
  return { id, points, thickness: 12, closed: true, ...extra }
}

function line(id: string, points: PlanPoint[], extra: Partial<Wall> = {}): Wall {
  return { id, points, thickness: 12, ...extra }
}

// A table 40 across.
function table(x: number, y: number): PlanObject {
  return { kind: 'fixture', id: 'table', shape: 'rect', x, y, w: 40, h: 40 }
}

const roomsOf = (walls: Wall[]) => seatPlan.roomsOf({ walls })

describe('roomsOf', () => {
  it('finds the room a closed wall goes round, clockwise', () => {
    const rooms = roomsOf([room('w1', rect(0, 0, 920, 600))])
    expect(rooms).toHaveLength(1)
    expect(rooms[0]!.walls).toEqual(['w1'])
    expect(seatPlan.areaOf(rooms[0]!.points)).toBe(920 * 600)
    expect(signedArea(rooms[0]!.points)).toBeGreaterThan(0)
  })

  it('splits a room in two with a partition across it', () => {
    const rooms = roomsOf([
      room('w1', rect(0, 0, 920, 600)),
      line('w2', [
        { x: 460, y: 0 },
        { x: 460, y: 600 },
      ]),
    ])

    expect(rooms.map((r) => seatPlan.areaOf(r.points)).sort()).toEqual([460 * 600, 460 * 600])
    expect(rooms.every((r) => r.walls.includes('w2'))).toBe(true)
  })

  it('meets a partition that stops within half a thickness of the wall', () => {
    const rooms = roomsOf([
      room('w1', rect(0, 0, 920, 600)),
      line('w2', [
        { x: 460, y: 4 },
        { x: 460, y: 595 },
      ]),
    ])

    expect(rooms).toHaveLength(2)
  })

  it('counts rooms built side by side once each, sharing their wall', () => {
    const rooms = roomsOf([room('a', rect(0, 0, 460, 600)), room('b', rect(460, 0, 460, 600))])
    expect(rooms).toHaveLength(2)
    expect(rooms.map((r) => seatPlan.areaOf(r.points))).toEqual([460 * 600, 460 * 600])
  })

  it('closes a room from open walls whose ends meet', () => {
    const [a, b, c, d] = rect(0, 0, 400, 300)
    const rooms = roomsOf([line('n', [a, b]), line('e', [b, c]), line('s', [c, d]), line('w', [d, a])])
    expect(rooms).toHaveLength(1)
    expect(rooms[0]!.walls).toEqual(['e', 'n', 's', 'w'])
  })

  it('leaves a wall sticking out of a room out of its outline', () => {
    const rooms = roomsOf([
      room('w1', rect(0, 0, 400, 300)),
      line('w2', [
        { x: 400, y: 150 },
        { x: 600, y: 150 },
      ]),
    ])

    expect(rooms).toHaveLength(1)
    expect(rooms[0]!.points).toHaveLength(4)
    expect(rooms[0]!.walls).toEqual(['w1'])
  })

  it('finds no room in walls that do not close', () => {
    expect(
      roomsOf([
        line('w1', [
          { x: 0, y: 0 },
          { x: 400, y: 0 },
          { x: 400, y: 300 },
        ]),
      ]),
    ).toEqual([])
  })

  it('keeps a room whole where a door opens its wall', () => {
    const rooms = roomsOf([room('w1', rect(0, 0, 400, 300), { openings: [{ edge: 0, at: 100, width: 92 }] })])
    expect(rooms).toHaveLength(1)
  })

  it('finds the innermost room around a point', () => {
    const plan = { walls: [room('big', rect(0, 0, 900, 600)), room('closet', rect(100, 100, 200, 200))] }
    expect(seatPlan.roomAt(plan, { x: 150, y: 150 })?.walls).toEqual(['closet'])
    expect(seatPlan.roomAt(plan, { x: 600, y: 300 })?.walls).toEqual(['big'])
    expect(seatPlan.roomAt(plan, { x: 950, y: 300 })).toBeNull()
  })
})

describe('wallOutlineOf', () => {
  it('draws a closed wall as an outer and an inner ring turning opposite ways', () => {
    const rings = seatPlan.wallOutlineOf(room('w1', rect(0, 0, 400, 300)))
    expect(rings).toHaveLength(2)
    // SAFETY: the line above checks there are two rings.
    const [a, b] = rings.map(signedArea) as [number, number]
    expect(Math.sign(a)).toBe(-Math.sign(b))
    expect(seatPlan.wallBoundsOf(room('w1', rect(0, 0, 400, 300)))).toEqual({ x: -6, y: -6, w: 412, h: 312 })
  })

  it('rounds the outside of a turn and keeps the inside a sharp corner', () => {
    const [ring] = seatPlan.wallOutlineOf(
      line('w1', [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
        { x: 200, y: 200 },
      ]),
    )

    const corner = { x: 200, y: 0 }
    const near = ring!.filter((p) => Math.hypot(p.x - corner.x, p.y - corner.y) < 10)
    const round = near.filter((p) => Math.abs(Math.hypot(p.x - corner.x, p.y - corner.y) - 6) < 1e-9)

    expect(round.length).toBeGreaterThan(2)
    expect(round.every((p) => p.x >= corner.x - 1e-9 && p.y <= corner.y + 1e-9)).toBe(true)
    expect(near).toContainEqual({ x: 194, y: 6 })
  })

  it('runs a free end half the thickness past its point', () => {
    expect(
      seatPlan.wallBoundsOf(
        line('w1', [
          { x: 100, y: 100 },
          { x: 300, y: 100 },
        ]),
      ),
    ).toEqual({
      x: 94,
      y: 94,
      w: 212,
      h: 12,
    })
  })

  it('breaks the band where an opening is, square on it', () => {
    const wall = line(
      'w1',
      [
        { x: 0, y: 0 },
        { x: 400, y: 0 },
      ],
      { openings: [{ edge: 0, at: 100, width: 92 }] },
    )

    const rings = seatPlan.wallOutlineOf(wall)
    expect(rings).toHaveLength(2)
    const xs = rings.map((ring) => ring.map((p) => p.x))
    expect(Math.max(...xs[0]!)).toBe(100)
    expect(Math.min(...xs[1]!)).toBe(192)
  })

  it('opens a closed wall into one piece round its corners', () => {
    const wall = room('w1', rect(0, 0, 400, 300), { openings: [{ edge: 1, at: 100, width: 92 }] })
    expect(seatPlan.wallOutlineOf(wall)).toHaveLength(1)
  })
})

describe('wallJoinsOf', () => {
  const corner = [
    { x: 0, y: 0 },
    { x: 200, y: 0 },
    { x: 200, y: 200 },
  ]

  const joinsOf = (walls: Wall[], radius = 50) => seatPlan.wallJoinsOf({ walls }, radius)

  const curvedIn = (joins: ReadonlyMap<string, readonly WallJoin[]>) =>
    [...joins.values()].flat().filter((join) => join.curved)

  const onCircle = (points: readonly PlanPoint[], centre: PlanPoint, r: number) =>
    points.every((q) => Math.abs(Math.hypot(q.x - centre.x, q.y - centre.y) - r) < 1e-9)

  it('curves the centre line round a corner of one wall by the radius', () => {
    const [join] = joinsOf([line('w1', corner)]).get('w1')!

    expect(join?.part).toBe('whole')
    expect(join?.arc[0]!.x).toBeCloseTo(150)
    expect(join?.arc.at(-1)!.y).toBeCloseTo(50)
    expect(onCircle(join!.arc, { x: 150, y: 50 }, 50)).toBe(true)
  })

  it('curves where two walls meet end to end the same as one wall turning, half each', () => {
    const joins = joinsOf([line('a', corner.slice(0, 2)), line('b', corner.slice(1))])
    const [into] = joins.get('a')!
    const [out] = joins.get('b')!

    expect([into?.part, out?.part]).toEqual(['in', 'out'])
    expect(into?.arc[0]!.x).toBeCloseTo(150)
    expect(into?.arc.at(-1)).toEqual(out?.arc[0])
    expect(out?.arc.at(-1)!.y).toBeCloseTo(50)
    expect(onCircle([...into!.arc, ...out!.arc], { x: 150, y: 50 }, 50)).toBe(true)
  })

  it('joins two walls whose ends only come close, at the corner their centre lines make', () => {
    const joins = joinsOf([
      line('a', [
        { x: 0, y: 0 },
        { x: 197, y: 0 },
      ]),
      line('b', [
        { x: 200, y: 4 },
        { x: 200, y: 200 },
      ]),
    ])

    expect(joins.get('a')![0]?.at).toEqual({ x: 200, y: 0 })
    expect(joins.get('a')![0]?.arc[0]!.x).toBeCloseTo(150)
    expect(joins.get('b')![0]?.arc.at(-1)!.y).toBeCloseTo(50)
  })

  it('leaves ends further apart than half a thickness alone', () => {
    const joins = joinsOf([
      line('a', [
        { x: 0, y: 0 },
        { x: 190, y: 0 },
      ]),
      line('b', [
        { x: 200, y: 10 },
        { x: 200, y: 200 },
      ]),
    ])

    expect(joins.size).toBe(0)
  })

  it('joins two walls whichever way round they were drawn', () => {
    const joins = joinsOf([line('a', corner.slice(0, 2)), line('b', corner.slice(1).reverse())])

    expect(joins.get('b')![0]?.part).toBe('in')
    expect(joins.get('b')![0]?.arc.at(-1)).toEqual(joins.get('a')![0]?.arc.at(-1))
  })

  it('curves nothing where three runs meet', () => {
    const joins = joinsOf([
      line('a', corner),
      line('b', [
        { x: 200, y: 0 },
        { x: 400, y: 0 },
      ]),
    ])

    expect(curvedIn(joins)).toEqual([])
  })

  it('curves nothing where a wall ends against the side of another', () => {
    const joins = joinsOf([
      line('a', [
        { x: 0, y: 0 },
        { x: 400, y: 0 },
      ]),
      line('b', [
        { x: 200, y: 0 },
        { x: 200, y: 200 },
      ]),
    ])

    expect(curvedIn(joins)).toEqual([])
  })

  it('curves a gentler turn over the same length of wall, wider', () => {
    const [join] = joinsOf([
      line('w1', [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
        { x: 400, y: 200 },
      ]),
    ]).get('w1')!

    const r = 50 / Math.tan(Math.PI / 8)

    expect(join?.arc[0]!.x).toBeCloseTo(150)
    expect(onCircle(join!.arc, { x: 150, y: r }, r)).toBe(true)
  })

  it('takes no more than half of a short edge on that side, and stops short of an opening', () => {
    const short = [
      { x: 0, y: 0 },
      { x: 60, y: 0 },
      { x: 60, y: 200 },
    ]

    const [join] = joinsOf([line('w1', short)]).get('w1')!

    expect(join?.arc[0]!.x).toBeCloseTo(30)
    expect(join?.arc.at(-1)!.y).toBeCloseTo(50)

    const [opened] = joinsOf([line('w1', corner, { openings: [{ edge: 1, at: 20, width: 90 }] })]).get('w1')!

    expect(opened?.arc.at(-1)!.y).toBeCloseTo(20)
  })

  it('curves a round wall drawn in short pieces from the middle of each edge to the next, with nothing straight between', () => {
    const steps = [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 100, y: 50 },
      { x: 100, y: 100 },
      { x: 50, y: 150 },
      { x: 0, y: 150 },
    ]

    const joins = joinsOf([line('w1', steps)], 30).get('w1')!

    expect(joins).toHaveLength(4)
    joins.slice(1).forEach((join, i) => {
      const previous = joins[i]!.arc.at(-1)!
      expect(Math.hypot(join.arc[0]!.x - previous.x, join.arc[0]!.y - previous.y)).toBeLessThan(1e-9)
    })
  })

  it('starts a round wall drawn in pieces a radius along the straight it leaves, still heading along it', () => {
    const joins = joinsOf(
      [
        line('w1', [
          { x: -200, y: 0 },
          { x: 50, y: 0 },
          { x: 100, y: 50 },
          { x: 100, y: 100 },
          { x: 50, y: 150 },
          { x: -200, y: 150 },
        ]),
      ],
      30,
    ).get('w1')!

    const [start, next] = joins[0]!.arc

    expect(start!.x).toBeCloseTo(20)
    expect(start!.y).toBeCloseTo(0)
    expect(Math.abs(next!.y - start!.y) / Math.abs(next!.x - start!.x)).toBeLessThan(0.01)
    expect(joins.at(-1)!.arc.at(-1)!.x).toBeCloseTo(20)
  })

  it('draws the band and the floor of a room round the same curves', () => {
    const walls = [room('w1', rect(0, 0, 400, 300))]
    const joins = joinsOf(walls)
    const [outer] = seatPlan.wallOutlineOf(walls[0]!, joins.get('w1'))
    const floor = seatPlan.roomFloorOf(seatPlan.roomsOf({ walls })[0]!, joins)

    const near = (points: readonly PlanPoint[], r: number) =>
      points.some((q) => Math.abs(Math.hypot(q.x - 50, q.y - 50) - r) < 1e-9 && q.x < 50 && q.y < 50)

    expect(near(outer!, 56) || near(outer!, 44)).toBe(true)
    expect(near(floor, 50)).toBe(true)
  })

  it('leaves the joins as they were, so the same map draws a plan again and again', () => {
    const [nw, ne, se, sw] = rect(0, 0, 400, 300)
    const walls = [line('n', [nw, ne]), line('e', [ne, se]), line('s', [se, sw]), line('w', [sw, nw])]
    const joins = joinsOf(walls)
    const before = structuredClone(joins)
    const [found] = seatPlan.roomsOf({ walls })
    const floor = seatPlan.roomFloorOf(found!, joins)

    expect(joins).toEqual(before)
    expect(seatPlan.roomFloorOf(found!, joins)).toEqual(floor)
  })

  it('draws two walls meeting at a corner without a cap between them', () => {
    const walls = [line('a', corner.slice(0, 2)), line('b', corner.slice(1))]
    const joins = joinsOf(walls)
    const [ring] = seatPlan.wallOutlineOf(walls[0]!, joins.get('a'))

    expect(Math.max(...ring!.map((q) => q.x))).toBeLessThan(200)
  })

  it('finds the same curves whatever order the walls of a round run come in', () => {
    const short = line('s', [
      { x: 200, y: 0 },
      { x: 220, y: 20 },
    ])

    const before = line('a', [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
    ])

    const after = line('b', [
      { x: 220, y: 20 },
      { x: 220, y: 220 },
    ])

    const parts = (walls: Wall[]) =>
      [...joinsOf(walls, 30)].flatMap(([id, list]) => list.map((join) => `${id}${join.point}${join.part}`)).sort()

    expect(parts([short, before, after])).toEqual(['a1in', 'b0out', 's0out', 's1in'])
    expect(parts([before, short, after])).toEqual(parts([short, before, after]))
  })

  it('curves the floor of a room closed by ends that only come close where its walls curve', () => {
    const walls = [
      line('a', [
        { x: 0, y: 0 },
        { x: 197, y: 0 },
      ]),
      line('b', [
        { x: 200, y: 4 },
        { x: 200, y: 300 },
        { x: 0, y: 300 },
        { x: 0, y: 0 },
      ]),
    ]

    const [found] = seatPlan.roomsOf({ walls })
    const floor = seatPlan.roomFloorOf(found!, joinsOf(walls))

    expect(found?.points).toContainEqual({ x: 200, y: 0 })
    expect(floor.some((q) => q.x > 150 && q.x < 200 && q.y > 0 && q.y < 50)).toBe(true)
  })

  it('curves a corner whose point is repeated, and the corner where a closed wall repeats its first point', () => {
    const repeated = line('r', [corner[0]!, corner[1]!, corner[1]!, corner[2]!])
    const closed = room('c', [...rect(0, 0, 200, 200), { x: 0, y: 0 }])

    expect(
      joinsOf([repeated])
        .get('r')
        ?.map((join) => join.part),
    ).toEqual(['whole'])
    expect(
      joinsOf([closed])
        .get('c')
        ?.every((join) => join.part === 'whole'),
    ).toBe(true)
    expect(
      seatPlan
        .wallOutlineOf(closed, joinsOf([closed]).get('c'))
        .flat()
        .some((q) => q.x === -6 && q.y === -6),
    ).toBe(false)
  })

  it('leaves near ends that cross far off, nearly parallel, alone', () => {
    const turn = (178 * Math.PI) / 180

    const joins = joinsOf([
      line('a', [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
      ]),
      line('b', [
        { x: 203, y: 3 },
        { x: 203 + 200 * Math.cos(turn), y: 3 + 200 * Math.sin(turn) },
      ]),
    ])

    expect(joins.size).toBe(0)
  })

  it('stops a curve short of an opening measured from where the walls meet, not from the wall end past it', () => {
    const walls = [
      line('a', [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
      ]),
      line(
        'b',
        [
          { x: 200, y: -4 },
          { x: 200, y: 200 },
        ],
        { openings: [{ edge: 0, at: 2, width: 90, role: 'door' }] },
      ),
    ]

    expect(curvedIn(joinsOf(walls, 30))).toEqual([])
  })

  it('starts a curve past a wall ending on its edge, where that would show outside it', () => {
    const met = line('met', [
      { x: 170, y: 0 },
      { x: 170, y: 150 },
    ])

    for (const points of [corner, [...corner].reverse()]) {
      const walls = [line('w1', points), met]
      const { arc } = joinsOf(walls).get('w1')![0]!
      const [start, end] = points === corner ? [arc[0]!, arc.at(-1)!] : [arc.at(-1)!, arc[0]!]
      const covers = painted(walls, 50)

      expect(start.x).toBeCloseTo(176)
      expect(end.y).toBeCloseTo(50)

      for (let x = 160; x < 200; x++) expect(covers({ x, y: -6.5 })).toBe(false)
    }
  })

  it('leaves a corner square that another wall ends on from outside, so the two keep touching', () => {
    const met = line('met', [
      { x: 206, y: -150 },
      { x: 206, y: -6 },
    ])

    expect(joinsOf([line('w1', corner), met], 30).get('w1')).toBeUndefined()
  })

  it('curves past a wall ending on it from outside as long as that one reaches the curve', () => {
    const from = (x: number) =>
      line('met', [
        { x, y: -150 },
        { x, y: 0 },
      ])

    const start = (x: number) => joinsOf([line('w1', corner), from(x)]).get('w1')?.[0]?.arc[0]?.x

    expect(start(170)).toBeCloseTo(150)
    expect(start(188)).toBeCloseTo(194)
    // No gap between the wall and the curve.
    const covers = painted([line('w1', corner), from(188)], 50)

    for (let x = 182.5; x < 194; x++) for (let y = -20; y < 6; y++) expect(covers({ x, y })).toBe(true)
  })

  it('looks at the whole edge an end is cut off along, and at nothing before it', () => {
    const wall = (id: string, thickness: number, ...points: [number, number][]) =>
      line(
        id,
        points.map(([x, y]) => ({ x, y })),
        { thickness },
      )

    // Slanting in from outside it reaches the curve, though the nearer side of it lies outside the curve before that.
    const slanting = [
      wall('a', 13, [0, 0], [400, 0]),
      wall('b', 16, [400, 0], [498, 388]),
      wall('met', 22, [386, 0], [470, -125]),
    ]

    // All but over the corner, both ends of that edge lie past the curve and only the middle of it would show.
    const over = [
      wall('a', 15, [0, 0], [400, 0]),
      wall('b', 12, [400, 0], [516, 383]),
      wall('met', 17, [385, 0], [297, 122]),
    ]

    // Between two corners of a round wall it is in the curve of the one and the other.
    const bow: [number, number][] = [
      [0, 0],
      [400, 0],
      [423, 14],
      [436, 37],
      [436, 64],
      [422, 87],
      [398, 99],
      [98, 89],
    ]

    const between = [wall('a', 24, ...bow), wall('met', 13, [408, 94], [413, 244])]

    expect(curvedIn(joinsOf(slanting, 30))).toHaveLength(2)
    expect(curvedIn(joinsOf(over, 30))).toHaveLength(0)
    expect(joinsOf(between, 30).get('a')).toEqual(joinsOf(between.slice(0, 1), 30).get('a'))
  })

  it('keeps the edge of a round wall straight where the end of another wall would show', () => {
    const points = [
      { x: 0, y: 300 },
      { x: 0, y: 100 },
      { x: 20, y: 40 },
      { x: 80, y: 0 },
      { x: 300, y: 0 },
    ]

    const met = line('met', [
      { x: 50, y: 20 },
      { x: 90, y: 80 },
    ])

    const straight = (walls: Wall[]) => {
      const [, into, out] = joinsOf(walls, 30).get('w')!
      const [p, q] = [into!.arc.at(-1)!, out!.arc[0]!]

      return Math.hypot(q.x - p.x, q.y - p.y)
    }

    expect(straight([line('w', points)])).toBeCloseTo(0)
    expect(straight([line('w', points), met])).toBeCloseTo(12)
  })

  it('curves a corner beside a wall that only lies along its face', () => {
    const beside = line('beside', [
      { x: 0, y: -12 },
      { x: 200, y: -12 },
    ])

    expect(joinsOf([line('w1', corner), beside]).get('w1')![0]?.arc[0]!.x).toBeCloseTo(150)
  })

  it('curves a jog shorter than the wall is thick', () => {
    const joins = joinsOf(
      [
        line('w', [
          { x: 0, y: 0 },
          { x: 200, y: 0 },
          { x: 200, y: 5 },
          { x: 400, y: 5 },
        ]),
      ],
      30,
    )

    expect(joins.get('w')?.map((join) => join.point)).toEqual([1, 2])
  })

  it('leaves a corner square where its curve would cut into what stands in it, and curves it past what stands clear', () => {
    const walls = [line('w1', corner)]
    const joinsRound = (...standing: PlanObject[]) => seatPlan.wallJoinsOf({ walls }, 50, standing).get('w1')

    // Against both faces of the corner, then less than a unit into the curve, then behind the wall.
    expect(joinsRound(table(154, 6))).toBeUndefined()
    expect(joinsRound(table(141, 18))).toHaveLength(1)
    expect(joinsRound(table(206, -46))).toHaveLength(1)
    // Turned, it fits further in than the box around it.
    expect(joinsRound({ ...table(142, 18), rotation: 45 })).toHaveLength(1)
    expect(joinsRound({ ...table(150, 10), rotation: 45 })).toBeUndefined()
  })

  it('leaves a corner two walls share square as a whole, though only one half of its curve is in the way', () => {
    const walls = [line('a', corner.slice(0, 2)), line('b', corner.slice(1))]

    const joins = seatPlan.wallJoinsOf({ walls }, 50, [table(125, 6)])
    const [into, out] = [joins.get('a')![0]!, joins.get('b')![0]!]

    expect([into.part, out.part]).toEqual(['in', 'out'])
    expect(into.arc.every((q) => q.y === 0)).toBe(true)
    expect(out.arc.every((q) => q.x === 200)).toBe(true)
  })

  it('curves the rest of a round wall drawn in pieces up to the corners left square', () => {
    const steps = [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 100, y: 50 },
      { x: 100, y: 100 },
      { x: 50, y: 150 },
      { x: 0, y: 150 },
    ]

    const joins = seatPlan.wallJoinsOf({ walls: [line('w1', steps)] }, 30, [table(54, 55)]).get('w1')!

    expect(joins.map((join) => join.point)).toEqual([1, 4])
    expect(joins[0]!.arc.at(-1)!.x).toBeCloseTo(75)
    expect(joins[0]!.arc.at(-1)!.y).toBeCloseTo(25)
  })

  it('curves nothing without a radius', () => {
    expect(joinsOf([line('w1', corner)], 0).size).toBe(0)
  })
})

// Whether the walls' outlines cover a point, as they are painted — filled by the nonzero rule.
function painted(
  walls: Wall[],
  radius: number,
  standing: PlanObject[] = [],
  joins: ReadonlyMap<string, WallJoin[]> = seatPlan.wallJoinsOf({ walls }, radius, standing),
) {
  const outlines = walls.map((wall) => seatPlan.wallOutlineOf(wall, joins.get(wall.id)))

  return (p: PlanPoint) =>
    outlines.some((rings) => {
      let winding = 0

      for (const ring of rings) {
        ring.forEach((a, i) => {
          const b = ring[(i + 1) % ring.length]!
          const side = (b.x - a.x) * (p.y - a.y) - (p.x - a.x) * (b.y - a.y)

          if (a.y <= p.y && b.y > p.y && side > 0) winding++
          else if (a.y > p.y && b.y <= p.y && side < 0) winding--
        })
      }

      return winding !== 0
    })
}

describe('walls of different thickness meeting', () => {
  const at = (x: number, y: number) => ({ x, y })
  const thick = line('thick', [at(0, 0), at(200, 0)], { thickness: 20 })
  const thin = line('thin', [at(200, 0), at(200, 200)], { thickness: 8 })

  it('narrow from one to the other along the curve between them, with no step in either face', () => {
    // A right angle, and a turn so slight that the wall goes almost straight on.
    for (const end of [at(200, 200), at(400, 30)]) {
      const walls = [thick, { ...thin, points: [at(200, 0), end] }]
      const joins = seatPlan.wallJoinsOf({ walls }, 50)
      const [into, out] = [joins.get('thick')![0]!, joins.get('thin')![0]!]

      const widths = [into, out].flatMap(({ left, right }) =>
        left.map((l, i) => Math.hypot(l.x - right[i]!.x, l.y - right[i]!.y)),
      )

      expect(widths[0]).toBeCloseTo(20)
      expect(widths.at(-1)).toBeCloseTo(8)
      widths.slice(1).forEach((width, i) => {
        expect(width).toBeLessThanOrEqual(widths[i]! + 1e-9)
        expect(widths[i]! - width).toBeLessThan(1.6)
      })
      expect(into.left.at(-1)).toEqual(out.left[0])
      expect(into.right.at(-1)).toEqual(out.right[0])
    }
  })

  it('lie over each other a hair where they share a corner, curved or square, so no seam shows', () => {
    for (const standing of [[], [table(156, 10)]]) {
      const joins = seatPlan.wallJoinsOf({ walls: [thick, thin] }, 50, standing)
      const [into] = joins.get('thick')!
      const [l, r] = [into!.left.at(-1)!, into!.right.at(-1)!]
      const width = Math.hypot(l.x - r.x, l.y - r.y)
      const both = [thick, thin].map((wall) => painted([wall], 0, [], joins))

      for (const by of [-0.4, 0.4]) {
        const q = at((l.x + r.x) / 2 - ((l.y - r.y) / width) * by, (l.y + r.y) / 2 + ((l.x - r.x) / width) * by)
        expect(both.map((covers) => covers(q))).toEqual([true, true])
      }
    }
  })

  it('leave neither a dent in the thicker nor a hole inside the corner, however sharply they turn', () => {
    const from = (thickness: number) => line('a', [at(0, 0), at(200, 0)], { thickness })

    const on = (turn: number, thickness: number) => {
      const angle = (turn * Math.PI) / 180

      return line('b', [at(200, 0), at(200 + 200 * Math.cos(angle), 200 * Math.sin(angle))], { thickness })
    }

    // Where the inner side used to run back into the thick wall, at a right angle and at a sharp one.
    expect(painted([from(5), on(90, 36)], 30)(at(183, 22))).toBe(true)
    expect(painted([from(36), on(135, 5)], 30)(at(173, 15))).toBe(true)
    expect(painted([from(5), on(155, 36)], 30)(at(177, 5))).toBe(true)
  })

  it('meet face to face at a corner left square, whichever is the thicker', () => {
    // Against both faces: the thick wall's at y 10, the thin one's at x 196.
    const inCorner = table(156, 10)

    for (const walls of [
      [thick, thin],
      [thin, thick],
      [thick, { ...thin, points: [...thin.points].reverse() }],
    ]) {
      const covers = painted(walls, 50, [inCorner])

      expect([at(195, 9), at(197, 11), at(203, 0), at(200, -9), at(203, 11)].map(covers)).toEqual(Array(5).fill(true))
      expect([at(195, 11), at(205, 0), at(205, 9), at(200, -11), at(203, -9)].map(covers)).toEqual(Array(5).fill(false))
    }
  })

  it('leave the floor of a room its corners where they stay square', () => {
    const walls = [thick, thin, line('back', [at(200, 200), at(0, 200), at(0, 0)], { thickness: 12 })]
    const [found] = seatPlan.roomsOf({ walls })

    expect(seatPlan.roomFloorOf(found!, seatPlan.wallJoinsOf({ walls }))).toEqual(found!.points)
  })

  it('round the outside of a square corner the way one wall does', () => {
    const [a, b] = [line('a', corner(2, 0)), line('b', corner(2, 1))]
    const one = painted([line('w', corner(3, 0))], 50, [table(154, 6)])
    const two = painted([a, b], 50, [table(154, 6)])

    for (let x = 180.5; x < 212; x += 1) for (let y = -11.5; y < 20; y += 1) expect(two(at(x, y))).toBe(one(at(x, y)))
  })
})

// Points of a right-angled corner at 200, 0 — `count` of them from the one at `from`.
function corner(count: number, from: number): PlanPoint[] {
  return [
    { x: 0, y: 0 },
    { x: 200, y: 0 },
    { x: 200, y: 200 },
  ].slice(from, from + count)
}

describe('a wall ending against another', () => {
  const at = (x: number, y: number) => ({ x, y })
  const side = (thickness: number) => line('side', [at(0, 100), at(400, 100)], { thickness })

  // Coming from below at `angle` to the wall it ends on.
  const ending = (angle: number, thickness: number) => {
    const a = (angle * Math.PI) / 180

    return line('end', [at(200, 100), at(200 + 200 * Math.cos(a), 100 + 200 * Math.sin(a))], { thickness })
  }

  it('stops at its far face, however thick it is and from wherever it comes', () => {
    for (const [angle, own, other] of [
      [90, 20, 8],
      [45, 14, 14],
      [30, 14, 14],
      [135, 20, 8],
    ] as const) {
      const covers = painted([side(other), ending(angle, own)], 30)
      const above = 100 - other / 2 - 0.5

      for (let x = 120; x <= 280; x += 0.5) expect(covers(at(x, above))).toBe(false)
      // It still reaches into the wall — no gap between them.
      expect(covers(at(200, 100 + other / 2 + 0.2))).toBe(true)
    }
  })

  it('is left as it is where it does not reach the far face', () => {
    expect(seatPlan.wallJoinsOf({ walls: [side(20), ending(90, 8)] }, 30).size).toBe(0)
  })

  it('has no face in one plane with the far one, whether that wall is one piece or two', () => {
    const [left, right] = [line('left', [at(0, 100), at(200, 100)]), line('right', [at(200, 100), at(400, 100)])]

    for (const others of [[side(12)], [left, right]]) {
      const joins = seatPlan.wallJoinsOf({ walls: [...others, ending(90, 12)] }, 30)
      const [ring] = seatPlan.wallOutlineOf(ending(90, 12), joins.get('end'))
      const top = Math.min(...ring!.map((q) => q.y))

      expect(top).toBeGreaterThan(94)
      expect(top).toBeLessThan(100)
    }
  })

  it('stays behind the walls beside it where three of them end at one point', () => {
    const ray = (id: string, angle: number, thickness: number) => {
      const a = (angle * Math.PI) / 180

      return line(id, [at(200, 200), at(200 + 100 * Math.cos(a), 200 + 100 * Math.sin(a))], { thickness })
    }

    // The thick one's own corner used to show on the other side of the thin one next to it.
    const covers = painted([ray('thick', 30, 20), ray('thin', 60, 8), ray('back', 180, 14)], 30)

    expect([at(195, 208.5), at(196.5, 209), at(191, 189)].map(covers)).toEqual([false, false, false])
    expect([at(200, 200), at(195, 206), at(204, 196), at(203, 205)].map(covers)).toEqual(Array(4).fill(true))
  })

  it('keeps its whole width up to the walls that go away from it', () => {
    const ray = (id: string, x: number, y: number, thickness: number) =>
      line(id, [at(200, 200), at(x, y)], { thickness })

    const covers = painted([ray('up', 200, 60, 27), ray('down', 150, 337, 6), ray('back', 60, 200, 11)], 30)

    expect([at(212, 185), at(188, 185), at(212, 199)].map(covers)).toEqual([true, true, true])
  })

  it('does not stick out into the room from behind its corner', () => {
    const walls = [
      room('w', rect(100, 100, 300, 300), { thickness: 8 }),
      line('spur', [at(100, 100), at(20, 20)], { thickness: 20 }),
    ]

    const covers = painted(walls, 30)

    expect([at(105, 105), at(108, 108)].map(covers)).toEqual([false, false])
    expect([at(100, 100), at(95, 95), at(103, 150)].map(covers)).toEqual([true, true, true])
  })
})

describe('openingAt', () => {
  const plan = { walls: [room('w1', rect(0, 0, 400, 300), { openings: [{ edge: 2, at: 100, width: 92 }] })] }

  it('centres the opening where the point meets the nearest edge', () => {
    expect(seatPlan.openingAt(plan, { x: 200, y: 10 }, 92, 46)).toEqual({
      wall: 'w1',
      opening: { edge: 0, at: 154, width: 92 },
    })
  })

  it('keeps it within the edge', () => {
    expect(seatPlan.openingAt(plan, { x: 390, y: 2 }, 92, 46)).toMatchObject({ opening: { edge: 0, at: 308 } })
    expect(seatPlan.openingAt(plan, { x: 10, y: -2 }, 92, 46)).toMatchObject({ opening: { edge: 0, at: 0 } })
  })

  it('says why it cannot go there', () => {
    expect(seatPlan.openingAt(plan, { x: 200, y: 150 }, 92, 46)).toBe('far')
    expect(seatPlan.openingAt(plan, { x: 200, y: 10 }, 500, 46)).toBe('short')
    expect(seatPlan.openingAt(plan, { x: 240, y: 300 }, 92, 46)).toBe('taken')
  })
})

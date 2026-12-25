import { describe, expect, it } from 'vitest'
import { seatPlan } from './geometry'
import { signedArea } from './math'
import type { PlanObject, PlanPoint, Wall } from './types'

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

describe('wallBendsOf', () => {
  const corner = [
    { x: 0, y: 0 },
    { x: 200, y: 0 },
    { x: 200, y: 200 },
  ]

  const bendsOf = (walls: Wall[], radius = 50) => seatPlan.wallBendsOf({ walls }, radius)

  const onCircle = (points: readonly PlanPoint[], centre: PlanPoint, r: number) =>
    points.every((q) => Math.abs(Math.hypot(q.x - centre.x, q.y - centre.y) - r) < 1e-9)

  it('curves the centre line round a corner of one wall by the radius', () => {
    const [bend] = bendsOf([line('w1', corner)]).get('w1')!

    expect(bend?.part).toBe('whole')
    expect(bend?.arc[0]!.x).toBeCloseTo(150)
    expect(bend?.arc.at(-1)!.y).toBeCloseTo(50)
    expect(onCircle(bend!.arc, { x: 150, y: 50 }, 50)).toBe(true)
  })

  it('curves where two walls meet end to end the same as one wall turning, half each', () => {
    const bends = bendsOf([line('a', corner.slice(0, 2)), line('b', corner.slice(1))])
    const [into] = bends.get('a')!
    const [out] = bends.get('b')!

    expect([into?.part, out?.part]).toEqual(['in', 'out'])
    expect(into?.arc[0]!.x).toBeCloseTo(150)
    expect(into?.arc.at(-1)).toEqual(out?.arc[0])
    expect(out?.arc.at(-1)!.y).toBeCloseTo(50)
    expect(onCircle([...into!.arc, ...out!.arc], { x: 150, y: 50 }, 50)).toBe(true)
  })

  it('joins two walls whose ends only come close, at the corner their centre lines make', () => {
    const bends = bendsOf([
      line('a', [
        { x: 0, y: 0 },
        { x: 197, y: 0 },
      ]),
      line('b', [
        { x: 200, y: 4 },
        { x: 200, y: 200 },
      ]),
    ])

    expect(bends.get('a')![0]?.at).toEqual({ x: 200, y: 0 })
    expect(bends.get('a')![0]?.arc[0]!.x).toBeCloseTo(150)
    expect(bends.get('b')![0]?.arc.at(-1)!.y).toBeCloseTo(50)
  })

  it('leaves ends further apart than half a thickness alone', () => {
    const bends = bendsOf([
      line('a', [
        { x: 0, y: 0 },
        { x: 190, y: 0 },
      ]),
      line('b', [
        { x: 200, y: 10 },
        { x: 200, y: 200 },
      ]),
    ])

    expect(bends.size).toBe(0)
  })

  it('joins two walls whichever way round they were drawn', () => {
    const bends = bendsOf([line('a', corner.slice(0, 2)), line('b', corner.slice(1).reverse())])

    expect(bends.get('b')![0]?.part).toBe('in')
    expect(bends.get('b')![0]?.arc.at(-1)).toEqual(bends.get('a')![0]?.arc.at(-1))
  })

  it('leaves three runs meeting as they are', () => {
    const bends = bendsOf([
      line('a', corner),
      line('b', [
        { x: 200, y: 0 },
        { x: 400, y: 0 },
      ]),
    ])

    expect(bends.size).toBe(0)
  })

  it('leaves a wall ending against the side of another as it is', () => {
    const bends = bendsOf([
      line('a', [
        { x: 0, y: 0 },
        { x: 400, y: 0 },
      ]),
      line('b', [
        { x: 200, y: 0 },
        { x: 200, y: 200 },
      ]),
    ])

    expect(bends.size).toBe(0)
  })

  it('curves a gentler turn over the same length of wall, wider', () => {
    const [bend] = bendsOf([
      line('w1', [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
        { x: 400, y: 200 },
      ]),
    ]).get('w1')!

    const r = 50 / Math.tan(Math.PI / 8)

    expect(bend?.arc[0]!.x).toBeCloseTo(150)
    expect(onCircle(bend!.arc, { x: 150, y: r }, r)).toBe(true)
  })

  it('takes no more than half of a short edge on that side, and stops short of an opening', () => {
    const short = [
      { x: 0, y: 0 },
      { x: 60, y: 0 },
      { x: 60, y: 200 },
    ]

    const [bend] = bendsOf([line('w1', short)]).get('w1')!

    expect(bend?.arc[0]!.x).toBeCloseTo(30)
    expect(bend?.arc.at(-1)!.y).toBeCloseTo(50)

    const [opened] = bendsOf([line('w1', corner, { openings: [{ edge: 1, at: 20, width: 90 }] })]).get('w1')!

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

    const bends = bendsOf([line('w1', steps)], 30).get('w1')!

    expect(bends).toHaveLength(4)
    bends.slice(1).forEach((bend, i) => {
      const previous = bends[i]!.arc.at(-1)!
      expect(Math.hypot(bend.arc[0]!.x - previous.x, bend.arc[0]!.y - previous.y)).toBeLessThan(1e-9)
    })
  })

  it('starts a round wall drawn in pieces a radius along the straight it leaves, still heading along it', () => {
    const bends = bendsOf(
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

    const [start, next] = bends[0]!.arc

    expect(start!.x).toBeCloseTo(20)
    expect(start!.y).toBeCloseTo(0)
    expect(Math.abs(next!.y - start!.y) / Math.abs(next!.x - start!.x)).toBeLessThan(0.01)
    expect(bends.at(-1)!.arc.at(-1)!.x).toBeCloseTo(20)
  })

  it('draws the band and the floor of a room round the same curves', () => {
    const walls = [room('w1', rect(0, 0, 400, 300))]
    const bends = bendsOf(walls)
    const [outer] = seatPlan.wallOutlineOf(walls[0]!, bends.get('w1'))
    const floor = seatPlan.roomFloorOf(seatPlan.roomsOf({ walls })[0]!, bends)

    const near = (points: readonly PlanPoint[], r: number) =>
      points.some((q) => Math.abs(Math.hypot(q.x - 50, q.y - 50) - r) < 1e-9 && q.x < 50 && q.y < 50)

    expect(near(outer!, 56) || near(outer!, 44)).toBe(true)
    expect(near(floor, 50)).toBe(true)
  })

  it('draws two walls meeting at a corner without a cap between them', () => {
    const walls = [line('a', corner.slice(0, 2)), line('b', corner.slice(1))]
    const bends = bendsOf(walls)
    const [ring] = seatPlan.wallOutlineOf(walls[0]!, bends.get('a'))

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
      [...bendsOf(walls, 30)].flatMap(([id, list]) => list.map((bend) => `${id}${bend.point}${bend.part}`)).sort()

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
    const floor = seatPlan.roomFloorOf(found!, bendsOf(walls))

    expect(found?.points).toContainEqual({ x: 200, y: 0 })
    expect(floor.some((q) => q.x > 150 && q.x < 200 && q.y > 0 && q.y < 50)).toBe(true)
  })

  it('curves a corner whose point is repeated, and the corner where a closed wall repeats its first point', () => {
    const repeated = line('r', [corner[0]!, corner[1]!, corner[1]!, corner[2]!])
    const closed = room('c', [...rect(0, 0, 200, 200), { x: 0, y: 0 }])

    expect(
      bendsOf([repeated])
        .get('r')
        ?.map((bend) => bend.part),
    ).toEqual(['whole'])
    expect(
      bendsOf([closed])
        .get('c')
        ?.every((bend) => bend.part === 'whole'),
    ).toBe(true)
    expect(
      seatPlan
        .wallOutlineOf(closed, bendsOf([closed]).get('c'))
        .flat()
        .some((q) => q.x === -6 && q.y === -6),
    ).toBe(false)
  })

  it('leaves near ends that cross far off, nearly parallel, alone', () => {
    const turn = (178 * Math.PI) / 180

    const bends = bendsOf([
      line('a', [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
      ]),
      line('b', [
        { x: 203, y: 3 },
        { x: 203 + 200 * Math.cos(turn), y: 3 + 200 * Math.sin(turn) },
      ]),
    ])

    expect(bends.size).toBe(0)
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

    expect(bendsOf(walls, 30).size).toBe(0)
  })

  it('curves a jog shorter than the wall is thick', () => {
    const bends = bendsOf(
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

    expect(bends.get('w')?.map((bend) => bend.point)).toEqual([1, 2])
  })

  it('leaves a corner square where its curve would cut into what stands in it, and curves it past what stands clear', () => {
    const walls = [line('w1', corner)]
    const bendsRound = (...standing: PlanObject[]) => seatPlan.wallBendsOf({ walls }, 50, standing).get('w1')

    // Against both faces of the corner, then less than a unit into the curve, then behind the wall.
    expect(bendsRound(table(154, 6))).toBeUndefined()
    expect(bendsRound(table(141, 18))).toHaveLength(1)
    expect(bendsRound(table(206, -46))).toHaveLength(1)
    // Turned, it fits further in than the box around it.
    expect(bendsRound({ ...table(142, 18), rotation: 45 })).toHaveLength(1)
    expect(bendsRound({ ...table(150, 10), rotation: 45 })).toBeUndefined()
  })

  it('leaves a corner two walls share square as a whole, though only one half of its curve is in the way', () => {
    const walls = [line('a', corner.slice(0, 2)), line('b', corner.slice(1))]

    expect(seatPlan.wallBendsOf({ walls }, 50, [table(125, 6)]).size).toBe(0)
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

    const bends = seatPlan.wallBendsOf({ walls: [line('w1', steps)] }, 30, [table(54, 55)]).get('w1')!

    expect(bends.map((bend) => bend.point)).toEqual([1, 4])
    expect(bends[0]!.arc.at(-1)!.x).toBeCloseTo(75)
    expect(bends[0]!.arc.at(-1)!.y).toBeCloseTo(25)
  })

  it('curves nothing without a radius', () => {
    expect(bendsOf([line('w1', corner)], 0).size).toBe(0)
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

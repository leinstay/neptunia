// Tests for src/memory/db/past-acts.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstLinesOf, ownIntentionsOf, pastActsOf } from '../../../../src/memory/db/past-acts.ts';
import type { PastAct } from '../../../../src/memory/db/past-acts.ts';
import type { Db } from '../../../../src/memory/db/types.ts';
import { writeIntentions } from '../../../../src/memory/db/intentions-write.ts';
import { finishRun, startRun } from '../../../../src/memory/db/wakes.ts';
import { quantize } from '../../../../src/memory/vectors.ts';
import { addLine } from '../../../fixtures/memory-db/mind-world.ts';
import type { World } from '../../../fixtures/memory-db/mind-world.ts';
import { TURN_NOW, serviceWorld } from '../../../fixtures/service-turn.ts';

// What the persona already did near a proposed purpose (src/memory/db/past-acts.ts), read from the engine's own tables on a
// memory database built with the real schema (tests/fixtures/memory-db/mind-world.ts): the persona's own lines by their stored
// vectors with what people wrote after them, and their intentions with what the turns that carried them out sent.

const MODEL = 'x/embed';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GARDEN = 'fake:channel:c2';
const ROOM = 'fake:channel:c1';
const HARBOUR = 'tele:channel:k1';
const NEAR: ReadonlyArray<number> = [1, 0, 0, 0];
const FAR: ReadonlyArray<number> = [0, 1, 0, 0];
/** A vector at a cosine of about 0.67 to NEAR: past the limit of an intention and short of the limit of a line. */
const BETWEEN: ReadonlyArray<number> = [0.67, Math.sqrt(1 - 0.67 * 0.67), 0, 0];
const ZOE_DM = 'fake:dm:5678';
const iso = (at: number): string => new Date(at).toISOString();

/**
 * The stored vector of a line, as the index keeps one: int8 bytes with their scale and norm, linked to the line's row.
 * Its `item_id` is another message id than the line's own, as an older index wrote it, so only the link finds the line.
 */
function addVector(world: World, line: string, at: number, vector: ReadonlyArray<number>): void {
  const { bytes, scale, norm } = quantize(vector);
  const row = world.db.prepare('SELECT rowid FROM sources WHERE id = ?').get(line);
  world.db
    .prepare(
      `INSERT INTO vectors (source_rowid, item_id, chunk_key, model, dims, scale, norm, bytes, occurred_at, kind, place_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'record', 'fake:server:g1')`
    )
    .run(
      Number(row?.rowid),
      `other-${line}`,
      `record:${line}:1`,
      MODEL,
      vector.length,
      scale,
      norm,
      new Uint8Array(bytes.buffer),
      iso(at)
    );
}

/** A line of the persona's written by `turn` (none for a line older than the turns that keep one), with its vector when given. */
function ownLine(
  world: World,
  id: string,
  place: string,
  ago: number,
  turn: string | null,
  vector?: ReadonlyArray<number>
) {
  const iface = place.split(':')[0] ?? 'fake';
  addLine(world.db, { id, iface, place, author: 'self', text: `ΓΡΑΜΜΗ-${id}`, at: iso(TURN_NOW - ago), turn });
  if (vector) addVector(world, id, TURN_NOW - ago, vector);
}

/** An intention record as the store keeps it. */
const intention = (id: string, status: string, ago: number) => ({
  id,
  purpose: `ΣΚΟΠΟΣ-${id}`,
  status,
  createdAt: TURN_NOW - ago,
  updatedAt: TURN_NOW - ago,
  provenance: { kind: 'self', turnId: null, scope: 'group' },
});

/** A finished wake run that carried `intentionId`. */
function run(world: World, id: string, intentionId: string, ago: number): void {
  startRun(world.handle, {
    id,
    kind: 'intention_due',
    startedAt: TURN_NOW - ago,
    inputs: { wakes: [], intentions: [{ id: intentionId, updatedAt: null }], facts: [], placeId: null },
  });
  finishRun(world.handle, { id, status: 'succeeded', outcome: 'spoke', finishedAt: TURN_NOW - ago + 60_000 });
}

/** The world of the tests: the persona's lines near and far, a line of Ελένη's near, three intentions for one thing and one for another. */
function pastWorld(): World {
  const world = serviceWorld();
  ownLine(world, 'p1', GARDEN, 30 * DAY, 'turn:a', NEAR);
  addLine(world.db, {
    id: 'p2',
    iface: 'fake',
    place: GARDEN,
    author: 'fake:111',
    text: 'ΑΠΑΝΤΗΣΗ-ΤΗΣ-ΕΛΕΝΗΣ',
    at: iso(TURN_NOW - 30 * DAY + 2 * HOUR),
  });
  world.db.prepare("UPDATE sources SET reply_to = 'p1' WHERE id = 'p2'").run();
  addVector(world, 'p2', TURN_NOW - 30 * DAY + 2 * HOUR, NEAR);
  addLine(world.db, {
    id: 'p2b',
    iface: 'fake',
    place: GARDEN,
    author: 'fake:5678',
    text: 'ΑΣΧΕΤΗ-ΓΡΑΜΜΗ',
    at: iso(TURN_NOW - 30 * DAY + 3 * HOUR),
  });
  ownLine(world, 'p5', ROOM, 60 * DAY, null, NEAR);
  ownLine(world, 'p3', ROOM, 20 * DAY, 'turn:b', FAR);
  ownLine(world, 'p4', HARBOUR, 10 * DAY, 'turn:c', NEAR);
  writeIntentions(world.db, { op: 'value', intentions: [intention('i3', 'pending', 2 * DAY)] }, iso(TURN_NOW));
  writeIntentions(
    world.db,
    {
      op: 'archive',
      records: [
        intention('i5', 'done', 9 * DAY),
        intention('i6', 'done', 8 * DAY),
        intention('i7', 'done', 7 * DAY),
        intention('i1', 'done', 6 * DAY),
        intention('i2', 'cancelled', 4 * DAY),
        intention('i4', 'done', 5 * DAY),
      ],
    },
    iso(TURN_NOW)
  );
  run(world, 'turn:r1', 'i1', 5 * DAY);
  ownLine(world, 'r1-line', ROOM, 5 * DAY, 'turn:r1');
  run(world, 'turn:r2', 'i2', 3 * DAY);
  ownLine(world, 'p6', HARBOUR, 12 * DAY, 'turn:d', BETWEEN);
  // A run that wrote in Ζωή's direct chat, answered a day and a half later, and one that wrote in the garden, the same.
  run(world, 'turn:r5', 'i5', 8 * DAY);
  addLine(world.db, {
    id: 'r5-line',
    iface: 'fake',
    place: ZOE_DM,
    author: 'self',
    text: 'ΓΡΑΜΜΗ-r5',
    at: iso(TURN_NOW - 8 * DAY),
    turn: 'turn:r5',
    audience: { dm: ZOE_DM, iface: 'fake', person: 'person:fake:5678' },
  });
  answer(world, 'r5-answer', ZOE_DM, 'r5-line', TURN_NOW - 8 * DAY + 36 * HOUR);
  run(world, 'turn:r6', 'i6', 7 * DAY);
  ownLine(world, 'r6-line', GARDEN, 7 * DAY, 'turn:r6');
  answer(world, 'r6-answer', GARDEN, 'r6-line', TURN_NOW - 7 * DAY + 36 * HOUR);
  // The persona's line in the room answered first by a bot, then by Ζωή, then by Ελένη.
  ownLine(world, 'p7', ROOM, 15 * DAY, 'turn:e', NEAR);
  world.db.prepare("INSERT INTO accounts (id, iface, native_id, kind) VALUES ('fake:999', 'fake', '999', 'bot')").run();
  for (const [id, author, minutes] of [
    ['p7-bot', 'fake:999', 30],
    ['p7-zoe', 'fake:5678', 60],
    ['p7-eleni', 'fake:111', 120],
  ] as const) {
    addLine(world.db, {
      id,
      iface: 'fake',
      place: ROOM,
      author,
      text: `ΑΠΑΝΤΗΣΗ-${id}`,
      at: iso(TURN_NOW - 15 * DAY + minutes * 60_000),
    });
    world.db.prepare("UPDATE sources SET reply_to = 'p7' WHERE id = ?").run(id);
  }
  return world;
}

/** A line of Ζωή's in `place` at `at` that answers the line `to`. */
function answer(world: World, id: string, place: string, to: string, at: number): void {
  const dm = place === ZOE_DM;
  addLine(world.db, {
    id,
    iface: 'fake',
    place,
    author: 'fake:5678',
    text: `ΑΠΑΝΤΗΣΗ-${id}`,
    at: iso(at),
    ...(dm ? { audience: { dm: ZOE_DM, iface: 'fake', person: 'person:fake:5678' } } : {}),
  });
  world.db.prepare('UPDATE sources SET reply_to = ? WHERE id = ?').run(to, id);
}

/** The acts near `vector` with the given scores of the persona's intentions, and the lines that hold one of `links`. */
function actsOf(
  world: World,
  scores: Record<string, number>,
  links: ReadonlyArray<string> = [],
  db: Db = world.db
): Array<PastAct> {
  return pastActsOf(db, {
    vector: NEAR,
    model: MODEL,
    intentionScores: new Map(Object.entries(scores)),
    nearIntention: 0.65,
    nearLine: 0.7,
    links,
    limit: 10,
    now: TURN_NOW,
  });
}

const VIDEO = 'https://video.example/watch?v=Αβγ12';

/** A line of the persona's in the room with `text`, ten days old, its vector far from the purpose's. */
function linkLine(world: World, id: string, text: string, vector: ReadonlyArray<number> = FAR): void {
  addLine(world.db, { id, iface: 'fake', place: ROOM, author: 'self', text, at: iso(TURN_NOW - 10 * DAY), turn: null });
  addVector(world, id, TURN_NOW - 10 * DAY, vector);
}

test("a line of the persona's that holds the purpose's link is an item, first, when its vector is far", () => {
  // Bug: a repost of the same link is found by meaning alone, and a short line that is mostly a link misses the limit.
  const world = pastWorld();
  linkLine(world, 'v1', `ΔΕΙΤΕ ${VIDEO}`);
  try {
    const ids = actsOf(world, {}, [VIDEO]).map((one) => one.id);
    assert.equal(ids[0], 'v1', ids.join(' '));
  } finally {
    world.close();
  }
});

test('a link a full stop or a closing bracket ends in the line still matches', () => {
  // Bug: the punctuation that closes the sentence is read as part of the link, so the line never matches.
  const world = pastWorld();
  linkLine(world, 'v2', `ΤΟ ΕΙΔΑΤΕ; ${VIDEO}.`);
  linkLine(world, 'v3', `(ΕΔΩ: ${VIDEO})`);
  try {
    const ids = actsOf(world, {}, [VIDEO]).map((one) => one.id);
    assert.ok(ids.includes('v2') && ids.includes('v3'), ids.join(' '));
  } finally {
    world.close();
  }
});

test('a line that holds another link of the same site, a longer one included, is not found by the link', () => {
  // Bug: the link is matched as a part of a text, so a link it begins or a link of the same site reads as the same.
  const world = pastWorld();
  linkLine(world, 'v4', `${VIDEO}7`);
  linkLine(world, 'v5', 'https://video.example/watch?v=Δεζ34');
  try {
    const ids = actsOf(world, {}, [VIDEO]).map((one) => one.id);
    assert.ok(!ids.includes('v4') && !ids.includes('v5'), ids.join(' '));
  } finally {
    world.close();
  }
});

test('a line found by its link and by its vector is one item', () => {
  // Bug: the two reads are joined as they come, so the same post is listed twice and takes two places of the notice.
  const world = pastWorld();
  linkLine(world, 'v6', VIDEO, NEAR);
  try {
    const ids = actsOf(world, {}, [VIDEO]).map((one) => one.id);
    assert.equal(ids.filter((id) => id === 'v6').length, 1, ids.join(' '));
    assert.equal(ids[0], 'v6', ids.join(' '));
  } finally {
    world.close();
  }
});

test('a purpose with no link reads no line by a link', () => {
  // Bug: every check searches the text of the whole record for links, a read the purpose gives no reason for.
  const world = pastWorld();
  linkLine(world, 'v7', VIDEO);
  const read: Array<string> = [];
  const db: Db = {
    prepare: (sql) => {
      read.push(sql);
      return world.db.prepare(sql);
    },
    exec: (sql) => world.db.exec(sql),
  };
  try {
    const ids = actsOf(world, {}, [], db).map((one) => one.id);
    assert.ok(!ids.includes('v7'), ids.join(' '));
    assert.deepEqual(
      read.filter((sql) => sql.includes('sources_tri')),
      []
    );
  } finally {
    world.close();
  }
});

test("the persona's near line comes with how many lines people wrote in its place within a day after it and how many answer it", () => {
  // Bug: the record reads the persona's line and nothing of what followed, or counts a busy chat's every line as an answer.
  const world = pastWorld();
  try {
    const acts = actsOf(world, {});
    const answered = acts.find((one) => one.kind === 'line' && one.id === 'p1');
    const quiet = acts.find((one) => one.kind === 'line' && one.id === 'p4');
    assert.ok(answered?.kind === 'line' && quiet?.kind === 'line', JSON.stringify(acts));
    assert.deepEqual(answered.after, {
      lines: 2,
      people: 2,
      answers: 1,
      answeredBy: ['person:fake:111'],
      direct: false,
    });
    assert.equal(answered.placeId, GARDEN);
    assert.deepEqual(quiet.after, { lines: 0, people: 0, answers: 0, answeredBy: [], direct: false });
  } finally {
    world.close();
  }
});

test("a near line of the persona's with no turn and a vector under another message id is an item", () => {
  // Bug: the persona's lines are read by their turn and their vectors by message id, so a post older than the turns is invisible.
  const world = pastWorld();
  try {
    const ids = actsOf(world, {}).map((one) => one.id);
    assert.ok(ids.includes('p5'), ids.join(' '));
  } finally {
    world.close();
  }
});

test("a near line of another person and a far line of the persona's are never items", () => {
  // Bug: the vector search reads every stored line, so Ελένη's answer stands in the persona's record as an act of theirs.
  const world = pastWorld();
  try {
    const ids = actsOf(world, {}).map((one) => one.id);
    assert.ok(!ids.includes('p2'), ids.join(' '));
    assert.ok(!ids.includes('p3'), ids.join(' '));
  } finally {
    world.close();
  }
});

test('three intentions for one thing come as three, each with the state the store holds', () => {
  // Bug: only the nearest intention is kept, and a burst of three for one thing reads as one.
  const world = pastWorld();
  try {
    const states = actsOf(world, { i1: 0.9, i2: 0.8, i3: 0.7, i4: 0.1 })
      .filter((one) => one.kind === 'intention')
      .map((one) => (one.kind === 'intention' ? `${one.id}:${one.status}` : ''));
    assert.deepEqual(states, ['i1:done', 'i2:cancelled', 'i3:pending']);
  } finally {
    world.close();
  }
});

test('an intention whose turn sent a line says where, and one whose turn sent nothing says so', () => {
  // Bug: a done intention reads as delivered although its turn sent nothing, and a sent one shows no place.
  const world = pastWorld();
  try {
    const acts = actsOf(world, { i1: 0.9, i2: 0.8, i3: 0.7 });
    const runsOf = (id: string) => {
      const found = acts.find((one) => one.kind === 'intention' && one.id === id);
      return found?.kind === 'intention' ? found.runs : null;
    };
    assert.deepEqual(
      runsOf('i1')?.map((one) => ({ sent: one.sent, places: one.placeIds })),
      [{ sent: 1, places: [ROOM] }]
    );
    assert.deepEqual(
      runsOf('i2')?.map((one) => one.sent),
      [0]
    );
    assert.deepEqual(runsOf('i3'), []);
  } finally {
    world.close();
  }
});

test("the persona's intentions are read newest first, open and archived together, up to the window", () => {
  // Bug: the window reads only the open list, so a closed burst of the last days is never compared.
  const world = pastWorld();
  try {
    assert.deepEqual(
      ownIntentionsOf(world.db, 3).map((one) => one.id),
      ['i3', 'i2', 'i4']
    );
  } finally {
    world.close();
  }
});

test('an intention at a score between the two limits is an act, and a line at that score is none', () => {
  // Bug: one limit serves both kinds, so a repeat found by an intention is missed or new work near a line is noticed.
  const world = pastWorld();
  try {
    const ids = actsOf(world, { i7: 0.67 }).map((one) => one.id);
    assert.ok(ids.includes('i7'), ids.join(' '));
    assert.ok(!ids.includes('p6'), ids.join(' '));
  } finally {
    world.close();
  }
});

/** What followed each run of intention `id` among the acts. */
function followOf(world: World, id: string) {
  const found = actsOf(world, { [id]: 0.9 }).find((one) => one.kind === 'intention' && one.id === id);
  return found?.kind === 'intention' ? found.runs.map((one) => one.after) : null;
}

test('a run that wrote in a direct chat reports a line that answered it a day and a half later', () => {
  // Bug: a direct chat is counted within a day, so a person who answered two days later reads as silent.
  const world = pastWorld();
  try {
    assert.deepEqual(followOf(world, 'i5'), [
      { lines: 1, people: 1, answers: 1, answeredBy: ['person:fake:5678'], direct: true },
    ]);
  } finally {
    world.close();
  }
});

test('a run that wrote in a group chat reports no line within the day and the one answer that came later', () => {
  // Bug: an answer after the day is lost in a group chat, or every later line of a busy room is counted.
  const world = pastWorld();
  try {
    assert.deepEqual(followOf(world, 'i6'), [
      { lines: 0, people: 0, answers: 1, answeredBy: ['person:fake:5678'], direct: false },
    ]);
  } finally {
    world.close();
  }
});

test('a run that sent no line reports nothing after it', () => {
  // Bug: a run that sent nothing is given what people wrote somewhere, as if it had been answered.
  const world = pastWorld();
  try {
    assert.deepEqual(followOf(world, 'i2'), [null]);
  } finally {
    world.close();
  }
});

/** What followed the persona's line `id` among the acts. */
function lineFollow(world: World, id: string) {
  const found = actsOf(world, {}).find((one) => one.kind === 'line' && one.id === id);
  return found?.kind === 'line' ? found.after : null;
}

test("two lines that answer the persona's by two people name both, in the order they answered", () => {
  // Bug: the count of answers says nothing of who answered, so an answer from a bystander reads as the person's.
  const world = pastWorld();
  try {
    assert.deepEqual(lineFollow(world, 'p7')?.answeredBy, ['person:fake:5678', 'person:fake:111']);
  } finally {
    world.close();
  }
});

test("a line of a bot that answers the persona's is no answer", () => {
  // Bug: a bot's automatic reply counts as someone answering the persona.
  const world = pastWorld();
  try {
    assert.equal(lineFollow(world, 'p7')?.answers, 2);
  } finally {
    world.close();
  }
});

/** A heartbeat intention `id` set `ago` before the turn, carried by run `runId` `runAgo` before it, which wrote `lines` in Ζωή's direct chat. */
function firstRun(world: World, id: string, runAgo: number, lines: ReadonlyArray<string>, origin: string | null): void {
  writeIntentions(
    world.db,
    { op: 'archive', records: [{ ...intention(id, 'done', runAgo + HOUR), ...(origin ? { origin } : {}) }] },
    iso(TURN_NOW)
  );
  run(world, `turn:${id}`, id, runAgo);
  for (const [index, line] of lines.entries())
    addLine(world.db, {
      id: line,
      iface: 'fake',
      place: ZOE_DM,
      author: 'self',
      text: `ΓΡΑΜΜΗ-${line}`,
      at: iso(TURN_NOW - runAgo + index * 60_000),
      turn: `turn:${id}`,
      audience: { dm: ZOE_DM, iface: 'fake', person: 'person:fake:5678' },
    });
}

test("the persona's heartbeat runs in a direct chat count once each, with the lines of theirs after the last one", () => {
  // Bug: every line of a run counts as one more time the persona wrote first, or the person's lines are counted from the first run.
  const world = pastWorld();
  firstRun(world, 'h1', 3 * DAY, ['h1-line'], 'heartbeat');
  answer(world, 'h1-answer', ZOE_DM, 'h1-line', TURN_NOW - 3 * DAY + HOUR);
  firstRun(world, 'h2', 2 * DAY, ['h2-a', 'h2-b'], 'heartbeat');
  answer(world, 'h2-answer', ZOE_DM, 'h2-b', TURN_NOW - 2 * DAY + HOUR);
  try {
    const found = firstLinesOf(world.db, { days: 30, now: TURN_NOW }).get(ZOE_DM);
    assert.deepEqual(found, {
      count: 2,
      lastAt: TURN_NOW - 2 * DAY + 60_000,
      lineAts: [TURN_NOW - 2 * DAY, TURN_NOW - 2 * DAY + 60_000],
      after: 1,
    });
  } finally {
    world.close();
  }
});

test('a run of an intention with no heartbeat origin, and a heartbeat run older than the window, do not count', () => {
  // Bug: an intention set at a person's request, or a first line of last month, reads as the persona writing first now.
  const world = pastWorld();
  firstRun(world, 'h3', 40 * DAY, ['h3-line'], 'heartbeat');
  try {
    assert.equal(firstLinesOf(world.db, { days: 30, now: TURN_NOW }).get(ZOE_DM), undefined);
  } finally {
    world.close();
  }
});

/** A finished wake run of `kind` that carried no intention. */
function bareRun(world: World, id: string, kind: string, ago: number): void {
  startRun(world.handle, {
    id,
    kind,
    startedAt: TURN_NOW - ago,
    inputs: { wakes: [], intentions: [], facts: [], placeId: null },
  });
  finishRun(world.handle, { id, status: 'succeeded', outcome: 'spoke', finishedAt: TURN_NOW - ago + 60_000 });
}

/** The `inner` row an inner turn writes after its end, with its calls and the wakes it ran for. */
function turnNote(
  world: World,
  turn: string,
  ago: number,
  { actions = [], wakes = [] }: { actions?: Array<Record<string, unknown>>; wakes?: Array<Record<string, unknown>> }
): void {
  world.db
    .prepare("INSERT INTO day (id, at, what, turn_id, extra, scope_kind) VALUES (?, ?, 'inner', ?, ?, 'none')")
    .run(
      `inner-${turn}`,
      iso(TURN_NOW - ago + 2 * 60_000),
      turn,
      JSON.stringify({ event: 'turn', turnId: turn, actions, wakes })
    );
}

/** An archived done intention `id` set `ago` before the turn. */
function doneIntention(world: World, id: string, ago: number): void {
  writeIntentions(world.db, { op: 'archive', records: [intention(id, 'done', ago)] }, iso(TURN_NOW));
}

/** The runs of intention `id` among the acts, each by how many lines it sent and where. */
function sentOf(world: World, id: string) {
  const found = actsOf(world, { [id]: 0.9 }).find((one) => one.kind === 'intention' && one.id === id);
  return found?.kind === 'intention' ? found.runs.map((one) => ({ sent: one.sent, places: one.placeIds })) : null;
}

test("a feedback turn that follows an intention's failed turn adds the line it posted to the intention's record", () => {
  // Bug: only the runs that carried the intention count, so the line a feedback turn posted after a failed delivery is
  // lost and the intention reads as one whose turn sent nothing.
  const world = pastWorld();
  doneIntention(world, 'i8', 6 * DAY);
  run(world, 'turn:r8', 'i8', 5 * DAY);
  bareRun(world, 'turn:f8', 'feedback', 5 * DAY - HOUR);
  turnNote(world, 'turn:f8', 5 * DAY - HOUR, { wakes: [{ id: 'w-f8', kind: 'feedback', turnId: 'turn:r8' }] });
  ownLine(world, 'f8-line', GARDEN, 5 * DAY - HOUR, 'turn:f8');
  try {
    assert.deepEqual(sentOf(world, 'i8'), [
      { sent: 0, places: [] },
      { sent: 1, places: [GARDEN] },
    ]);
  } finally {
    world.close();
  }
});

test('a turn that closed an intention it did not carry adds what it sent, and a turn whose call on it was refused does not', () => {
  // Bug: the turn that closed the intention is not tied to it, or a refused call ties a turn that did nothing for it.
  const world = pastWorld();
  doneIntention(world, 'i9', 6 * DAY);
  run(world, 'turn:r9', 'i9', 5 * DAY);
  const close = { skill: 'intention.update', intentionId: 'i9', state: 'done', target: {} };
  bareRun(world, 'turn:g9', 'feedback', 4 * DAY);
  turnNote(world, 'turn:g9', 4 * DAY, { actions: [{ ...close, status: 'executed', result: 'ok' }] });
  ownLine(world, 'g9-line', ROOM, 4 * DAY, 'turn:g9');
  bareRun(world, 'turn:x9', 'heartbeat', 3 * DAY);
  turnNote(world, 'turn:x9', 3 * DAY, { actions: [{ ...close, status: 'refused', result: 'error' }] });
  ownLine(world, 'x9-line', HARBOUR, 3 * DAY, 'turn:x9');
  try {
    assert.deepEqual(sentOf(world, 'i9'), [
      { sent: 0, places: [] },
      { sent: 1, places: [ROOM] },
    ]);
  } finally {
    world.close();
  }
});

test('a reaction the turn of an intention made is counted on its run, which sent no line', () => {
  // Bug: a reaction sends no line, so the intention carried out by one reads as one whose turn sent nothing.
  const world = pastWorld();
  doneIntention(world, 'i10', 6 * DAY);
  run(world, 'turn:r10', 'i10', 5 * DAY);
  world.db
    .prepare(
      "INSERT INTO day (id, at, what, turn_id, place_id, extra, scope_kind) VALUES (?, ?, 'action', ?, ?, ?, 'group')"
    )
    .run(
      'act-r10',
      iso(TURN_NOW - 5 * DAY + 30_000),
      'turn:r10',
      ROOM,
      JSON.stringify({ opId: 'op-r10', name: 'react', phase: 'succeeded' })
    );
  try {
    const found = actsOf(world, { i10: 0.9 }).find((one) => one.kind === 'intention' && one.id === 'i10');
    const runs = found?.kind === 'intention' ? found.runs : [];
    assert.deepEqual(
      runs.map((one) => ({ sent: one.sent, acted: one.acted })),
      [{ sent: 0, acted: { 'message.react.add': 1 } }]
    );
  } finally {
    world.close();
  }
});

// What the persona already did near a purpose they propose, read from the engine's own tables and never from their
// words: their posted lines that lie near it by their stored vectors (src/memory/db/line-vectors.ts), each with how
// many lines people wrote in its place within a day after it, and their intentions near it, each with the state the
// store holds and what every turn that worked on it did. Those turns are the wake runs that carried it, the inner turns
// whose call changed its state, and the feedback turns that follow one of them, read from the `inner` row an inner turn
// writes at its end. A heartbeat's notice before an intention is saved reads it (src/turn/intention-notice.ts) through
// the frame reads. The heartbeat reads as the persona, so no read applies a scope. Read only, and no model request: the
// caller hands in the purpose's vector and the scores of their intentions. The persona's calls as the journal's rows
// give them (callsOfRows) are read here for the notice and for `<my_day>` (src/turn/request/my-day.ts).

import { HEARTBEAT_ORIGIN } from '../../intentions/model.ts';
import { SKILL_DEFINITIONS } from '../../tools/definitions.ts';
import { linksOf } from '../clamp.ts';
import type { Db } from './types.ts';

/**
 * A line of the persona's near the purpose. `text` is null for a line of a direct chat, unless
 * `context.memory.openPrivate` is on.
 */
export type PastLine = {
  kind: 'line';
  id: string;
  score: number;
  at: number;
  placeId: string;
  text: string | null;
  after: Follow;
};
/**
 * What followed the persona's lines in their place: people's lines after the last of them, bots aside, within
 * `AFTER_MS` in a group chat and up to now in a direct chat (`direct`), how many people wrote them, and how many lines
 * of any time answer one of those lines by `reply_to`, bots aside, with the people who wrote those (`answeredBy`): a
 * person id, or the account where a line holds no person, each once, at most ANSWERERS, in the order of their first
 * answer.
 */
export type Follow = { lines: number; people: number; answers: number; answeredBy: Array<string>; direct: boolean };
/** A near line as the vector read finds it, with the message id its answers name. */
type FoundLine = Omit<PastLine, 'after'> & { nativeId: string };
/**
 * One turn that worked on an intention, a wake run: when it started, how it ended, the persona's lines it sent by
 * place, what followed them in the place of the last one (null for a run that sent none), and what else it did that
 * people see, an edit, a deletion or a reaction, counted by skill.
 */
export type PastRun = {
  at: number;
  status: string;
  sent: number;
  placeIds: Array<string>;
  after: Follow | null;
  acted: Record<string, number>;
};
/** An intention of the persona's near the purpose, with every turn that worked on it, oldest first. */
export type PastIntention = {
  kind: 'intention';
  id: string;
  score: number;
  at: number;
  status: string;
  purpose: string;
  runs: Array<PastRun>;
};
export type PastAct = PastLine | PastIntention;
/** An intention of the persona's as the window compares it. */
export type OwnIntention = { id: string; purpose: string; createdAt: number; status: string };

/** How long after a line of the persona's in a group chat what people wrote there counts as what followed it. */
const AFTER_MS = 86_400_000;
/** The most people a notice names as having answered one act. */
const ANSWERERS = 3;

const momentOf = (value: unknown): number | null => {
  const at = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};

const textOf = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

const objectOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/** A row's `extra` as an object, {} when it is not one; an `extra` a reader already parsed comes back as it is. */
export function extraOf(text: unknown): Record<string, unknown> {
  if (text && typeof text === 'object' && !Array.isArray(text)) return text as Record<string, unknown>;
  if (typeof text !== 'string') return {};
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    // A torn `extra`, which the journal's own reader skips as well.
    return {};
  }
}

/** The operations of the journal a call is read for. */
const LISTED_OPS: ReadonlySet<string> = new Set(['post', 'skill', 'gif', 'react']);

/**
 * The skills that change what people see in a chat without posting a line of the persona's: their own acts in a chat
 * (the traits `self` and `here`) that do not post (no `posts`), an edit, a deletion and a reaction.
 */
const REACHING: ReadonlySet<string> = new Set(
  SKILL_DEFINITIONS.filter(
    ({ traits }) => traits.includes('self') && traits.includes('here') && !traits.includes('posts')
  ).map(({ name }) => name)
);

/** One call as the journal's rows give it, with the turn that made it and the chat it named. */
export type Done = {
  at: number;
  op: string;
  skill: string | null;
  placeId: string | null;
  target: string | null;
  turnId: string | null;
  /** Whether the turn's context may read the row it came from. */
  seen: boolean;
  /** The key of the delivery a wake turn's hold kept the call's send under, null for a call that sent nothing held. */
  held: string | null;
};

/**
 * The reaching skill a call is, null for any other: a `react` operation is the persona's `<react>` tag,
 * `message.react.add`.
 */
export const reachingOf = (one: Done): string | null => {
  const skill = one.op === 'react' ? 'message.react.add' : one.skill;
  return skill !== null && REACHING.has(skill) ? skill : null;
};

/** The chat a `target` object names (`{ channel }`), else null. */
const channelOf = (target: unknown): string | null => textOf(objectOf(target).channel);

/** Where and when a journal row was written, as each call read from it carries it. */
type RowBase = Pick<Done, 'at' | 'placeId' | 'turnId' | 'seen'>;

/** What an operation's lines said before its closing line: the skill it called and the chat the call acted in. */
type OpSeen = { skill: string | null; target: string | null };

/** The call an `action` line closes, once it succeeded; every line of the operation adds what it says to `seen`. */
function opDone(base: RowBase, extra: Record<string, unknown>, seen: Map<string, OpSeen>): Done | null {
  const opId = textOf(extra.opId);
  const known = (opId ? seen.get(opId) : undefined) ?? { skill: null, target: null };
  known.skill = textOf(objectOf(extra.input).skill) ?? known.skill;
  known.target = channelOf(extra.target) ?? known.target;
  if (opId) seen.set(opId, known);
  const op = textOf(extra.name);
  if (extra.phase !== 'succeeded' || !op || !LISTED_OPS.has(op)) return null;
  const held = textOf(objectOf(extra.result).held);
  if (!opId) return { ...base, op, skill: null, target: null, held };
  return { ...base, op, skill: op === 'skill' ? known.skill : null, target: known.target, held };
}

/** The executed actions an `inner` line lists. */
function innerDone(base: RowBase, extra: Record<string, unknown>): Array<Done> {
  const done: Array<Done> = [];
  for (const entry of Array.isArray(extra.actions) ? (extra.actions as Array<Record<string, unknown>>) : []) {
    if (entry?.status !== 'executed' || entry.result !== 'ok' || typeof entry.skill !== 'string') continue;
    done.push({ ...base, op: 'skill', skill: entry.skill, target: channelOf(entry.target), held: null });
  }
  return done;
}

/** Whether the delivery `key` of a held send went out. */
const heldSent = (db: Db, key: string): boolean =>
  db.prepare('SELECT state FROM deliveries WHERE key = ?').get(key)?.state === 'sent';

/**
 * The calls of the journal's `day` rows: each operation that succeeded once, at its closing line, and each executed
 * action of an inner turn's `inner` line. A call whose send a wake turn held counts once its delivery is `sent`
 * (src/behavior/inner/deliveries.ts): a send that failed, whose outcome is unknown or that never left is no call that
 * went through.
 */
export function callsOfRows(db: Db, rows: ReadonlyArray<Record<string, unknown>>): Array<Done> {
  const seen = new Map<string, OpSeen>();
  const ops: Array<Done> = [];
  const inner: Array<Done> = [];
  for (const row of rows) {
    const extra = extraOf(row.extra);
    const base = {
      at: Date.parse(String(row.at)),
      placeId: textOf(row.place_id),
      turnId: textOf(row.turn_id),
      seen: row.seen === 1,
    };
    if (!Number.isFinite(base.at)) continue;
    const closed = row.what === 'action' ? opDone(base, extra, seen) : null;
    if (closed) ops.push(closed);
    if (row.what === 'inner') inner.push(...innerDone(base, extra));
  }
  // An inner turn's action that its own operation already lists stays once.
  const key = (one: Done): string => `${one.turnId ?? ''}\u0000${one.skill ?? ''}`;
  const listed = new Set(ops.filter((one) => one.turnId).map(key));
  return [...ops, ...inner.filter((one) => !one.turnId || !listed.has(key(one)))]
    .filter((one) => one.held === null || heldSent(db, one.held))
    .sort((a, b) => a.at - b.at);
}

/** A stored record's fields the window reads, null for a record without an id or a purpose. */
export function ownOf(raw: unknown): OwnIntention | null {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(String(raw)) as Record<string, unknown>;
  } catch {
    // A torn record, which the store's own reader skips as well (src/intentions/store.ts#archived).
    return null;
  }
  const { id, purpose, status } = record;
  if (typeof id !== 'string' || typeof purpose !== 'string' || purpose.trim() === '') return null;
  return {
    id,
    purpose,
    createdAt: momentOf(record.createdAt) ?? 0,
    status: typeof status === 'string' ? status : 'pending',
  };
}

/**
 * The persona's newest `limit` intentions by the moment they set them, open and archived together. Both reads walk
 * `intentions_list` (`archived`, `position`), the archive from its newest position down.
 */
export function ownIntentionsOf(db: Db, limit: number): Array<OwnIntention> {
  const open = db.prepare('SELECT record FROM intentions WHERE archived = 0 AND retired_at IS NULL').all();
  const archived = db
    .prepare('SELECT record FROM intentions WHERE archived = 1 AND retired_at IS NULL ORDER BY position DESC LIMIT ?')
    .all(limit);
  return [...open, ...archived]
    .map((row) => ownOf(row.record))
    .filter((one): one is OwnIntention => one !== null)
    .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    .slice(0, limit);
}

/** The cosine of a stored int8 row and a query of norm `queryNorm`. */
function cosine(row: Record<string, unknown>, query: ReadonlyArray<number>, queryNorm: number): number {
  const bytes = row.bytes as Uint8Array;
  const data = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let dot = 0;
  for (let at = 0; at < query.length; at += 1) dot += (data[at] ?? 0) * (query[at] ?? 0);
  const norm = Number(row.norm);
  return norm > 0 ? (dot * Number(row.scale)) / (queryNorm * norm) : 0;
}

/**
 * The persona's lines whose stored vector of `model` lies at `minScore` or nearer, each line once at its best row. The
 * read walks the `record` vectors over `vectors_kind` and finds each one's line by its link `source_rowid`, the primary
 * key of `sources`: the persona's lines carry no index of their own, and an older one holds no turn.
 */
function nearLines(
  db: Db,
  {
    vector,
    model,
    minScore,
    openPrivate,
  }: { vector: ReadonlyArray<number>; model: string; minScore: number; openPrivate: boolean }
): Array<FoundLine> {
  const queryNorm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  if (!(queryNorm > 0)) return [];
  const rows = db
    .prepare(
      `SELECT s.id, s.native_id, s.place_id, s.occurred_at, s.text, s.scope_kind, v.scale, v.norm, v.bytes
       FROM vectors v INDEXED BY vectors_kind CROSS JOIN sources s ON s.rowid = v.source_rowid
       WHERE v.kind = 'record' AND v.model = ? AND v.dims = ? AND v.bytes IS NOT NULL
         AND v.retired_at IS NULL AND v.evicted_at IS NULL
         AND s.kind = 'said' AND s.author_kind = 'self' AND s.retired_at IS NULL`
    )
    .all(model, vector.length);
  const best = new Map<string, FoundLine>();
  for (const row of rows) {
    const score = cosine(row, vector, queryNorm);
    const id = String(row.id);
    const found = foundLineOf(row, { score, openPrivate });
    if (score < minScore || found === null || (best.get(id)?.score ?? -1) >= score) continue;
    best.set(id, found);
  }
  return [...best.values()];
}

/** A `sources` row of the persona's line as a found line of `score`, null for a row with no moment. */
function foundLineOf(
  row: Record<string, unknown>,
  { score, openPrivate }: { score: number; openPrivate: boolean }
): FoundLine | null {
  const at = momentOf(row.occurred_at);
  if (at === null) return null;
  return {
    kind: 'line',
    id: String(row.id),
    score,
    at,
    placeId: String(row.place_id),
    nativeId: String(row.native_id),
    text: (row.scope_kind === 'dm' && !openPrivate) || typeof row.text !== 'string' ? null : row.text,
  };
}

/**
 * The persona's lines that hold one of `links` as written (src/memory/clamp.ts#linksOf), newest first, each at score 0.
 * The trigram index `sources_tri` finds the rows whose text holds a link as a part, and each row's own links decide,
 * so a longer link a link begins is no match.
 */
function linkedLines(
  db: Db,
  { links, openPrivate }: { links: ReadonlyArray<string>; openPrivate: boolean }
): Array<FoundLine> {
  const wanted = new Set(links);
  const match = [...wanted].map((link) => `"${link.replaceAll('"', '""')}"`).join(' OR ');
  return db
    .prepare(
      `SELECT s.id, s.native_id, s.place_id, s.occurred_at, s.text, s.scope_kind
       FROM sources_tri JOIN sources s ON s.rowid = sources_tri.rowid
       WHERE sources_tri MATCH ? AND s.kind = 'said' AND s.author_kind = 'self' AND s.retired_at IS NULL
       ORDER BY s.occurred_at DESC`
    )
    .all(match)
    .filter((row) => typeof row.text === 'string' && linksOf(row.text).some((link) => wanted.has(link)))
    .flatMap((row) => foundLineOf(row, { score: 0, openPrivate }) ?? []);
}

/**
 * What followed the persona's lines (`nativeIds`) in `placeId`, the last of them at `at` (see Follow). Whether the
 * place is a direct chat is read from its row by the primary key, and both counts walk the range of
 * `sources_place_time`.
 */
export function followOf(
  db: Db,
  { placeId, at, nativeIds, now }: { placeId: string; at: number; nativeIds: ReadonlyArray<string>; now: number }
): Follow {
  const direct = db.prepare('SELECT chat FROM places WHERE id = ?').get(placeId)?.chat === 'dm';
  const from = new Date(at).toISOString();
  const window = db
    .prepare(
      `SELECT COUNT(DISTINCT s.native_id) AS n, COUNT(DISTINCT COALESCE(s.author_person, s.author_account)) AS people
       FROM sources s LEFT JOIN accounts a ON a.id = s.author_account
       WHERE s.place_id = ? AND s.occurred_at > ? AND s.occurred_at <= ? AND s.kind = 'seen' AND s.retired_at IS NULL
         AND COALESCE(a.kind, 'user') <> 'bot'`
    )
    .get(placeId, from, new Date(direct ? now : at + AFTER_MS).toISOString());
  const answerers = db
    .prepare(
      `SELECT COALESCE(s.author_person, s.author_account) AS who, COUNT(DISTINCT s.native_id) AS n,
         MIN(s.occurred_at) AS first
       FROM sources s LEFT JOIN accounts a ON a.id = s.author_account
       WHERE s.place_id = ? AND s.occurred_at > ? AND s.kind = 'seen' AND s.retired_at IS NULL
         AND s.reply_to IN (${nativeIds.map(() => '?').join(', ')}) AND COALESCE(a.kind, 'user') <> 'bot'
       GROUP BY who ORDER BY first, who`
    )
    .all(placeId, from, ...nativeIds);
  return {
    lines: Number(window?.n ?? 0),
    people: Number(window?.people ?? 0),
    answers: answerers.reduce((sum, row) => sum + Number(row.n ?? 0), 0),
    answeredBy: answerers
      .map((row) => row.who)
      .filter((who): who is string => typeof who === 'string')
      .slice(0, ANSWERERS),
    direct,
  };
}

/** The intention of `id` as the store holds it, over the primary key; null for one it holds no live row of. */
function storedIntention(db: Db, id: string): OwnIntention | null {
  const row = db.prepare('SELECT record FROM intentions WHERE id = ? AND retired_at IS NULL').get(id);
  return row === undefined ? null : ownOf(row.record);
}

/** The ids of the intentions a wake run's `inputs` say its view carried, [] for a run that carried none. */
export function carriedIntentions(inputs: unknown): Array<string> {
  let carried: Array<unknown> = [];
  try {
    const parsed = JSON.parse(typeof inputs === 'string' ? inputs : 'null') as { intentions?: unknown } | null;
    carried = Array.isArray(parsed?.intentions) ? parsed.intentions : [];
  } catch {
    // `inputs` is written as JSON by the wake writer (wakes.ts#startRun); a row of an older writer may hold none.
    return [];
  }
  return carried.map((one) => (one as { id?: unknown } | null)?.id).filter((id) => typeof id === 'string');
}

/**
 * The persona's lines the turn `turnId` wrote, oldest first, over `sources_turn`; a line with no moment takes
 * `fallback`.
 */
export function sentLinesOf(
  db: Db,
  turnId: string,
  fallback: number
): Array<{ placeId: string; nativeId: string; at: number }> {
  return db
    .prepare(
      "SELECT place_id, native_id, occurred_at FROM sources WHERE turn_id = ? AND kind = 'said' AND retired_at IS NULL"
    )
    .all(turnId)
    .map((line) => ({
      placeId: String(line.place_id),
      nativeId: String(line.native_id),
      at: momentOf(line.occurred_at) ?? fallback,
    }))
    .sort((a, b) => a.at - b.at);
}

/**
 * The times the persona wrote first in a direct chat: how many wake runs within the window wrote there, the moment of
 * the last line of the last of them, the moments of that run's lines there, and how many lines people wrote there after
 * it.
 */
export type FirstLines = { count: number; lastAt: number; lineAts: Array<number>; after: number };

/**
 * The persona's first lines in each direct chat by place id, over the last `days` days up to `now`: a wake run started
 * in them counts once for each direct chat its turn wrote in when an intention it carried holds `origin: heartbeat`.
 * What followed is read as the notice reads it (followOf). A direct chat they did not write first in has no entry.
 */
export function firstLinesOf(db: Db, { days, now }: { days: number; now: number }): Map<string, FirstLines> {
  const since = now - days * AFTER_MS;
  const heartbeat = db.prepare('SELECT record FROM intentions WHERE id = ? AND retired_at IS NULL');
  const direct = db.prepare("SELECT 1 FROM places WHERE id = ? AND chat = 'dm'");
  const runs = new Map<string, { count: number; last: Array<{ nativeId: string; at: number }> }>();
  for (const row of db
    .prepare(
      `SELECT id, inputs FROM wake_runs
       WHERE status IN ('succeeded', 'failed', 'interrupted') AND started_at >= ? AND started_at <= ? ORDER BY started_at`
    )
    .all(new Date(since).toISOString(), new Date(now).toISOString())) {
    const first = carriedIntentions(row.inputs).some((id) => originOf(heartbeat.get(id)?.record) === HEARTBEAT_ORIGIN);
    if (!first) continue;
    const lines = sentLinesOf(db, String(row.id), since);
    for (const placeId of new Set(lines.map((line) => line.placeId))) {
      if (direct.get(placeId) === undefined) continue;
      const known = runs.get(placeId);
      const last = lines.filter((line) => line.placeId === placeId);
      runs.set(placeId, { count: (known?.count ?? 0) + 1, last });
    }
  }
  const out = new Map<string, FirstLines>();
  for (const [placeId, { count, last }] of runs) {
    const at = Math.max(...last.map((line) => line.at));
    const after = followOf(db, { placeId, at, nativeIds: last.map((line) => line.nativeId), now }).lines;
    out.set(placeId, { count, lastAt: at, lineAts: last.map((line) => line.at), after });
  }
  return out;
}

/** The `origin` a stored intention record holds, null for none or a torn record. */
function originOf(raw: unknown): string | null {
  try {
    const origin: unknown = (JSON.parse(String(raw)) as { origin?: unknown } | null)?.origin;
    return typeof origin === 'string' ? origin : null;
  } catch {
    // A torn record, which the store's own reader skips as well (src/intentions/store.ts#archived).
    return null;
  }
}

/**
 * What the `inner` row an inner turn writes at its end says of it: the intentions a call of its changed the state of
 * (an executed `intention.update` with a state, or `intention.cancel`), and the turns its feedback wakes follow.
 */
type TurnNote = { row: Record<string, unknown>; changed: Array<string>; follows: Array<string> };

/** The `inner` rows of inner turns' ends since `since` by turn, over `day_at`. */
function turnNotesSince(db: Db, since: number): Map<string, TurnNote> {
  const out = new Map<string, TurnNote>();
  for (const row of db
    .prepare(
      `SELECT at, what, place_id, turn_id, extra FROM day
       WHERE at >= ? AND what = 'inner' AND turn_id IS NOT NULL AND retired_at IS NULL`
    )
    .all(new Date(since).toISOString())) {
    const extra = extraOf(row.extra);
    if (extra.event !== 'turn') continue;
    const listOf = (value: unknown) => (Array.isArray(value) ? value.map(objectOf) : []);
    const changed = listOf(extra.actions)
      .filter((one) => one.status === 'executed' && one.result === 'ok')
      .filter((one) => one.skill === 'intention.cancel' || (one.skill === 'intention.update' && textOf(one.state)))
      .flatMap((one) => textOf(one.intentionId) ?? []);
    const follows = listOf(extra.wakes)
      .filter((one) => one.kind === 'feedback')
      .flatMap((one) => textOf(one.turnId) ?? []);
    out.set(String(row.turn_id), { row: { ...row, extra }, changed, follows });
  }
  return out;
}

/**
 * What else the turn of `run` did that people see, counted by reaching skill as `<my_day>` counts it: the calls of its
 * journal rows between its start and its end, over `day_at`, and of its `inner` row.
 */
function actedOf(db: Db, run: Record<string, unknown>, note: TurnNote | undefined): Record<string, number> {
  const rows = db
    .prepare(
      `SELECT at, what, place_id, turn_id, extra FROM day
       WHERE at >= ? AND at <= ? AND what = 'action' AND turn_id = ? AND retired_at IS NULL`
    )
    .all(String(run.started_at), String(run.finished_at), String(run.id));
  const acted: Record<string, number> = {};
  for (const one of callsOfRows(db, note ? [...rows, note.row] : rows)) {
    const skill = reachingOf(one);
    if (skill !== null) acted[skill] = (acted[skill] ?? 0) + 1;
  }
  return acted;
}

/** The ended wake run `run` as a turn of an intention's record, its lines read over `sources_turn`. */
function pastRunOf(
  db: Db,
  run: Record<string, unknown>,
  { since, now, note }: { since: number; now: number; note: TurnNote | undefined }
): PastRun {
  const lines = sentLinesOf(db, String(run.id), since);
  const last = lines.at(-1);
  return {
    at: momentOf(run.started_at) ?? since,
    status: String(run.status),
    sent: lines.length,
    placeIds: [...new Set(lines.map((line) => line.placeId))],
    after: last
      ? followOf(db, {
          placeId: last.placeId,
          at: last.at,
          nativeIds: lines.filter((line) => line.placeId === last.placeId).map((line) => line.nativeId),
          now,
        })
      : null,
    acted: actedOf(db, run, note),
  };
}

/**
 * The turns since `since` that worked on each intention of `ids`, oldest first: the ended wake runs whose view carried
 * it (`inputs.intentions`), the inner turns whose call changed its state, and the feedback turns that follow one of
 * those, and those that follow them. The runs are read over `wake_runs_status` (`status`, `started_at`).
 */
function turnsSince(
  db: Db,
  { ids, since, now }: { ids: ReadonlyArray<string>; since: number; now: number }
): Map<string, Array<PastRun>> {
  const runs = db
    .prepare(
      `SELECT id, status, started_at, finished_at, inputs FROM wake_runs
       WHERE status IN ('succeeded', 'failed', 'interrupted') AND started_at >= ? ORDER BY started_at`
    )
    .all(new Date(since).toISOString());
  const notes = turnNotesSince(db, since);
  const followers = new Map<string, Array<string>>();
  for (const [turn, note] of notes)
    for (const followed of note.follows) followers.set(followed, [...(followers.get(followed) ?? []), turn]);
  const made = new Map<string, PastRun>();
  const out = new Map<string, Array<PastRun>>();
  for (const id of ids) {
    const turns = new Set(
      runs.filter((run) => carriedIntentions(run.inputs).includes(id)).map((run) => String(run.id))
    );
    for (const [turn, note] of notes) if (note.changed.includes(id)) turns.add(turn);
    for (const turn of turns) for (const follower of followers.get(turn) ?? []) turns.add(follower);
    const worked: Array<PastRun> = [];
    for (const run of runs) {
      const turn = String(run.id);
      if (!turns.has(turn)) continue;
      const pastRun = made.get(turn) ?? pastRunOf(db, run, { since, now, note: notes.get(turn) });
      made.set(turn, pastRun);
      worked.push(pastRun);
    }
    out.set(id, worked);
  }
  return out;
}

/**
 * The persona's lines and intentions near a purpose, at most `limit`: first the lines that hold one of the purpose's
 * `links`, at any cosine, then best first a line whose stored vector of `model` lies at `nearLine` or nearer to
 * `vector`, and an intention whose score in `intentionScores` lies at `nearIntention` or nearer. A line found both ways
 * stands once, first, with its cosine. A line comes with what followed it, an intention with the runs that carried it,
 * each with what followed what it sent, read up to `now`.
 */
export function pastActsOf(
  db: Db,
  input: {
    vector: ReadonlyArray<number>;
    model: string;
    intentionScores: ReadonlyMap<string, number>;
    nearIntention: number;
    nearLine: number;
    /** The links the purpose holds as written (src/memory/clamp.ts#linksOf), [] for none. */
    links: ReadonlyArray<string>;
    limit: number;
    now: number;
    /** `context.memory.openPrivate`: a line of the persona's in a direct chat keeps its text. */
    openPrivate?: boolean;
  }
): Array<PastAct> {
  const openPrivate = input.openPrivate === true;
  const intentions = [...input.intentionScores]
    .filter(([, score]) => score >= input.nearIntention)
    .flatMap(([id, score]) => {
      const stored = storedIntention(db, id);
      return stored === null ? [] : [{ stored, score }];
    });
  const byMeaning = nearLines(db, { ...input, minScore: input.nearLine, openPrivate });
  const scoreOf = new Map(byMeaning.map((line) => [line.id, line.score]));
  const byLink = (input.links.length > 0 ? linkedLines(db, { links: input.links, openPrivate }) : []).map((line) => {
    const score = scoreOf.get(line.id) ?? line.score;
    return { score, line: { ...line, score }, intention: null };
  });
  const linked = new Set(byLink.map(({ line }) => line.id));
  const near = [
    ...byLink,
    ...[
      ...byMeaning.filter((line) => !linked.has(line.id)).map((line) => ({ score: line.score, line, intention: null })),
      ...intentions.map((one) => ({ score: one.score, line: null, intention: one })),
    ].sort((a, b) => b.score - a.score),
  ].slice(0, input.limit);
  const nearIntentions = near.flatMap(({ intention }) => (intention ? [intention.stored] : []));
  const runs =
    nearIntentions.length > 0
      ? turnsSince(db, {
          ids: nearIntentions.map((one) => one.id),
          since: Math.min(...nearIntentions.map((one) => one.createdAt)),
          now: input.now,
        })
      : new Map<string, Array<PastRun>>();
  return near.map((one): PastAct => {
    if (one.line) {
      const { id, score, at, placeId, text } = one.line;
      return {
        kind: 'line',
        id,
        score,
        at,
        placeId,
        text,
        after: followOf(db, { ...one.line, nativeIds: [one.line.nativeId], now: input.now }),
      };
    }
    const { stored, score } = one.intention;
    return {
      kind: 'intention',
      id: stored.id,
      score,
      at: stored.createdAt,
      status: stored.status,
      purpose: stored.purpose,
      runs: runs.get(stored.id) ?? [],
    };
  });
}

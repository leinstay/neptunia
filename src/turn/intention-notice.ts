// The notice a heartbeat's `intention.set` reads before the intention is saved (docs/inner-life.md "Heartbeat"): the
// purpose is compared with what the persona already did, their own posted lines by their stored vectors and their
// intentions of the newest `OWN_INTENTIONS` by vectors made in the same embedding request as the purpose's, and the
// acts that lie near it come back as evidence (src/memory/db/past-acts.ts). A posted line that holds a link of the
// purpose's lies near at any cosine. `checkPurpose` finds them, `noticeText`
// words them from `labels.heartbeat.notice`. The skill calls of a turn (src/turn/skill-calls.ts) run both and keep the state of a turn's
// notices on its draft. Every vector a turn embedded is kept in its memo, so a changed purpose embeds itself alone.

import { fill, formatDay } from '../format.ts';
import { linksOf } from '../memory/clamp.ts';
import type { FirstLines, Follow, OwnIntention, PastAct, PastRun } from '../memory/db/past-acts.ts';
import { objOf } from '../tools/types.ts';
import type { Obj } from '../tools/types.ts';

/**
 * The cosine at or above which an intention of the persona counts as near the purpose, a start value to calibrate in
 * the simulator. On one deployment's sample of 24 intentions that replayed heartbeats proposed, every repeat had an intention
 * of the persona from 0.656 up, and no new intention had one that near.
 */
export const NEAR_INTENTION = 0.65;
/**
 * The cosine at or above which a line of the persona counts as near, a start value to calibrate as well. In the same sample their
 * lines reached 0.68 for new work in the same place, since a line's vector holds the lines around it.
 */
export const NEAR_LINE = 0.7;
/** How many of the persona's newest intentions a purpose is compared with: one embedding request carries them with the purpose. */
const OWN_INTENTIONS = 100;
/** The most acts one notice lists. */
const NOTICE_ITEMS = 5;
/** How long the check waits for its embedding request before the intention is saved without it. */
const EMBED_TIMEOUT_MS = 15_000;

/** What the check reads of memory (src/memory/db/frame-reads.ts). */
export type NoticeReads = {
  ownIntentions: (limit: number) => Array<OwnIntention>;
  pastActs: (input: {
    vector: ReadonlyArray<number>;
    model: string;
    intentionScores: ReadonlyMap<string, number>;
    nearIntention: number;
    nearLine: number;
    links: ReadonlyArray<string>;
    limit: number;
    now: number;
  }) => Array<PastAct>;
  firstLines: (input: { days: number; now: number }) => ReadonlyMap<string, FirstLines>;
};
/** One embedding request: a vector per text, in order. */
export type EmbedTexts = (texts: Array<string>) => Promise<ReadonlyArray<ArrayLike<number> | null | undefined>>;
/** The notices of one turn: the vectors it embedded, the acts it showed, and each notice's held call by its id. */
export type NoticeState = {
  memo: Map<string, ArrayLike<number> | null>;
  shown: Set<string>;
  held: Map<string, Obj>;
};
/** The times the persona wrote first in the direct chat an intention names, over the last `days` days. */
export type FirstAct = FirstLines & { kind: 'first'; id: string; days: number };
/** One item of a notice: an act near the purpose, or the times the persona wrote first in the direct chat it names. */
export type NoticeAct = PastAct | FirstAct;
/**
 * What a check found: items that no notice of the turn showed yet, none, or why it could not run with the items it
 * found without an embedding.
 */
export type Check =
  | { kind: 'near'; acts: Array<NoticeAct> }
  | { kind: 'clear' }
  | { kind: 'failed'; stage: 'model' | 'read' | 'embed'; reason: string; acts: Array<NoticeAct> };

/** A turn's notice state before its first check. */
export const noticeState = (): NoticeState => ({ memo: new Map(), shown: new Set(), held: new Map() });

const keyOf = (act: NoticeAct): string => `${act.kind}:${act.id}`;

/** The cosine of two vectors, 0 when either has no length. */
function cosineOf(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let at = 0; at < Math.min(a.length, b.length); at += 1) {
    dot += a[at] * b[at];
    na += a[at] * a[at];
    nb += b[at] * b[at];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

/** The code or message of a thrown value, for the warn line: never a text of the persona. */
const reasonOf = (error: unknown): string => {
  const code: unknown = error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
  return typeof code === 'string' && code !== '' ? code : error instanceof Error ? error.name : 'error';
};

/** `embed(texts)`, rejected with `timeout` after EMBED_TIMEOUT_MS. */
async function embedInTime(embed: EmbedTexts, texts: Array<string>) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error('embedding timed out'), { code: 'timeout' })),
      EMBED_TIMEOUT_MS
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([embed(texts), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The items of a notice, leaving out those a notice of this turn showed: first the times the persona wrote first in the
 * direct chat `placeId` names within `firstLineDays`, which needs no embedding, then the posted lines that hold a link
 * of `purpose`, then the acts near it, nearest first, at most NOTICE_ITEMS in all. The purpose and every intention of the window the memo lacks go in one embedding request.
 */
export async function checkPurpose({
  purpose,
  placeId,
  firstLineDays,
  embed,
  reads,
  model,
  state,
  now,
}: {
  purpose: string;
  /** The place the intention begins in, null for none. */
  placeId: string | null;
  firstLineDays: number;
  embed: EmbedTexts;
  reads: NoticeReads;
  model: string | null;
  state: NoticeState;
  /** The turn's clock: what followed a line in a direct chat counts up to it. */
  now: number;
}): Promise<Check> {
  let first: Array<NoticeAct> = [];
  let own: Array<OwnIntention>;
  try {
    const written = placeId === null ? undefined : reads.firstLines({ days: firstLineDays, now }).get(placeId);
    if (placeId !== null && written !== undefined)
      first = [{ ...written, kind: 'first', id: placeId, days: firstLineDays }];
    first = first.filter((act) => !state.shown.has(keyOf(act)));
    own = reads.ownIntentions(OWN_INTENTIONS);
  } catch (error) {
    return { kind: 'failed', stage: 'read', reason: reasonOf(error), acts: first };
  }
  if (model === null) return { kind: 'failed', stage: 'model', reason: 'no-embedding-model', acts: first };
  const missing = [...new Set([purpose, ...own.map((one) => one.purpose)])].filter((text) => !state.memo.has(text));
  if (missing.length > 0) {
    try {
      const vectors = await embedInTime(embed, missing);
      for (const [index, text] of missing.entries()) {
        const vector = vectors[index];
        state.memo.set(text, vector && vector.length > 0 ? vector : null);
      }
    } catch (error) {
      return { kind: 'failed', stage: 'embed', reason: reasonOf(error), acts: first };
    }
  }
  const query = state.memo.get(purpose) ?? null;
  if (query === null) return { kind: 'failed', stage: 'embed', reason: 'no-vector', acts: first };
  const intentionScores = new Map(
    own.flatMap((one) => {
      const vector = state.memo.get(one.purpose) ?? null;
      return vector === null ? [] : [[one.id, cosineOf(query, vector)] as const];
    })
  );
  let acts: Array<PastAct>;
  try {
    acts = reads.pastActs({
      vector: Array.from(query),
      model,
      intentionScores,
      nearIntention: NEAR_INTENTION,
      nearLine: NEAR_LINE,
      links: linksOf(purpose),
      limit: NOTICE_ITEMS + state.shown.size,
      now,
    });
  } catch (error) {
    return { kind: 'failed', stage: 'read', reason: reasonOf(error), acts: first };
  }
  const fresh = [...first, ...acts.filter((act) => !state.shown.has(keyOf(act)))].slice(0, NOTICE_ITEMS);
  return fresh.length > 0 ? { kind: 'near', acts: fresh } : { kind: 'clear' };
}

/** The acts as shown: a later check of the same turn leaves them out. */
export function noteShown(state: NoticeState, acts: ReadonlyArray<NoticeAct>): void {
  for (const act of acts) state.shown.add(keyOf(act));
}

/** A label of `labels.heartbeat.notice`, '' when it is missing. */
const word = (words: Obj, key: string): string => (typeof words[key] === 'string' ? words[key] : '');

/**
 * How the notice names places, people and lines: a place as the request names it, a person by a handle it holds or not
 * at all, a line's identity in a stored purpose or line as the request reads it back (src/turn/request/refs.ts).
 */
type Names = {
  placeName: (id: string) => string;
  personName: (id: string) => string | null;
  resolveRef: (text: string) => string;
};

/**
 * What followed lines of the persona. A group chat says first who answered (`answers` with the people the request
 * names, or `answersUnnamed`, or `noAnswer`), then the lines of the day after (`dayLines`, or `dayQuiet`). A direct
 * chat, whose partner is plain from the place, says `followedDirect` with the counts while anything followed, else
 * `noReplyDirect`.
 */
function followText(after: Follow, words: Obj, { personName }: Names): string {
  if (after.direct) {
    if (after.lines === 0 && after.answers === 0) return word(words, 'noReplyDirect');
    return fill(word(words, 'followedDirect'), { lines: after.lines, people: after.people, answers: after.answers });
  }
  const names = after.answeredBy.map(personName).filter((name): name is string => name !== null);
  const answered =
    after.answers === 0
      ? word(words, 'noAnswer')
      : names.length > 0
        ? fill(word(words, 'answers'), { answers: after.answers, names: names.join(', ') })
        : fill(word(words, 'answersUnnamed'), { answers: after.answers });
  const day = after.lines > 0 ? fill(word(words, 'dayLines'), { lines: after.lines }) : word(words, 'dayQuiet');
  return `${answered}; ${day}`;
}

/** An intention's states that are still open: one with no run is not carried out yet. */
const OPEN_STATES: ReadonlyArray<string> = ['pending', 'waiting'];

/**
 * The times the persona wrote first in a direct chat as `firstLines` with its place, count and day, then
 * `firstLinesSince` with the lines of theirs after the last one or `firstLinesNone`.
 */
function firstLine(act: FirstAct, words: Obj, { timezone, names }: { timezone: string; names: Names }): string {
  const written = fill(word(words, 'firstLines'), {
    place: names.placeName(act.id),
    days: act.days,
    count: act.count,
    date: formatDay(act.lastAt, timezone),
  });
  const after =
    act.after > 0 ? fill(word(words, 'firstLinesSince'), { lines: act.after }) : word(words, 'firstLinesNone');
  return `${written}; ${after}`;
}

/** One item as its line of the notice. */
function actLine(act: NoticeAct, words: Obj, { timezone, names }: { timezone: string; names: Names }) {
  if (act.kind === 'first') return firstLine(act, words, { timezone, names });
  const { placeName } = names;
  const date = formatDay(act.at, timezone);
  if (act.kind === 'line') {
    const place = placeName(act.placeId);
    const said =
      act.text === null
        ? fill(word(words, 'linePrivate'), { date, place })
        : fill(word(words, 'line'), { date, place, text: names.resolveRef(act.text) });
    return `${said}; ${followText(act.after, words, names)}`;
  }
  const states = objOf(words.states);
  const state = typeof states[act.status] === 'string' ? states[act.status] : act.status;
  // Runs that read alike are one clause with how many turns they were, in the order of the first of them.
  const alike = new Map<string, { run: PastRun; count: number }>();
  for (const run of act.runs) {
    const key = JSON.stringify([formatDay(run.at, timezone), run.sent, run.placeIds, run.after, run.acted]);
    const seen = alike.get(key);
    if (seen) seen.count += 1;
    else alike.set(key, { run, count: 1 });
  }
  const runs = [...alike.values()].map(({ run, count }) => {
    const many = count > 1;
    const day = formatDay(run.at, timezone);
    const acted = actedText(run.acted, words);
    if (run.after === null && acted === '')
      return fill(word(words, many ? 'runsSilent' : 'runSilent'), { date: day, count });
    if (run.after === null) return fill(word(words, many ? 'runsActed' : 'runActed'), { date: day, count, acted });
    const sent = fill(word(words, many ? 'runs' : 'run'), {
      date: day,
      count,
      sent: run.sent,
      places: run.placeIds.map(placeName).join(', '),
    });
    const also = acted === '' ? '' : fill(word(words, 'actedTail'), { acted });
    return `${sent}${also}; ${followText(run.after, words, names)}`;
  });
  const intention = fill(word(words, 'intention'), { date, state, purpose: names.resolveRef(act.purpose) });
  // A closed intention no run names is older than the record of runs, or ended without one: the record says no more.
  const none = word(words, OPEN_STATES.includes(act.status) ? 'notRun' : 'noRunRecorded');
  // A done intention whose turns show no act was carried out in a way the record does not tie to it, such as a line
  // whose turn holds no tie to the intention: its turns read as unknown, never as turns that sent nothing.
  const unknown =
    act.status === 'done' &&
    act.runs.length > 0 &&
    act.runs.every((run) => run.sent === 0 && Object.keys(run.acted).length === 0);
  return [intention, ...(unknown ? [word(words, 'doneUnknown')] : runs.length > 0 ? runs : [none])].join('; ');
}

/** What a turn did that people see besides its lines, from `acts` and `actsMany` by skill; '' for nothing. */
function actedText(acted: Readonly<Record<string, number>>, words: Obj): string {
  const one = objOf(words.acts);
  const many = objOf(words.actsMany);
  return Object.entries(acted)
    .map(([skill, count]) => {
      const text = (count === 1 ? one : many)[skill];
      return typeof text === 'string' ? fill(text, { count }) : skill;
    })
    .join(', ');
}

/**
 * The notice of `acts`: the lead with its id, one line per act and the ways on, from `labels.heartbeat.notice`
 * (`lead`, `line`, `linePrivate`, `answers`, `answersUnnamed`, `noAnswer`, `dayLines`, `dayQuiet`, `followedDirect`,
 * `noReplyDirect`, `firstLines`, `firstLinesSince`, `firstLinesNone`, `intention`, `states`, `run`, `runs`, `runSilent`,
 * `runsSilent`, `runActed`, `runsActed`, `actedTail`, `acts`, `actsMany`, `notRun`, `noRunRecorded`, `doneUnknown`,
 * `ways`).
 */
export function noticeText(
  acts: ReadonlyArray<NoticeAct>,
  {
    id,
    labels,
    timezone,
    placeName,
    personName,
    resolveRef,
  }: {
    id: string;
    labels: unknown;
    timezone: string;
  } & Names
): string {
  const words = objOf(objOf(labels).heartbeat).notice;
  const table = objOf(words);
  return [
    fill(word(table, 'lead'), { id }),
    ...acts.map((act) => `- ${actLine(act, table, { timezone, names: { placeName, personName, resolveRef } })}`),
    fill(word(table, 'ways'), { id }),
  ].join('\n');
}

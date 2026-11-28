// What a turn notes about itself as it runs: the facts kept for the persona's next request, the outside text an attempt
// has seen and where their lines came from, the trigger marks on their own lines and their call marks (seeded from the journal at start), their previous think per place, and the
// journal's and the record's lines (the request dumps, the turn records, the `said` lines, the operations).
// createTurnRunner (src/behavior/turn.js) builds it once per runner with createJournalNotes over the runner's state;
// the attempt, the calls, the act and the pulls call its functions.

import { opensPrivate } from '../memory/open-private.ts';
import type { Chat } from '../protocol/events.ts';
import type { FactInput, FactsApi, Fact } from '../behavior/inner.ts';
import { placeKey } from '../behavior/previous-think.ts';
import { callMarksFor, withPostedFrom, withTriggers } from '../format.ts';
import type { CallMark as ChatCallMark } from '../behavior/lines.ts';
import { log } from '../log.ts';
import { toRecordLine } from '../memory/record.ts';
import { outcomeDetail } from '../tools/executors.ts';
import { CALL_MARKS_MAX, POSTED_FROM_MAX, TRIGGER_LINKS_MAX } from './calls.ts';
import { FAILED_TURN_KEEP_MS, NO_OP, journalTurnRecord } from './journal.ts';
import type { JournalDraft, JournalOp } from './journal.ts';
import type { Handles } from './handles.ts';
import { inRoot } from './routing.ts';
import type { Snapshot } from '../behavior/snapshot.ts';

/** The config keys the notes read, at the moment of use. */
export type NotesConfig = Record<string, unknown>;

// Production values, config cut of 2026-10-31.
/** The failed turns told per chat, the newest. */
const FAILED_TURNS_KEPT = 3;
/** How old the persona's previous think may be, in minutes, to be carried into a new turn. */
const PREVIOUS_THINK_MINUTES = 30;

/** `context.away.minMinutes` of a live config: the shortest off period listed, 0 (every period) when unset or not a number. */
function awayMinMinutes(config: NotesConfig): number {
  const context = config.context as { away?: { minMinutes?: unknown } } | null | undefined;
  const value = context?.away?.minMinutes;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The journal (src/memory/journal.ts#createJournal) as far as the notes use it. */
export type NotesJournal = {
  turn: (placeId: string, record: Record<string, unknown>) => unknown;
  op?: (placeId: string | undefined, fields: Record<string, unknown>) => JournalOp;
};

/** The persona's record (src/memory/record.ts#createRecord) as far as `said` lines use it. */
export type NotesRecord = {
  append: (placeId: string, lines: Array<object>) => unknown;
};

/** What the previous think store (src/behavior/previous-think.ts#createThinkStore) answers: thinks oldest first. */
type ThinkPick = {
  thinks: Array<{ think: string; turnId: unknown; ageMs: number }>;
  why?: string;
  turnId?: unknown;
};

/** The previous think a new turn carries: the newest, with the older ones before it, oldest first. */
type EarlierThink = {
  text: string;
  ageMs: number;
  earlier: Array<{ text: string; ageMs: number }>;
};

/** `context.previousThinks` of a live config: how many thinks a new turn carries, 1 when unset or not a positive integer. */
function previousThinksOf(config: NotesConfig): number {
  const context = config.context as { previousThinks?: unknown } | null | undefined;
  const value = context?.previousThinks;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 1;
}

/** The persona's previous think per place (src/behavior/previous-think.js#createThinkStore). */
export type ThinkStore = {
  record: (entry: {
    turnId: string | null;
    at: number;
    think: unknown;
    failed: boolean;
    isDm: boolean;
    inner: boolean;
    ran: string;
    delivered: Array<string>;
  }) => void;
  select: (place: string, at: { now: number; minutes: number; isDm: boolean; count: number }) => ThinkPick;
};

/** A skill call of the persona as the notes remember it (src/format.ts#callMarksFor reads it). */
export type CallMark = object;

/** The ids an attempt is known by: the journal's, or the turn key of one that is not journalled. */
type TurnIds = {
  started?: { turnId: string; attemptId: string; placeId: string } | null;
  turnKey?: { turnId?: string | null } | null;
};

/** What an attempt's draft holds that the notes read and write. */
export type NotesDraft = TurnIds & {
  privateAccountId?: string | null;
  inner?: { wake?: { chainId?: string | null } | null } | null;
  /** The chat as the interface described it when the attempt began. */
  info?: NotesChannel | null;
  deliveredIn?: Iterable<string> | null;
  finalThink?: unknown;
  actions?: Array<unknown>;
  /** The turn's handle registry (src/turn/handles.ts): the stored words keep a `#n` as the line's identity. */
  handles?: Handles | null;
};

/** A channel the notes name, as the interface described it: its id, and whether it is in a root (`rootId`). */
type NotesChannel = Pick<Chat, 'id' | 'rootId'>;

/** One of the persona's posted messages as a `said` line takes it. */
type SaidArgs = {
  placeId: string;
  channel: NotesChannel & { partnerId?: string | null };
  dmChat: boolean;
  trigger?: { authorId?: string | null } | null;
  draft?: (NotesDraft & { started?: { turnId: string } | null }) | null;
  op?: { opId?: string | null } | null;
  posted?: { id?: unknown; createdTimestamp?: unknown } | null;
  text: unknown;
  replyId?: string | null;
  repliedAuthorId?: string | null;
  accountIds: unknown;
  /** What the persona voiced, when the post is a voice message. */
  voiced?: string;
  /** The kind of the one item a post of the persona with no words carries: their picture. A voice message names `voiced` instead. */
  item?: 'image';
  /** The marks of what the persona made: whether they are in it, and the account ids of the other members it shows. */
  marks?: { self: boolean; accounts: ReadonlyArray<string> };
};

/** The fields of a `said` line that carries what the persona made: their voice message or picture, and its marks. */
function madeFields({ voiced, item, marks }: Pick<SaidArgs, 'voiced' | 'item' | 'marks'>): object {
  const kind = voiced ? 'voice' : (item ?? null);
  return {
    ...(kind ? { attachments: [{ kind }] } : {}),
    ...(voiced ? { voiced } : {}),
    ...(marks ? { marks } : {}),
  };
}

/** What createJournalNotes reads: the dependencies and the runner's state the notes keep. */
export type JournalNotesContext = {
  hot: { readonly config: NotesConfig };
  clock: () => number;
  /** The ids the runner hands out (a replay's counter, else random UUIDs): the record lines take theirs from it. */
  newId: () => string;
  journal: NotesJournal | null;
  record: NotesRecord | null;
  iface: unknown;
  /** The facts store of the moment: the inner life's when it is on, else the runner's own. */
  facts: () => FactsApi;
  triggerLinks: Map<string, string>;
  callMarks: Array<CallMark>;
  postedFromLinks: Map<string, string>;
  thinks: ThinkStore;
  readOffPeriods: (placeId: string, options?: { windowHours?: number; minMinutes?: number }) => Promise<unknown>;
  /**
   * How the send a wake turn held under `key` ended when it did not go out (its delivery `failed` or `unknown`, with the
   * code its receipt keeps), else null: sent, not sent yet, or no delivery to read.
   */
  heldOutcome: (key: string) => { status: 'failed' | 'unknown'; code: string | null } | null;
  liveChannelName: (
    channel: NotesChannel | null | undefined,
    snapshot?: Snapshot | null
  ) => (placeId: string) => string | null;
};

type FactScopeOf = { placeId: string | null; dmChat?: boolean };

export type JournalNotes = {
  factsOfKind: (scope: FactScopeOf, kind: string, at: number) => Array<Fact>;
  keepFact: (scope: FactScopeOf, kind: string, payload: Record<string, unknown>, at: number) => void;
  noteTrigger: (postedId: unknown, triggerId: unknown) => void;
  linkTriggers: (lines: Array<object>) => Array<object>;
  earlierThinkFor: (args: {
    channel: NotesChannel;
    isDm: boolean;
    draft: NotesDraft;
    mode: string | null | undefined;
  }) => EarlierThink | null;
  recordTurnThink: (
    args: { inner?: unknown; [key: string]: unknown },
    draft: NotesDraft,
    result: { outcome?: string } | null | undefined
  ) => void;
  noteCall: (mark: CallMark) => void;
  notePostedFrom: (postedId: unknown, originId: unknown) => void;
  seedTriggerLinks: (pairs: unknown) => void;
  seedCallMarks: (marks: { calls?: unknown; postedFrom?: unknown } | null | undefined) => void;
  linkCalls: (
    lines: Array<object>,
    options: { channel: NotesChannel; snapshot?: Snapshot | null; placeId: string | null }
  ) => Array<object>;
  callMarksOf: (options: { channel: NotesChannel; snapshot?: Snapshot | null; extra?: unknown }) => Array<ChatCallMark>;
  journalOn: () => boolean;
  offPeriodsFor: (placeId: string) => Promise<unknown>;
  writeTurnRecords: (
    attempts: Iterable<{ draft: JournalDraft; result: Parameters<typeof journalTurnRecord>[1] }>
  ) => Promise<void>;
  recordSaid: (args: SaidArgs) => void;
  journalOp: (
    draft: (NotesDraft & { started?: { turnId: string; placeId: string } | null }) | null | undefined,
    name: string,
    by: string,
    fields?: Record<string, unknown>
  ) => JournalOp | Readonly<JournalOp>;
};

/** The `code` of a thrown value, when it has one. */
function codeOf(error: unknown): unknown {
  // A thrown value is anything; its code is read when it has one, as a Node error does.
  return (error as { code?: unknown } | null)?.code ?? null;
}

/** The turn's final think as the store of previous thinks keeps it: each `#n` as its line's identity; null for none. */
function thinkToKeep(draft: NotesDraft): string | null {
  const { finalThink, handles } = draft;
  if (typeof finalThink !== 'string') return null;
  return handles ? handles.canonical(finalThink, { count: false }) : finalThink;
}

/** `value` with every string inside it passed through `canonical`, the same shape otherwise. */
function canonicalFields<T>(value: T, canonical: (text: string) => string): T {
  if (typeof value === 'string') return canonical(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => canonicalFields(item, canonical)) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, canonicalFields(item, canonical)])
    ) as T;
  return value;
}

// health: allow function-length until 2027-04-01 -- the notes share the runner state of src/behavior/turn.js, moved whole in stage 5b
export function createJournalNotes(ctx: JournalNotesContext): JournalNotes {
  const {
    clock,
    newId,
    journal,
    record,
    facts,
    triggerLinks,
    callMarks,
    postedFromLinks,
    thinks,
    readOffPeriods,
    heldOutcome,
    liveChannelName,
  } = ctx;

  /** The facts of `kind` of the chat `scope` still in their window, oldest first. */
  function factsOfKind(scope: FactScopeOf, kind: string, at: number): Array<Fact> {
    return facts()
      .pending(scope)
      .filter((fact) => fact.kind === kind && fact.placeId === scope.placeId && at - fact.at < FAILED_TURN_KEEP_MS);
  }
  /** A fact of `kind` kept (at most `FAILED_TURNS_KEPT` of the kind per chat, the newest; one per message). */
  function keepFact(scope: FactScopeOf, kind: string, payload: Record<string, unknown>, at: number): void {
    const kept = FAILED_TURNS_KEPT;
    if (kept <= 0) return;
    const store = facts();
    if (payload.messageId)
      store.markTold(
        factsOfKind(scope, kind, at)
          .filter((fact) => fact.messageId === payload.messageId)
          .map((fact) => fact.id)
      );
    const fact: FactInput = { kind, ...scope, at, ...payload };
    store.add(fact);
    const live = factsOfKind(scope, kind, at);
    const over = live.slice(0, Math.max(0, live.length - kept)).map((fact) => fact.id);
    if (over.length > 0) store.markTold(over);
  }

  /** Remember that `postedId` was posted by the turn `triggerId` started (a newer link wins). */
  function noteTrigger(postedId: unknown, triggerId: unknown): void {
    if (
      typeof postedId !== 'string' ||
      !postedId ||
      typeof triggerId !== 'string' ||
      !triggerId ||
      postedId === triggerId
    )
      return;
    triggerLinks.delete(postedId);
    triggerLinks.set(postedId, triggerId);
    // Past its cap the map has a first key.
    while (triggerLinks.size > TRIGGER_LINKS_MAX) triggerLinks.delete(triggerLinks.keys().next().value!);
  }

  /**
   * `lines` with the persona's own lines carrying the message that started their turn
   * (src/format.js#withTriggers), so every transcript built from them names it;
   * `lines` as they are with features.triggerMarkers off (a missing key counts as on, read now).
   */
  function linkTriggers(lines: Array<object>): Array<object> {
    return withTriggers(lines, triggerLinks);
  }

  /** The key of the place a channel is (interface + chat). */
  function placeOf(channel: NotesChannel): string {
    return placeKey({ chatId: channel.id });
  }

  /**
   * The thinks a NEW turn's first request carries (an inner turn imports none), up to `context.previousThinks`, chosen
   * once, logged `turn: previous think` with the source of the newest (turn id, age) and the count carried,
   * or why there is none. Null when nothing is carried.
   */
  function earlierThinkFor({
    channel,
    isDm,
    draft,
    mode,
  }: {
    channel: NotesChannel;
    isDm: boolean;
    draft: NotesDraft;
    mode: string | null | undefined;
  }): EarlierThink | null {
    if (draft.inner || mode === 'diary') return null;
    const picked = thinks.select(placeOf(channel), {
      now: clock(),
      minutes: PREVIOUS_THINK_MINUTES,
      // `context.memory.openPrivate` carries a direct chat's think into any chat, as a direct chat carries it.
      isDm: isDm || opensPrivate(ctx.hot.config),
      count: previousThinksOf(ctx.hot.config),
    });
    const newest = picked.thinks.at(-1);
    if (!newest) {
      log.info('turn: previous think', {
        channel: channel.id,
        none: picked.why,
        ...(picked.turnId ? { source: picked.turnId } : {}),
      });
      return null;
    }
    log.info('turn: previous think', {
      channel: channel.id,
      source: newest.turnId,
      ageSeconds: Math.round(newest.ageMs / 1000),
      count: picked.thinks.length,
    });
    const earlier = picked.thinks.slice(0, -1).map(({ think, ageMs }) => ({ text: think, ageMs }));
    return { text: newest.think, ageMs: newest.ageMs, earlier };
  }

  /**
   * The turn ended: its final think goes to the places it ran in and delivered to (previous-think.js#record). A `#n` in
   * it is kept as the line's identity, so the next request renders the number its own `<chat>` gives that line, or no
   * number when the chat does not show it. The journal's copy of the think counts the cut numbers. Never throws.
   */
  function recordTurnThink(
    args: { inner?: unknown; [key: string]: unknown },
    draft: NotesDraft,
    result: { outcome?: string } | null | undefined
  ): void {
    try {
      const channel = draft.info;
      const outcome = result?.outcome ?? 'error';
      if (!channel) return;
      const failed = outcome === 'error' || outcome === 'refused';
      if (!failed && outcome !== 'spoke' && outcome !== 'skip') return;
      const delivered = [...(draft.deliveredIn ?? [])].map((id) => placeKey({ chatId: id }));
      thinks.record({
        turnId: draft.started?.turnId ?? draft.turnKey?.turnId ?? null,
        at: clock(),
        think: thinkToKeep(draft),
        failed,
        isDm: !inRoot(channel),
        inner: Boolean(args.inner),
        ran: placeOf(channel),
        delivered,
      });
    } catch (err) {
      log.warn('turn: previous think not kept', { error: err });
    }
  }

  /** Remember one skill call of the persona (src/format.ts#callMarksFor reads it). */
  function noteCall(mark: CallMark): void {
    callMarks.push(mark);
    if (callMarks.length > CALL_MARKS_MAX) callMarks.splice(0, callMarks.length - CALL_MARKS_MAX);
  }

  /** Remember that `postedId` was posted by a turn of channel `originId` (a newer link wins). */
  function notePostedFrom(postedId: unknown, originId: unknown): void {
    if (typeof postedId !== 'string' || !postedId || typeof originId !== 'string' || !originId) return;
    postedFromLinks.delete(postedId);
    postedFromLinks.set(postedId, originId);
    // Past its cap the map has a first key.
    while (postedFromLinks.size > POSTED_FROM_MAX) postedFromLinks.delete(postedFromLinks.keys().next().value!);
  }

  /**
   * `lines` with the persona's lines posted from another place's turn marked with that place's name (src/format.ts#withPostedFrom),
   * the names read live from the place of `channel` (the turn's). `placeId` is the turn's place, kept for the callers'
   * shape. `lines` as they are when nothing was posted from elsewhere.
   */
  function linkCalls(
    lines: Array<object>,
    { channel, snapshot = null }: { channel: NotesChannel; snapshot?: Snapshot | null; placeId: string | null }
  ): Array<object> {
    if (postedFromLinks.size === 0) return lines;
    return withPostedFrom(lines as Array<Record<string, unknown>>, postedFromLinks, liveChannelName(channel, snapshot));
  }

  /**
   * A mark of a call whose send a wake turn held (`held`, the delivery's key) as its delivery ended: a send that did not
   * go out reads as failed or unknown with its code, never as the `ok` of the hold.
   */
  function settledMark(mark: CallMark): CallMark {
    const key: unknown = Reflect.get(mark, 'held');
    const outcome = typeof key === 'string' && key ? heldOutcome(key) : null;
    if (outcome === null) return mark;
    return { ...mark, status: outcome.status, detail: outcomeDetail(outcome) };
  }

  /**
   * The persona's remembered skill calls as the call marks of `<chat>` (src/format.ts#callMarksFor), with `extra` (a
   * shadow inner turn's marks of this turn only) after them, each held send's as its delivery ended (settledMark), the
   * place names read live from the place of `channel`. src/turn/history.ts#orderedHistory puts them among the lines of
   * their place.
   */
  function callMarksOf({
    channel,
    snapshot = null,
    extra = null,
  }: {
    channel: NotesChannel;
    snapshot?: Snapshot | null;
    extra?: unknown;
  }): Array<ChatCallMark> {
    const turnMarks: Array<CallMark> = Array.isArray(extra) ? (extra as Array<CallMark>) : [];
    const calls = turnMarks.length > 0 ? [...callMarks, ...turnMarks] : callMarks;
    if (calls.length === 0) return [];
    return callMarksFor(calls.map(settledMark) as Array<Record<string, unknown>>, liveChannelName(channel, snapshot));
  }

  /** Whether the journal is written now: one injected and features.journal exactly true (read now). */
  function journalOn(): boolean {
    return Boolean(journal);
  }

  /**
   * The off periods `<now>` shows (src/memory/journal.ts#offPeriods): read only with the journal
   * on and features.offPeriods on (a missing key counts as on), over the last
   * `DEFAULT_OFF_WINDOW_HOURS` hours of src/memory/journal.ts, leaving out the periods shorter than
   * `context.away.minMinutes`, all read now; null otherwise. Never throws.
   */
  async function offPeriodsFor(placeId: string): Promise<unknown> {
    if (!journalOn()) return null;
    return readOffPeriods(placeId, { minMinutes: awayMinMinutes(ctx.hot.config) });
  }

  /** The turn records of runTurn's attempts, in order; a failed append is the journal's to log. */
  async function writeTurnRecords(
    attempts: Iterable<{ draft: JournalDraft; result: Parameters<typeof journalTurnRecord>[1] }>
  ): Promise<void> {
    for (const { draft, result } of attempts) {
      // writeTurnRecords runs only for a runner whose journal is on (runTurn checks journalOn first).
      await journal!.turn(draft.started.placeId, journalTurnRecord(draft, result));
      const cut = draft.handles?.cut() ?? 0;
      if (cut > 0) log.info('turn: references cut', { turnId: draft.started.turnId, count: cut });
    }
  }

  /**
   * The persona's posted message `posted` as a `said` line of the record: `text` as they wrote
   * it, the message it replies to and that message's author, the members it mentions, the
   * turn's id and the post operation's (null when the journal does not follow the attempt). A
   * private chat's line goes to its partner's private record, and nowhere without a known
   * partner. Off unless a record is injected and features.record is exactly true (read now).
   * Not awaited; a refused append is logged as `turn: record failed` (counts only).
   */
  function recordSaid({
    placeId,
    channel,
    dmChat,
    trigger,
    draft,
    op,
    posted,
    text,
    replyId,
    repliedAuthorId,
    accountIds,
    voiced,
    item,
    marks,
  }: SaidArgs): void {
    if (!record) return;
    if (typeof posted?.id !== 'string' || !posted.id) return;
    const privateAccountId = dmChat
      ? (draft?.privateAccountId ?? trigger?.authorId ?? channel.partnerId ?? null)
      : null;
    if (dmChat && !privateAccountId) return;
    // A `#n` in the persona's words is stored as the identity of the line it named (src/turn/handles.ts).
    const handles = draft?.handles;
    const line = toRecordLine(
      {
        id: posted.id,
        placeId: channel.id,
        content: typeof text === 'string' && handles ? handles.canonical(text) : text,
        ts: Number.isFinite(posted.createdTimestamp) ? posted.createdTimestamp : clock(),
        replyToId: replyId ?? null,
        replyToAuthorId: repliedAuthorId ?? null,
        mentionedAccountIds: accountIds,
        ...madeFields({ voiced, item, marks }),
      },
      { kind: 'said', now: clock, uuid: newId, turnId: draft?.started?.turnId ?? null, opId: op?.opId ?? null }
    );
    const failed = (err: unknown): void =>
      log.warn('turn: record failed', { channel: channel.id, lines: 1, code: codeOf(err) });
    try {
      Promise.resolve(record.append(placeId, [line])).catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  /**
   * One side effect of the attempt `draft` as a journal operation (src/memory/journal.ts#op):
   * `name`, `by` (`persona`: the persona's output asked for it; `engine`: preparation the engine runs on
   * its own) and `fields` (`input`, `intent`, `participants`, `sourceMessageIds`, `dryRun`).
   * NO_OP when the attempt is not journalled. Its opId joins the turn record's `actions` once
   * its `started` line is written.
   */
  function journalOp(
    draft: (NotesDraft & { started?: { turnId: string; placeId: string } | null }) | null | undefined,
    name: string,
    by: string,
    fields: Record<string, unknown> = {}
  ): JournalOp | Readonly<JournalOp> {
    if (!draft?.started || typeof journal?.op !== 'function') return NO_OP;
    // A skill action's arguments keep a `#n` as the identity of the line it named (src/turn/handles.ts).
    const handles = draft.handles;
    const stored = name === 'skill' && handles ? canonicalFields(fields, (text) => handles.canonical(text)) : fields;
    const handle = journal.op(draft.started.placeId, {
      turnId: draft.started.turnId,
      name,
      by,
      placeId: draft.info?.id,
      privateAccountId: draft.privateAccountId,
      ...stored,
    });
    const actions = (draft.actions ??= []);
    const note = (): void => {
      if (!actions.includes(handle.opId)) actions.push(handle.opId);
    };
    return {
      ...handle,
      proposed: (extra: unknown) => {
        note();
        return handle.proposed(extra);
      },
      started: (extra: unknown) => {
        note();
        return handle.started(extra);
      },
    };
  }

  /**
   * Remember which message started the turn that posted each message of `pairs`
   * (`[postedId, triggerId]`, oldest first: src/memory/journal.ts#triggerLinks at start), so
   * the persona's lines posted before a restart name their trigger too. A malformed pair is skipped; a
   * link noted since is kept over a seeded one.
   */
  function seedTriggerLinks(pairs: unknown): void {
    for (const pair of isList(pairs) ? pairs : []) {
      // A Map answers false for a key of another type.
      if (!isList(pair) || triggerLinks.has(pair[0] as string)) continue;
      noteTrigger(pair[0], pair[1]);
    }
  }

  /**
   * Remember the persona's skill calls from before a restart (src/memory/journal.ts#callMarks at
   * start: `calls` oldest first, `postedFrom` pairs), so their lines keep showing them -- a call
   * that did not work with why (its `code` and `reason` through outcomeDetail). They go
   * before the calls noted since; a post noted since keeps its channel.
   */
  function seedCallMarks(marks: { calls?: unknown; postedFrom?: unknown } | null | undefined): void {
    // A call that did not work keeps why (its journaled code and reason, outcomeDetail).
    const seeded = (isList(marks?.calls) ? marks.calls : [])
      .filter((mark): mark is Record<string, unknown> => Boolean(mark) && typeof mark === 'object')
      // outcomeDetail reads each field of a journaled mark by its type.
      .map((mark) =>
        mark.detail ? mark : { ...mark, detail: outcomeDetail(mark as Parameters<typeof outcomeDetail>[0]) }
      );
    callMarks.unshift(...seeded.slice(-CALL_MARKS_MAX));
    if (callMarks.length > CALL_MARKS_MAX) callMarks.splice(0, callMarks.length - CALL_MARKS_MAX);
    for (const pair of isList(marks?.postedFrom) ? marks.postedFrom : []) {
      // A Map answers false for a key of another type.
      if (!isList(pair) || postedFromLinks.has(pair[0] as string)) continue;
      notePostedFrom(pair[0], pair[1]);
    }
  }

  return {
    factsOfKind,
    keepFact,
    noteTrigger,
    linkTriggers,
    earlierThinkFor,
    recordTurnThink,
    noteCall,
    notePostedFrom,
    seedTriggerLinks,
    seedCallMarks,
    linkCalls,
    callMarksOf,
    journalOn,
    offPeriodsFor,
    writeTurnRecords,
    recordSaid,
    journalOp,
  };
}

/** Whether a value is a list. */
function isList(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

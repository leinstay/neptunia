// The types of the signatures in ./turn.ts: the inputs and results that are too long to read inline.

import type { EmbedTexts } from '../turn/intention-notice.ts';
import type { KeepLines } from '../pipeline/keep-lines.ts';
import type { Track } from '../loop-watch.ts';
import type { Summarize } from './summarize.ts';
import type { Untyped } from '../tools/types.ts';
import type { ActiveSkill } from '../skills/index-block.ts';
import type { createEmojiIndex } from './emoji-index.ts';
import type { scheduleTimer } from '../turn/timers.ts';
import type { Reads } from '../interface/reads.ts';
import type { TurnEnd, TurnParams } from '../turn/outcome.ts';
import type { Draft } from '../turn/draft.ts';
import type { Attention, Lane } from '../turn/triggers.ts';
import type { FactsApi } from './inner.ts';
import type { ReportedTurn } from './turn.ts';
import type { DescribePicture } from '../turn/draw-gif.ts';
import type { PersonLinks } from '../interface/person-link.ts';
import type { DiaryCalls } from './diary-calls.ts';

export type CreateTurnRunnerInput = {
  /** The event loop watch's `track` (src/loop-watch.ts); the stages of the request phase are named operations. */
  track?: Track;
  /** The signal of a turn the owner can cancel, by the message that started it (src/interface/chat-turns.ts). */
  cancelOf?: (triggerId: string | null) => AbortSignal | null;
  /** What a turn's tools do, for the owner's chat, by the message that started it. */
  noteProgress?: (triggerId: string | null, step: { name: string; detail: string }) => void;
  // The live config and prompts; a test hands in a stand-in that holds what it reads.
  hot: { config: Untyped; prompts: Untyped };
  store: Untyped;
  llm: { complete: (...args: Array<Untyped>) => Untyped };
  calibrator: {
    ratio: number;
    apply: (n: number) => number;
    observe?: (rawEstimate: number, actualTokens: number) => unknown;
  };
  rng?: () => number;
  /** The source of the ids a turn hands out (a replay's counter); absent: random UUIDs. */
  newId?: () => string;
  describer?: Untyped;
  /** The persona's eyes on a picture they drew (src/turn/draw-gif.ts); absent: a draw.create result says nothing of it. */
  describePicture?: DescribePicture;
  fetchImpl?: typeof fetch;
  /** Retells a text over its bound once (src/behavior/summarize.ts): an errand result, a text file; none keeps it whole. */
  summarize?: Summarize;
  imageFetcher?: Untyped;
  lookup?: Untyped;
  recall?: Untyped;
  images?: Untyped;
  speech?: Untyped;
  emoji?: ReturnType<typeof createEmojiIndex>;
  embedQuery?: ((text: string) => Promise<ArrayLike<number> | null>) | null;
  /** The embedder of the finder and media.find, purpose `recall-query`; null: they read words only. */
  embedFind?: ((text: string) => Promise<ArrayLike<number> | null>) | null;
  /** One embedding request of the notice before a heartbeat's intention is saved (src/turn/intention-notice.ts); null: no notice. */
  embedNotice?: EmbedTexts | null;
  dataDir?: string | null;
  getSelfName?: (placeId: string | null) => string;
  selfId?: () => string;
  /** The learned stemmer a place name in a read call is compared with, read at the moment of use; null while no memory is open. */
  stemmer?: () => { stem: (word: string) => string } | null;
  reads: Reads;
  memberOf?: Untyped;
  membersOf?: Untyped;
  chatName?: Untyped;
  now?: () => number;
  schedule?: typeof scheduleTimer;
  activity?: Untyped;
  journal?: Untyped;
  record?: Untyped;
  port: Untyped;
  skills?: Untyped;
  /** The persona's active skills, each an entry of the tools array (src/skills/wiring.ts#active); null: none. */
  activeSkills?: (() => Promise<ReadonlyArray<ActiveSkill>>) | null;
  runOp?: Untyped;
  runOwnOp?: Untyped;
  runInitiativeOp?: Untyped;
  around?: Untyped;
  reactors?: Untyped;
  errands?: Untyped;
  mirrors?: Untyped;
  /** The entries of the persona's posts to a diary mirror (src/behavior/diary-calls.ts). */
  diaryCalls?: DiaryCalls | null;
  intentions?: Untyped;
  places?: Untyped;
  wakeHandled?: ((wakeId: string) => boolean) | null;
  memoryReads?: Untyped;
  /** A diary post's stored facts through the one retrieval service. */
  diaryFacts?: Untyped;
  /** The memory's read handle while it is open (null while closed), for `<my_day>` and `<calls>` (src/turn/request/my-day.ts). */
  journalDb?: (() => unknown) | null;
  /** The persona's link tool (src/interface/person-link.ts): `person.link`; null: none. */
  personLinks?: Pick<PersonLinks, 'start'> | null;
  /** Stores the lines of a turn's chat when memory lacks them (src/pipeline/keep-lines.ts); null: none. */
  keepLines?: KeepLines | null;
  /** The owner's account on the interface of a place; the memory's own reader (frame-reads.ts) when absent. */
  ownerAccount?: ((placeId: string) => string | null) | null;
  memoryContext?: Untyped;
  attention?: Attention;
  roleHealth?: Untyped;
};

/** What `createTurnRunner` returns: the turn runner the pipeline, the inner life and the core drive. */
export type TurnRunner = {
  runTurn: (params: TurnParams) => Promise<ReportedTurn>;
  seedTriggerLinks: (pairs: unknown) => void;
  /** The persona's calls from the journal at start; with their `placeId`, that place's `turn` records seed previous thinks. */
  seedCallMarks: (
    marks: { calls?: unknown; postedFrom?: unknown; placeId?: unknown; dm?: boolean } | null | undefined
  ) => void;
  waitingParts: (placeId: unknown, authorId: unknown) => Array<{ index: number; text: string }>;
  addToPart: (
    placeId: unknown,
    authorId: unknown,
    index: unknown,
    message: { id: string; text: string; ts: number }
  ) => boolean;
  isBusy: (placeId: string) => boolean;
  /** Whether a turn runs on `lane` (the chat lane when none is named). */
  isAnyBusy: (lane?: Lane) => boolean;
  busyChannels: () => Array<string>;
  lastPostAt: (placeId: string) => number;
  notePost: (placeId: string, ts: number) => void;
  spokeAfterSeeing: (placeId: string, messageId: string) => boolean;
  waitIdle: (lane?: Lane) => Promise<void>;
  setOnIdle: (fn: (() => unknown) | null) => void;
  setFactsSource: (source: FactsApi | null | undefined) => void;
  setOnTurnEnd: (fn: ((end: TurnEnd) => unknown) | null) => void;
  triggerOf: (postedId: string) => string | null;
};

/** The params of an attempt as runTurn tracks them: the attempts its turn record closes and the facts its end reads. */
export type TrackedParams = TurnParams & {
  journalAttempts?: Array<{ draft: Draft; result: { outcome: string } }>;
  turnEnds?: {
    replyTargets: Array<string>;
    folded: Array<string>;
    reasons: Array<string>;
    factsShown: Array<string> | null;
    info: Draft['info'] | null;
    turnIds: Array<string>;
  };
};

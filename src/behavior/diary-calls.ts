// The diary entries the persona writes by a post to a mirror's place. Every post of theirs reaches an interface through
// a port's `send`, and `entryPort` wraps that port for `message.create`, `draw.create` and `voice.say`: a send to a
// mirror's place goes to `add` instead of the interface. The post is stored as a diary entry that names its mirror as
// its audience, and the mirrors' publisher (src/behavior/mirror.ts) sends it. The posts of one turn to one mirror are
// one entry: the first stores it and each next one adds a message to it, with its files and the message it answers. The publisher is held from the first post of a turn
// until `closeTurn`, which the core calls at the turn's one exit, so the entry goes out whole. Each post is stored with
// its file as it is made, so a stop before the turn closes leaves an entry the next drain sends. The entry keeps the
// keys of its calls, and a call a later attempt of the turn repeats under its key adds nothing. A post with no turn is
// published at once. Logs carry counts.

import { log } from '../log.ts';
import { DEFAULT_HISTORY_POSTS, gistOf, setSettings } from './diary.ts';
import type { DiaryEntry, EntryFile, Mirrors } from './mirror.ts';
import { mirrorPlaceAt } from '../memory/db/mirrors.ts';
import type { DiaryPlace } from '../memory/db/mirrors.ts';
import { isPublicationBoundary } from '../tools/publication.ts';
import type { PublicationBoundary } from '../tools/publication.ts';
import type { Content } from '../protocol/actions.ts';
import type { ChatRef, Delivery, SendOptions } from '../protocol/adapter.ts';

type Post = Record<string, unknown>;

/** The part of the store the entries are kept through. */
export type EntryStore = {
  appendDiaryPost(post: Post, opts: { max: number }): unknown;
  getDiary(): { posts: Array<Post> };
  setDiaryPosts(posts: Array<Post>, opts: { max: number }): unknown;
  flushSettled(opts: object): Promise<unknown>;
};

/**
 * One post of the persona to a mirror's place: its turn and key, the mirror, the text as it is sent, its files and the
 * message of that place it answers. `words` is what memory keeps for a post with no text: a voice message as voiced,
 * the scene of a picture.
 */
export type EntryCall = {
  turnId: string | null;
  key: string | null;
  place: DiaryPlace;
  text: string;
  files: ReadonlyArray<Omit<EntryFile, 'message'>>;
  replyTo: string | null;
  words?: string;
  publicationBoundary?: PublicationBoundary;
};

export type DiaryCalls = {
  /** Stores the post as a message of its turn's entry for that mirror. A call repeated under its key adds nothing. */
  add(call: EntryCall): Promise<void>;
  /** The turn ended: its entries are published and the publisher's hold is released. */
  closeTurn(turnId: string): Promise<void>;
  /** Whether a stored entry holds a post of the call under `key`. */
  holds(key: string): boolean;
};

/** An entry a turn is writing: its messages so far, what memory keeps of each, and the keys of the calls that made them. */
type OpenEntry = {
  id: string;
  at: number;
  place: DiaryPlace;
  texts: Array<string>;
  words: Array<string>;
  replies: Array<string | null>;
  files: Array<EntryFile>;
  keys: Set<string>;
  maxMessageBytes: number;
  turnId: string | null;
  publicationBoundary?: PublicationBoundary;
};

/** The entries a turn is writing, by the place of their mirror, and the release of the publisher's hold. */
type OpenTurn = { entries: Map<string, OpenEntry>; release: () => void };

/** The entry as the publisher takes it. */
function entryOf(open: OpenEntry): DiaryEntry {
  return {
    id: open.id,
    ...(open.publicationBoundary !== undefined ? { publicationBoundary: open.publicationBoundary } : {}),
    messages: [...open.texts],
    files: [...open.files],
    ...repliesOf(open),
    maxMessageBytes: open.maxMessageBytes,
  };
}

/** The messages the entry's messages answer, when any does. */
function repliesOf(open: OpenEntry): { replies?: Array<string | null> } {
  return open.replies.some((id) => id !== null) ? { replies: [...open.replies] } : {};
}

/**
 * The entry as the diary keeps it: no kind, its mirror as its audience, how it is sent and the keys of its calls. Its
 * text is what memory keeps of each message, a message with nothing kept left out.
 */
function postOf(open: OpenEntry): Post {
  const kept = open.words.filter((words) => words !== '');
  return {
    at: open.at,
    kind: null,
    gist: gistOf(kept.join(' ')),
    picture: null,
    text: kept.join('\n'),
    itemId: open.id,
    send: { messages: [...open.texts], maxMessageBytes: open.maxMessageBytes, ...repliesOf(open) },
    calls: [...open.keys],
    publicationAudience: { kind: 'place', placeId: open.place.placeId },
    ...(open.publicationBoundary !== undefined ? { publicationBoundary: open.publicationBoundary } : {}),
    ...(open.turnId !== null ? { turnId: open.turnId } : {}),
  };
}

/**
 * The entries of the persona's posts over `store` and the publisher `mirrors`. `config()` is the live config, read for
 * `diary.set.maxMessageBytes` when an entry begins.
 */
export function createDiaryCalls({
  store,
  mirrors,
  config,
  now,
  newId,
}: {
  store: EntryStore;
  mirrors: Pick<Mirrors, 'publishEntry' | 'keepEntryMedia' | 'beginEntry'>;
  config: () => unknown;
  now: () => number;
  newId: () => string;
}): DiaryCalls {
  const turns = new Map<string, OpenTurn>();

  /** The turn's open entries, the publisher held from its first post. */
  function turnOf(turnId: string): OpenTurn {
    const held = turns.get(turnId);
    if (held) return held;
    const opened: OpenTurn = { entries: new Map(), release: mirrors.beginEntry() };
    turns.set(turnId, opened);
    return opened;
  }

  function begin(call: EntryCall): OpenEntry {
    const diary = (config() as { diary?: unknown } | null)?.diary ?? null;
    return {
      id: newId(),
      at: now(),
      place: call.place,
      texts: [],
      words: [],
      replies: [],
      files: [],
      keys: new Set(),
      maxMessageBytes: setSettings(diary).maxMessageBytes,
      turnId: call.turnId,
      ...(call.publicationBoundary !== undefined ? { publicationBoundary: call.publicationBoundary } : {}),
    };
  }

  /** The entry's row in the diary: appended by its first post, replaced by each next one. */
  async function keep(open: OpenEntry, first: boolean): Promise<void> {
    const post = postOf(open);
    if (first) store.appendDiaryPost(post, { max: DEFAULT_HISTORY_POSTS });
    else
      store.setDiaryPosts(
        store.getDiary().posts.map((stored) => (stored.itemId === open.id ? post : stored)),
        { max: DEFAULT_HISTORY_POSTS }
      );
    // The entry's row is in memory before its files and its publication name it.
    await store.flushSettled({});
  }

  async function publish(open: OpenEntry): Promise<void> {
    try {
      await mirrors.publishEntry(entryOf(open));
    } catch (err) {
      // A write of the publisher failed: the stored entry stays, and the next drain queues it.
      log.warn('diary: publication failed', { code: (err as { code?: unknown } | null)?.code ?? 'ERROR' });
    }
  }

  /** Whether a stored entry holds the call: a later attempt of a turn repeats a call under the key the first one carried. */
  const isKept = (key: string): boolean =>
    store.getDiary().posts.some((post) => Array.isArray(post.calls) && post.calls.includes(key));

  return {
    async add(call) {
      if (call.key !== null && isKept(call.key)) return;
      const turn = call.turnId === null ? null : turnOf(call.turnId);
      const held = turn?.entries.get(call.place.placeId);
      const open = held ?? begin(call);
      for (const file of call.files) open.files.push({ ...file, message: open.texts.length });
      open.texts.push(call.text);
      open.words.push(call.text || (call.words ?? ''));
      open.replies.push(call.replyTo);
      if (call.key !== null) open.keys.add(call.key);
      turn?.entries.set(call.place.placeId, open);
      await keep(open, held === undefined);
      log.info('diary: post kept', { messages: open.texts.length, files: open.files.length });
      if (turn) await mirrors.keepEntryMedia(entryOf(open));
      else await publish(open);
    },

    holds: isKept,

    async closeTurn(turnId) {
      const turn = turns.get(turnId);
      if (!turn) return;
      turns.delete(turnId);
      try {
        for (const open of turn.entries.values()) await publish(open);
      } finally {
        turn.release();
      }
    },
  };
}

/** What `entryPort` reads of a call's context: its turn, its key and the boundary of its publication. */
type EntryContext = Readonly<Record<string, unknown>> | null | undefined;

/** A port as a post sends through it, whatever its answer to a send holds. */
type SendPort = { send: (chat: ChatRef, content: Content, options?: SendOptions) => Promise<unknown> };

/**
 * `real` whose `send` to the place of a diary mirror (read through `store` at each send) hands the content to `calls`
 * as a message of an entry and answers `ok` with no message; a send to any other chat passes to `real`. `real` itself
 * when there are no `calls`. The first send of a call is kept under the call's key (`context.idempotencyKey`) and each
 * later one under `<key>#<n>`. `kept` is what the entry keeps beside the content: the words of a send with no text and
 * the marks of a picture the persona drew.
 */
export function entryPort<TPort extends SendPort>(
  real: TPort,
  { calls, store }: { calls: DiaryCalls | null | undefined; store: unknown },
  context: EntryContext,
  kept: Pick<EntryCall, 'words'> & Pick<EntryFile, 'made' | 'depicts'> = {}
): TPort {
  if (!calls) return real;
  const callKey = typeof context?.idempotencyKey === 'string' ? context.idempotencyKey : null;
  const boundary = context?.publicationBoundary;
  let sends = 0;
  const send = async (chat: ChatRef, content: Content, options?: SendOptions): Promise<unknown> => {
    const place = mirrorPlaceAt(store, chat.iface, chat.chatId);
    if (!place) return real.send(chat, content, options);
    const key = callKey === null || sends === 0 ? callKey : `${callKey}#${sends}`;
    sends += 1;
    const marks = kept.made ? { made: kept.made, depicts: kept.depicts ?? [] } : {};
    await calls.add({
      turnId: typeof context?.turnId === 'string' ? context.turnId : null,
      key,
      place,
      text: content.text ?? '',
      // An attachment of a post carries its bytes; one that names only an address has nothing an entry can keep.
      files: (content.attachments ?? []).flatMap(({ name, data, contentType, voice }) =>
        data
          ? [
              {
                name,
                data,
                contentType: contentType ?? null,
                ...(voice ? { voice: { ...voice, text: kept.words ?? '' } } : marks),
              },
            ]
          : []
      ),
      replyTo: content.replyTo?.messageId ?? null,
      ...(kept.words !== undefined ? { words: kept.words } : {}),
      ...(isPublicationBoundary(boundary) ? { publicationBoundary: boundary } : {}),
    });
    const answer: Delivery = { status: 'ok', ref: null, parts: [], at: null, idempotencyKey: key ?? '', error: null };
    return answer;
  };
  const entered = Object.create(real) as TPort;
  Reflect.set(entered, 'send', send);
  return entered;
}

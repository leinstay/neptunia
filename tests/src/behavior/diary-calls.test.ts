// Tests for src/behavior/diary-calls.ts: a post of the persona to a mirror's place is stored as a diary entry, the
// posts of one turn to one mirror are one entry, and the publisher sends the entry when the turn closes. Every scene
// runs over a real store and memory database with the real publisher on a fake interface. Synthetic text only.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiaryCalls, entryPort } from '../../../src/behavior/diary-calls.ts';
import { createMirrors } from '../../../src/behavior/mirror.ts';
import { createStore } from '../../../src/memory/store.ts';
import { createFakeAdapter } from '../../../scripts/lib/fake.ts';
import { dbOf, diaryPublications, diaryRows, seedMirror } from '../../fixtures/diary-mirror.ts';
import { openTestMemory } from '../../fixtures/memory-db/service.ts';

const NOW = Date.parse('2026-10-17T12:00:00Z');
// The mirrors are registered before any entry: a drain queues only an entry stored after its mirror.
const REGISTERED = NOW - 60_000;
const FIRST = 'νυχτερινό κομμάτι, τέταρτη εκδοχή';
const SECOND = 'κι έτσι φαίνεται από μέσα';

/** The memory databases the scenes opened, closed when the file is done. */
const OPEN: Array<{ close(): unknown }> = [];
after(async () => {
  for (const item of OPEN.splice(0)) await item.close();
});

/**
 * A fake interface with the chats `d1` and `d2`, a real store over a memory database with a mirror on each chat of
 * `mirrorOn`, the publisher over both and the entries of the persona's posts. `publisher()` is a publisher of a new
 * process: it holds nothing a turn of the first one began.
 */
async function scene({ mirrorOn = ['d1'] }: { mirrorOn?: Array<string> } = {}) {
  const memory = await openTestMemory({ now: () => NOW, iface: () => 'fake' });
  OPEN.push(memory);
  const port = createFakeAdapter({ iface: 'fake', selfId: 'self-id', now: () => NOW });
  const store = createStore({ dataDir: memory.dataDir, memoryDb: memory.memoryDb });
  const places = new Map(
    mirrorOn.map((chatId) => [
      chatId,
      {
        placeId: seedMirror(memory.memoryDb, { iface: 'fake', chatId, at: REGISTERED }).placeId,
        iface: 'fake',
        chatId,
        name: chatId,
      },
    ])
  );
  const publisher = () =>
    createMirrors({ memoryDb: memory.memoryDb, port: () => port, now: () => NOW, dataDir: memory.dataDir });
  const mirrors = publisher();
  let made = 0;
  const calls = createDiaryCalls({
    store,
    mirrors,
    config: () => ({ diary: { set: { maxMessageBytes: 8_000_000 } } }),
    now: () => NOW,
    newId: () => `diary:test-${(made += 1)}`,
  });
  /** The place of the mirror on `chatId`. */
  const place = (chatId: string) => {
    const found = places.get(chatId);
    assert.ok(found, `a mirror is seeded on ${chatId}`);
    return found;
  };
  /** What the interface holds in `chatId`: each message's text and the names of its files. */
  const posted = (chatId: string) =>
    port.messagesIn(chatId).map((message) => ({
      text: message.text ?? '',
      files: (message.attachments ?? []).map((file) => file.name),
    }));
  /** The messages in `chatId` as sent: the message each answers and the voice of each file, null for none. */
  const sent = (chatId: string) =>
    port.messagesIn(chatId).map((message) => ({
      replyTo: message.replyTo?.messageId ?? null,
      voices: (message.attachments ?? []).map((file) => file.voice ?? null),
    }));
  return { memory, store, mirrors, publisher, calls, place, posted, sent, port };
}

const MP3 = { name: 'piece.mp3', data: new Uint8Array([1, 2, 3]), contentType: 'audio/mpeg' };
const VOICE = {
  name: 'voice-1.ogg',
  data: new Uint8Array([9, 8, 7]),
  contentType: 'audio/ogg',
  voice: { durationSecs: 2, waveform: 'AAA=', text: 'όπως ειπώθηκε' },
};
const DRAWN = {
  name: 'image.png',
  data: new Uint8Array([5, 5, 5, 5]),
  contentType: 'image/png',
  made: 'self' as const,
  depicts: ['person:self'],
};
const PNG = { name: 'roll.png', data: new Uint8Array([4, 5, 6, 7]), contentType: 'image/png' };

test('two posts of one turn to a mirror go out as one entry of two messages when the turn closes', async () => {
  const core = await scene();
  const place = core.place('d1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, files: [MP3], replyTo: null });
  await core.calls.add({ turnId: 't1', key: 't1:1', place, text: SECOND, files: [PNG], replyTo: null });
  // Catches: an entry published at its first call, which leaves its second message unsent.
  await core.mirrors.drainQueued();
  assert.deepEqual(core.posted('d1'), [], 'nothing goes out while the turn runs');
  await core.calls.closeTurn('t1');
  assert.deepEqual(core.posted('d1'), [
    { text: FIRST, files: ['piece.mp3'] },
    { text: SECOND, files: ['roll.png'] },
  ]);
  assert.deepEqual(diaryRows(core.memory.memoryDb), [{ id: 'diary:test-1', kind: null, text: `${FIRST}\n${SECOND}` }]);
  assert.deepEqual(
    diaryPublications(core.memory.memoryDb).map((row) => row.status),
    ['sent'],
    'one publication of one entry'
  );
});

test('a call repeated under its key adds no message to the entry', async () => {
  const core = await scene();
  const place = core.place('d1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, files: [], replyTo: null });
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, files: [], replyTo: null });
  await core.calls.closeTurn('t1');
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: [] }]);
});

test('a call a later attempt of a closed turn repeats under its key adds no second entry', async () => {
  // Catches: a wake restarted after its turn posted, whose repeated call writes the same entry again.
  const core = await scene();
  const place = core.place('d1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, files: [], replyTo: null });
  await core.calls.closeTurn('t1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, files: [], replyTo: null });
  await core.calls.closeTurn('t1');
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: [] }]);
  assert.equal(diaryRows(core.memory.memoryDb).length, 1);
});

test('an entry whose turn never closed is sent whole, with its file, by the publisher of a new process', async () => {
  const core = await scene();
  await core.calls.add({
    turnId: 't1',
    key: 't1:0',
    place: core.place('d1'),
    text: FIRST,
    files: [MP3],
    replyTo: null,
  });
  // Catches: a file kept only in the process until the turn's end, so a stop loses it and the text goes out bare.
  await core.publisher().drainQueued();
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: ['piece.mp3'] }]);
});

test('an entry of a post goes to the mirror it names and to no other', async () => {
  const core = await scene({ mirrorOn: ['d1', 'd2'] });
  await core.calls.add({ turnId: 't1', key: 't1:0', place: core.place('d2'), text: FIRST, files: [], replyTo: null });
  await core.calls.closeTurn('t1');
  assert.deepEqual(core.posted('d2'), [{ text: FIRST, files: [] }]);
  assert.deepEqual(core.posted('d1'), []);
});

test('posts of one turn to two mirrors are two entries, one in each', async () => {
  const core = await scene({ mirrorOn: ['d1', 'd2'] });
  await core.calls.add({ turnId: 't1', key: 't1:0', place: core.place('d1'), text: FIRST, files: [], replyTo: null });
  await core.calls.add({ turnId: 't1', key: 't1:1', place: core.place('d2'), text: SECOND, files: [], replyTo: null });
  await core.calls.closeTurn('t1');
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: [] }]);
  assert.deepEqual(core.posted('d2'), [{ text: SECOND, files: [] }]);
});

test('posts of two turns to one mirror are two entries', async () => {
  const core = await scene();
  const place = core.place('d1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, files: [], replyTo: null });
  await core.calls.closeTurn('t1');
  await core.calls.add({ turnId: 't2', key: 't2:0', place, text: SECOND, files: [], replyTo: null });
  await core.calls.closeTurn('t2');
  assert.deepEqual(
    diaryRows(core.memory.memoryDb).map((row) => row.text),
    [FIRST, SECOND]
  );
});

test('a post with no turn is published at once', async () => {
  const core = await scene();
  await core.calls.add({ turnId: null, key: null, place: core.place('d1'), text: FIRST, files: [], replyTo: null });
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: [] }]);
});

test('the hold on the publisher ends when the turn closes', async () => {
  const core = await scene();
  await core.calls.add({ turnId: 't1', key: 't1:0', place: core.place('d1'), text: FIRST, files: [], replyTo: null });
  await core.calls.closeTurn('t1');
  // An entry stored with no publication, as a stop between its storing and its publish leaves one.
  core.store.appendDiaryPost({
    at: NOW,
    kind: 'thought',
    gist: SECOND,
    picture: null,
    search: '',
    text: SECOND,
    itemId: 'diary:lost',
  });
  await core.store.flushSettled({});
  // Catches: a hold that outlives its turn, after which no drain queues an entry again.
  await core.mirrors.drainQueued();
  assert.deepEqual(
    core.posted('d1').map((message) => message.text),
    [FIRST, SECOND]
  );
});

test('a post that answers a message of the mirror goes out as a reply, also from a publisher of a new process', async () => {
  // Catches: a reply dropped from the entry, and one the stored entry does not keep for a later send.
  const core = await scene();
  const place = core.place('d1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, files: [], replyTo: null });
  await core.calls.add({ turnId: 't1', key: 't1:1', place, text: SECOND, files: [], replyTo: 'm-7' });
  await core.publisher().drainQueued();
  assert.deepEqual(
    core.sent('d1').map((message) => message.replyTo),
    [null, 'm-7']
  );
});

test('a voice message of an entry goes out as a voice file, also from a publisher of a new process', async () => {
  // Catches: a voice file sent as a plain audio file, which no interface plays as a voice message.
  const core = await scene();
  await core.calls.add({ turnId: 't1', key: 't1:0', place: core.place('d1'), text: '', files: [VOICE], replyTo: null });
  await core.publisher().drainQueued();
  assert.deepEqual(core.sent('d1'), [{ replyTo: null, voices: [{ durationSecs: 2, waveform: 'AAA=' }] }]);
});

test('the diary keeps the words given for a message that has none, and sends the message without them', async () => {
  // Catches: a voice message or a picture stored as an entry with no text, which the persona cannot recall.
  const core = await scene();
  const place = core.place('d1');
  const said = { turnId: 't1', place, text: '', replyTo: null };
  await core.calls.add({ ...said, key: 't1:0', files: [VOICE], words: 'όπως ειπώθηκε' });
  await core.calls.add({ ...said, key: 't1:1', files: [DRAWN], words: 'μια προβλήτα' });
  await core.calls.closeTurn('t1');
  assert.deepEqual(
    diaryRows(core.memory.memoryDb).map((row) => row.text),
    ['όπως ειπώθηκε\nμια προβλήτα']
  );
  assert.deepEqual(
    core.posted('d1').map((message) => message.text),
    ['', '']
  );
});

test('a picture the persona drew keeps its marks on the media row of its entry', async () => {
  // Catches: a drawn picture stored as a plain file, so memory does not know who made it or whom it shows.
  const core = await scene();
  await core.calls.add({ turnId: 't1', key: 't1:0', place: core.place('d1'), text: '', files: [DRAWN], replyTo: null });
  await core.calls.closeTurn('t1');
  const rows = dbOf(core.memory.memoryDb).prepare('SELECT extra FROM media').all();
  const marks = rows.map((row) => JSON.parse(String(row.extra)) as { made?: string; depicts?: Array<string> });
  assert.deepEqual(
    marks.map((extra) => [extra.made, extra.depicts]),
    [['self', ['person:self']]]
  );
});

test('a send through the entry port to a mirror place writes an entry, and a send elsewhere passes to the port', async () => {
  // Catches: a send to a mirror that still reaches the interface past the diary, and one elsewhere swallowed by it.
  const core = await scene();
  const { store, calls } = core;
  const context = { turnId: 't1', idempotencyKey: 't1:0:d1' };
  const port = entryPort(core.port, { calls, store: core.memory.memoryDb }, context, { words: 'μια προβλήτα' });
  const kept = await port.send(
    { iface: 'fake', chatId: 'd1' },
    { attachments: [{ name: 'image.png', data: new Uint8Array([5]), contentType: 'image/png' }] }
  );
  await port.send(
    { iface: 'fake', chatId: 'd1' },
    { text: SECOND, replyTo: { iface: 'fake', chatId: 'd1', messageId: 'm-7' } }
  );
  const passed = await port.send({ iface: 'fake', chatId: 'c9' }, { text: FIRST });
  assert.deepEqual([kept.status, kept.ref], ['ok', null], 'a kept send has no message yet');
  assert.equal(passed.ref?.chatId, 'c9');
  assert.deepEqual(core.posted('d1'), [], 'nothing goes out while the turn runs');
  assert.equal(store.getDiary().posts.length, 1);
  assert.equal(calls.holds('t1:0:d1'), true, 'the diary holds the call by its key');
  assert.equal(calls.holds('t1:1:d1'), false);
  await calls.closeTurn('t1');
  assert.deepEqual(core.posted('d1'), [
    { text: '', files: ['image.png'] },
    { text: SECOND, files: [] },
  ]);
  assert.deepEqual(
    core.sent('d1').map((message) => message.replyTo),
    [null, 'm-7']
  );
});

test('a call whose two sends reached a mirror repeats neither when a later attempt of its turn makes it again', async () => {
  // Catches: the GIF of a repeated message.create kept a second time, its key being the call's with a count.
  const core = await scene();
  const context = { turnId: 't1', idempotencyKey: 't1:0:d1' };
  const deps = { calls: core.calls, store: core.memory.memoryDb };
  for (const attempt of [1, 2]) {
    const port = entryPort(core.port, deps, context);
    await port.send({ iface: 'fake', chatId: 'd1' }, { text: FIRST });
    await port.send({ iface: 'fake', chatId: 'd1' }, { text: SECOND });
    assert.equal(core.store.getDiary().posts.length, 1, `one entry after attempt ${attempt}`);
  }
  await core.calls.closeTurn('t1');
  assert.deepEqual(
    core.posted('d1').map((message) => message.text),
    [FIRST, SECOND]
  );
});

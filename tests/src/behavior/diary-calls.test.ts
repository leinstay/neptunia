// Tests for src/behavior/diary-calls.ts: a post of the persona to a mirror's place is stored as a diary entry, the
// posts of one turn to one mirror are one entry, and the publisher sends the entry when the turn closes. Every scene
// runs over a real store and memory database with the real publisher on a fake interface. Synthetic text only.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiaryCalls } from '../../../src/behavior/diary-calls.ts';
import { createMirrors } from '../../../src/behavior/mirror.ts';
import { createStore } from '../../../src/memory/store.ts';
import { createFakeAdapter } from '../../../scripts/lib/fake.ts';
import { diaryPublications, diaryRows, seedMirror } from '../../fixtures/diary-mirror.ts';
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
  return { memory, store, mirrors, publisher, calls, place, posted };
}

const MP3 = { name: 'piece.mp3', data: new Uint8Array([1, 2, 3]), contentType: 'audio/mpeg' };
const PNG = { name: 'roll.png', data: new Uint8Array([4, 5, 6, 7]), contentType: 'image/png' };

test('two posts of one turn to a mirror go out as one entry of two messages when the turn closes', async () => {
  const core = await scene();
  const place = core.place('d1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, file: MP3 });
  await core.calls.add({ turnId: 't1', key: 't1:1', place, text: SECOND, file: PNG });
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
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, file: null });
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, file: null });
  await core.calls.closeTurn('t1');
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: [] }]);
});

test('a call a later attempt of a closed turn repeats under its key adds no second entry', async () => {
  // Catches: a wake restarted after its turn posted, whose repeated call writes the same entry again.
  const core = await scene();
  const place = core.place('d1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, file: null });
  await core.calls.closeTurn('t1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, file: null });
  await core.calls.closeTurn('t1');
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: [] }]);
  assert.equal(diaryRows(core.memory.memoryDb).length, 1);
});

test('an entry whose turn never closed is sent whole, with its file, by the publisher of a new process', async () => {
  const core = await scene();
  await core.calls.add({ turnId: 't1', key: 't1:0', place: core.place('d1'), text: FIRST, file: MP3 });
  // Catches: a file kept only in the process until the turn's end, so a stop loses it and the text goes out bare.
  await core.publisher().drainQueued();
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: ['piece.mp3'] }]);
});

test('an entry of a post goes to the mirror it names and to no other', async () => {
  const core = await scene({ mirrorOn: ['d1', 'd2'] });
  await core.calls.add({ turnId: 't1', key: 't1:0', place: core.place('d2'), text: FIRST, file: null });
  await core.calls.closeTurn('t1');
  assert.deepEqual(core.posted('d2'), [{ text: FIRST, files: [] }]);
  assert.deepEqual(core.posted('d1'), []);
});

test('posts of one turn to two mirrors are two entries, one in each', async () => {
  const core = await scene({ mirrorOn: ['d1', 'd2'] });
  await core.calls.add({ turnId: 't1', key: 't1:0', place: core.place('d1'), text: FIRST, file: null });
  await core.calls.add({ turnId: 't1', key: 't1:1', place: core.place('d2'), text: SECOND, file: null });
  await core.calls.closeTurn('t1');
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: [] }]);
  assert.deepEqual(core.posted('d2'), [{ text: SECOND, files: [] }]);
});

test('posts of two turns to one mirror are two entries', async () => {
  const core = await scene();
  const place = core.place('d1');
  await core.calls.add({ turnId: 't1', key: 't1:0', place, text: FIRST, file: null });
  await core.calls.closeTurn('t1');
  await core.calls.add({ turnId: 't2', key: 't2:0', place, text: SECOND, file: null });
  await core.calls.closeTurn('t2');
  assert.deepEqual(
    diaryRows(core.memory.memoryDb).map((row) => row.text),
    [FIRST, SECOND]
  );
});

test('a post with no turn is published at once', async () => {
  const core = await scene();
  await core.calls.add({ turnId: null, key: null, place: core.place('d1'), text: FIRST, file: null });
  assert.deepEqual(core.posted('d1'), [{ text: FIRST, files: [] }]);
});

test('the hold on the publisher ends when the turn closes', async () => {
  const core = await scene();
  await core.calls.add({ turnId: 't1', key: 't1:0', place: core.place('d1'), text: FIRST, file: null });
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

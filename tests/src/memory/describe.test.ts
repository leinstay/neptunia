// The English standard of a stored media description. A description whose letters are mostly of
// another script outside quotes is counted at write and described again once. The second answer stands when it meets the
// standard (`redescribed` on the entry), and otherwise the description is kept and marked (`offScript` too), never
// dropped, cut or edited. No model decides this. A real store over a temporary data directory, a scripted model and
// fake fetchers. Synthetic text only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDescriber,
  isStaleDescription,
  recacheCutoffMs,
  videoStateFromCache,
} from '../../../src/memory/describe.ts';
import { createStore } from '../../../src/memory/store.ts';
import {
  fakeImageFetcher,
  fakeLlm,
  fakeState,
  fakeVideoFetcher,
  CLIP_DATA_URL,
  SUCCESSFUL_DOWNLOAD,
  type Rec,
} from '../../fixtures/describe-fakes.ts';
import { tempDir } from '../../fixtures/tmp.ts';
import { memoryAt, memDataDir } from '../../fixtures/store-kit.ts';
import { chainsOf, chainsOnDefaults } from '../../fixtures/chains.ts';
import fs from 'node:fs';
import path from 'node:path';
import { createImageFetcher } from '../../../src/media/fetch-image.ts';
import { createHash } from 'node:crypto';
import { createLlm, roleRequestOptions, TokenLimitError, DailyCapError } from '../../../src/llm/openrouter.ts';
import { withCapturedLogs } from '../../fixtures/capture-logs.ts';
import { MEDIA_CACHE_ENTRIES } from '../../../src/memory/db/media-store.ts';
import { cacheView } from '../../fixtures/media-cache-view.ts';
import type { Untyped } from '../../../src/tools/types.ts';
import { PURPOSE_ROLES } from '../../../src/llm/roles.ts';
import { isDescribable } from '../../../src/media/classify.ts';
import { placeOfRoot } from '../../../src/memory/addresses.ts';
import { hashedKey } from '../../../src/web/cache.ts';
import { openTestMemory } from '../../fixtures/memory-db/service.ts';

const GREEK = 'Μια γκρίζα γάτα κοιμάται στον καναπέ';
const ENGLISH = 'A grey cat sleeps on a sofa';
type Entry = { text?: string; redescribed?: boolean; offScript?: boolean; reaction?: string };

const HOT = {
  config: {
    models: { routes: chainsOf({ vision: 'x/vision', video: 'x/video' }) },
    media: { maxOutputTokens: 120, gif: { maxSeconds: 15 }, video: { sites: [], maxOutputTokens: 120 } },
    context: { vision: { fetchTimeoutMs: 10_000 } },
  },
  prompts: {
    'describe/picture': 'Describe this picture.',
    'describe/gif': 'Describe this loop.',
    'describe/video': 'Watch it.',
  },
};

function rig(answers: ReadonlyArray<string>) {
  const store = createStore(memoryAt(tempDir('nep-describe-standard-')));
  const llm = fakeLlm(answers.map((text) => ({ text, usage: {}, estimated: 1 })));
  const videoFetcher = Object.assign(fakeVideoFetcher(), {
    fetchGif: () =>
      Promise.resolve({
        ok: true,
        dataUrl: 'data:video/mp4;base64,ZmFrZQ==',
        mimeType: 'video/mp4',
        seconds: 3,
        bytes: 4,
      }),
  });
  const describer = createDescriber({
    hot: HOT,
    store,
    llm,
    imageFetcher: fakeImageFetcher(),
    videoFetcher,
    state: fakeState(),
  });
  const entryOf = (key: string): Entry | undefined => store.mediaEntry('g1', key);
  return { describer, llm, entryOf };
}

const PICTURE = { itemId: 'a1', kind: 'image', url: 'https://cdn.discordapp.com/x/pic.png' };
const GIF = {
  source: 'embed',
  messageId: 'm1',
  itemId: 'm1#e0',
  kind: 'gif',
  url: 'https://images-ext-1.discordapp.net/external/t/https/media.tenor.com/x/AAAAe/still.png',
  animationUrl: 'https://media.tenor.com/x/AAAPo/loop.mp4',
};

// Bug: an English description costs a second request.
test('an English description is one request and carries no mark', async () => {
  const run = rig([ENGLISH]);
  await run.describer.describe('g1', PICTURE);
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 1);
  assert.equal(run.entryOf('a1')?.text, ENGLISH);
  assert.equal(run.entryOf('a1')?.redescribed, undefined);
  assert.equal(run.entryOf('a1')?.offScript, undefined);
});

// Bug: the off-script description is stored as it came, and the stored ones in another script keep growing.
test('a description in another script is described again and the English one stands, noted as redescribed', async () => {
  const run = rig([GREEK, ENGLISH]);
  const result = await run.describer.describe('g1', PICTURE);
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 2);
  assert.equal(result?.text, ENGLISH);
  assert.equal(run.entryOf('a1')?.text, ENGLISH);
  assert.equal(run.entryOf('a1')?.redescribed, true);
  assert.equal(run.entryOf('a1')?.offScript, undefined);
});

// Bug: the second request loops until the model obeys, or a stubborn model loses the description altogether.
test('a second answer in another script is kept and marked, with no third request', async () => {
  const run = rig([GREEK, GREEK, ENGLISH]);
  const result = await run.describer.describe('g1', PICTURE);
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 2);
  assert.equal(result?.text, GREEK);
  assert.equal(run.entryOf('a1')?.text, GREEK);
  assert.equal(run.entryOf('a1')?.redescribed, true);
  assert.equal(run.entryOf('a1')?.offScript, true);
});

// Bug: a description that quotes a sign, as the standard asks, is paid for twice and marked as a failure.
test('a description that quotes other scripts is on standard', async () => {
  const quoted = `A sign reads "${GREEK}"`;
  const run = rig([quoted]);
  await run.describer.describe('g1', PICTURE);
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 1);
  assert.equal(run.entryOf('a1')?.text, quoted);
  assert.equal(run.entryOf('a1')?.offScript, undefined);
});

// Bug: only the picture path checks, and a watched GIF goes on being stored off script.
// A GIF's answer is prose, stored whole as one text.
test('a watched GIF in another script is described again once', async () => {
  const run = rig([`${GREEK}, ήσυχη και ζεστή.`, ENGLISH]);
  await run.describer.describe('g1', GIF);
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 2);
  assert.equal(run.entryOf(GIF.itemId)?.text, ENGLISH);
  assert.equal(run.entryOf(GIF.itemId)?.redescribed, true);
});

// Bug: a failed second request throws the first description away, leaving the persona blind to the picture.
test('a second request that fails keeps the first description, marked', async () => {
  const store = createStore(memoryAt(tempDir('nep-describe-standard-')));
  const llm = fakeLlm([{ text: GREEK, usage: {}, estimated: 1 }, new Error('provider down')]);
  const describer = createDescriber({
    hot: HOT,
    store,
    llm,
    imageFetcher: fakeImageFetcher(),
    videoFetcher: fakeVideoFetcher(),
    state: fakeState(),
  });
  await describer.describe('g1', PICTURE);
  const entry = store.mediaEntry('g1', 'a1') as Entry | undefined;
  assert.equal(entry?.text, GREEK);
  assert.equal(entry?.offScript, true);
});

// Tests for src/memory/describe.ts: the media describer — caching, LRU
// trimming, persistence, per-batch caps, the feature switch, and the
// download-first flow: a picture is downloaded and sent to the model
// as a data: URL, never as a bare Discord URL a provider might refuse to
// fetch itself; a failed download is cached as a miss exactly like a failed
// LLM request, and every failure path logs one `describe: failed` line.
// The video half (describeVideo / describeVideos) runs on a fake video
// fetcher, a fake llm and a fake persistent state: watch paths, cache
// states, the daily video rail and the per-batch cap.

// The records come back typed as `object` or `unknown`; the tests read their fields through `loose`.
const loose = (value: unknown): Record<string, Untyped> => value as Record<string, Untyped>;

// The stand-in dependencies hold only the part that createLlm reads, so each set is cast once, here.
const makeLlm = (deps: Untyped) => createLlm(deps as Parameters<typeof createLlm>[0]);

// One directory under the system temp dir per run, removed when the process exits (tests/fixtures/tmp.ts);
// every call gets its own empty subdirectory of it, so a run leaves nothing behind.
let tmpRoot: string | null = null;
let tmpDirCount = 0;

function tmpDataDir() {
  if (tmpRoot === null) tmpRoot = tempDir('nep-describe-');
  tmpDirCount += 1;
  const dir = path.join(tmpRoot, String(tmpDirCount));
  fs.mkdirSync(dir);
  return dir;
}

// The describer's switches are code and its sizes constants, so the config holds only what is still a setting.
function fakeHot(overrides = {}) {
  return {
    config: {
      models: { routes: chainsOf({ vision: 'x/haiku' }) },
      media: { maxOutputTokens: 120 },
      context: { vision: { fetchTimeoutMs: 10_000 } },
      ...loose(overrides).config,
    },
    prompts: { 'describe/picture': 'Describe this picture in one plain line.', ...loose(overrides).prompts },
  };
}

// What the describer helpers hand back: the fakes they default to, which a test that passes another one never reads.
type Opts = Record<string, Untyped>;
type ShippedConfig = { media: { video: { errorRetryMinutes: number; maxRequestTokens: number } } };
type Rig = {
  describer: ReturnType<typeof createDescriber>;
  store: ReturnType<typeof createStore>;
  llm: ReturnType<typeof fakeLlm>;
  videoFetcher: ReturnType<typeof fakeVideoFetcher>;
  imageFetcher: ReturnType<typeof fakeImageFetcher>;
  state: ReturnType<typeof fakeState>;
  hot: Untyped;
};

function pictureItem(itemId: Untyped, overrides = {}) {
  return { itemId, kind: 'image', url: 'https://cdn.discordapp.com/x/pic.png', ...overrides };
}

test('describe: missing prompts["describe/picture"] returns null without any request', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot({ prompts: { 'describe/picture': undefined } });
  const llm = fakeLlm({ text: 'a cat' });
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot, store, llm, imageFetcher });

  const result = await describer.describe('g1', pictureItem('a1'));
  assert.equal(result, null);
  assert.equal(llm.calls.length, 0);
  assert.equal(imageFetcher.calls.length, 0);
});

test('describe: a successful call downloads the picture, sends it as a data: URL, returns the trimmed text and caches it', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  const llm = fakeLlm({
    text: '  A grey cat sleeping on a couch.\nsome extra line ignored  ',
    usage: { prompt_tokens: 200 },
    estimated: 210,
  });
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot, store, llm, imageFetcher });

  const result = await describer.describe('g1', pictureItem('a1'));
  // A caption is the whole answer on one line.
  assert.equal(loose(result).text, 'A grey cat sleeping on a couch. some extra line ignored');
  assert.equal(loose(result).cached, undefined);
  assert.deepEqual(loose(result).usage, { prompt_tokens: 200 });

  const firstCall = llm.calls[0];
  const secondMessage = firstCall.messages[1];
  const firstContent = secondMessage.content[0];
  const sentUrl = firstContent.image_url.url;
  assert.equal(
    sentUrl,
    SUCCESSFUL_DOWNLOAD.dataUrl,
    'the model must receive the downloaded data: URL, never the bare Discord URL'
  );

  const cache = cacheView(store, 'g1');
  assert.equal(loose(cache).a1.text, 'A grey cat sleeping on a couch. some extra line ignored');
});

/** A prose line of `words` short words, sentence-free, so a cut can only land on a space. */
function proseLine(words: Untyped) {
  return Array.from({ length: words }, (_, i) => `mot${i % 10}é`).join(' ');
}

type SummaryKind = 'picture' | 'GIF' | 'video' | 'text';
type SummaryCall = { text: string; options: { maxChars: number; kind: SummaryKind } };

/** A fake summarizer: records each call and answers with `reply(text)`. */
function fakeSummarize(reply: (text: string) => string) {
  const calls: Array<SummaryCall> = [];
  const summarize = (text: string, options: { maxChars: number; kind: SummaryKind }) => {
    calls.push({ text, options });
    return Promise.resolve(reply(text));
  };
  return { calls, summarize };
}

type Summarize = ReturnType<typeof fakeSummarize>['summarize'];

async function describeWith(text: string, prompt?: string, summarize?: Summarize) {
  const store = createStore(memoryAt(tmpDataDir()));
  const hot = fakeHot(prompt === undefined ? {} : { prompts: { 'describe/picture': prompt } });
  const llm = fakeLlm({ text });
  const describer = createDescriber({
    hot,
    store,
    llm,
    imageFetcher: fakeImageFetcher(),
    ...(summarize ? { summarize } : {}),
  });
  const result = await describer.describe('g1', pictureItem('a1'));
  return { result, llm, store };
}

// A picture, a sticker and an emoji take 750 characters, a GIF 1,000, a video 5,000.
test('describe: a picture answer over 750 characters goes to summarize once and its result is stored', async () => {
  const answer = `${proseLine(300)} The left hand is drawn with six fingers.`;
  const summary = fakeSummarize(() => 'A street scene. The left hand is drawn with six fingers.');
  const { result, store } = await describeWith(answer, undefined, summary.summarize);
  assert.deepEqual(summary.calls, [{ text: answer, options: { maxChars: 750, kind: 'picture' } }]);
  assert.equal(loose(result).text, 'A street scene. The left hand is drawn with six fingers.');
  const cache = loose(cacheView(store, 'g1'));
  assert.equal(cache.a1.text, 'A street scene. The left hand is drawn with six fingers.');
});

// What the summarizer returns is kept whole, even over the length.
test('describe: a summary still over 750 characters is stored whole', async () => {
  const long = `${proseLine(320)} END`;
  const summary = fakeSummarize(() => long);
  const { store } = await describeWith(proseLine(400), undefined, summary.summarize);
  const cache = loose(cacheView(store, 'g1'));
  assert.equal(cache.a1.text, long);
});

// Without a summarizer the describer cuts nothing.
test('describe: without summarize a 4000-character answer is stored whole', async () => {
  const answer = proseLine(700);
  const { store } = await describeWith(answer);
  const cache = loose(cacheView(store, 'g1'));
  assert.equal(cache.a1.text, answer);
});

// A picture, a sticker and an emoji take 750 characters, a GIF 1,000, a video 5,000.
test('describe: {{maxChars}} in the describe prompt is filled with the description length', async () => {
  const { llm } = await describeWith('Une chatte grise.', 'Say it in at most {{maxChars}} characters. Keep {{other}}.');
  const [{ messages }] = llm.calls;
  assert.equal(messages[0].content, 'Say it in at most 750 characters. Keep {{other}}.');
});

test('describe: a cache hit is free -- no download, no LLM request, marked cached', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  const llm = fakeLlm({ text: 'a cat' });
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot, store, llm, imageFetcher });

  await describer.describe('g1', pictureItem('a1'));
  const second = await describer.describe('g1', pictureItem('a1'));

  assert.equal(llm.calls.length, 1, 'only the first call reached the LLM');
  assert.equal(imageFetcher.calls.length, 1, 'only the first call downloaded anything');
  assert.equal(loose(second).cached, true);
  assert.equal(loose(second).text, 'a cat');
});

// --- download-first, download failure, LLM failure --------------------

// A GIF is never described from one frame.
test('describe: a failed download is cached as a miss, costs no LLM request, and logs reason "download"', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  const llm = fakeLlm({ text: 'should never be reached' });
  const imageFetcher = fakeImageFetcher(null); // every download fails
  const describer = createDescriber({ hot, store, llm, imageFetcher });

  const { result, logs } = await withCapturedLogs(() => describer.describe('g1', pictureItem('a1', { kind: 'image' })));

  assert.equal(result, null);
  assert.equal(llm.calls.length, 0, 'a failed download must cost nothing');
  assert.equal(loose(cacheView(store, 'g1')).a1.miss, true);

  const line = logs.find((l) => l.msg === 'describe: failed');
  assert.ok(line, 'expected a "describe: failed" log line');
  assert.equal(line.kind, 'image');
  assert.equal(line.reason, 'download');
});

test('describe: a downloaded-but-failed-LLM-request is cached as a miss and logs reason "llm" with the status', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  const err = new Error('OpenRouter HTTP 400: bad request');
  loose(err).statusCode = 400;
  const llm = fakeLlm(err);
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot, store, llm, imageFetcher });

  const { result, logs } = await withCapturedLogs(() => describer.describe('g1', pictureItem('a1', { kind: 'video' })));

  assert.equal(result, null);
  assert.equal(loose(cacheView(store, 'g1')).a1.miss, true);

  const line = logs.find((l) => l.msg === 'describe: failed');
  assert.ok(line);
  assert.equal(line.kind, 'video');
  assert.equal(line.reason, 'llm-error');
  assert.equal(line.status, 400);
  assert.ok(!JSON.stringify(line).includes('description'), 'never logs the description text');
});

test('describe: a failure log never leaks the description text or a signed URL', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  const err = new Error(
    'failed fetching https://media.discordapp.net/x.png?ex=deadbeef&is=cafef00d something secret text'
  );
  const llm = fakeLlm(err);
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot, store, llm, imageFetcher });

  const { logs } = await withCapturedLogs(() => describer.describe('g1', pictureItem('a1')));

  const line = logs.find((l) => l.msg === 'describe: failed');
  assert.ok(line);
  const serialized = JSON.stringify(line);
  assert.ok(!serialized.includes('ex=deadbeef'));
  assert.ok(!serialized.includes('cafef00d'));
  assert.ok(line.detail.length <= 200);
});

test('describe: a failure is cached as a miss and not retried within the hour (download succeeds, LLM fails)', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  let nowValue = 1_000_000;
  const llm = fakeLlm(new Error('provider down'));
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot, store, llm, imageFetcher, now: () => nowValue });

  const first = await describer.describe('g1', pictureItem('a1'));
  assert.equal(first, null);
  assert.equal(llm.calls.length, 1);

  const second = await describer.describe('g1', pictureItem('a1'));
  assert.equal(second, null);
  assert.equal(llm.calls.length, 1, 'still within the miss TTL: no retry');

  nowValue += 61 * 60_000; // past the 1-hour miss TTL
  const llm2 = fakeLlm({ text: 'a cat now visible' });
  const describer2 = createDescriber({ hot, store, llm: llm2, imageFetcher: fakeImageFetcher(), now: () => nowValue });
  const third = await describer2.describe('g1', pictureItem('a1'));
  assert.equal(loose(third).text, 'a cat now visible', 'the miss expired: retried and succeeded');
});

test('describe: an empty caption is treated as a miss, not cached as a success, and logs reason "empty"', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  const llm = fakeLlm({ text: '   ' });
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot, store, llm, imageFetcher });

  const { result, logs } = await withCapturedLogs(() => describer.describe('g1', pictureItem('a1')));
  assert.equal(result, null);
  assert.equal(loose(cacheView(store, 'g1')).a1.miss, true);
  const line = logs.find((l) => l.msg === 'describe: failed');
  assert.ok(line);
  assert.equal(line.reason, 'empty');
});

/**
 * Fills the guild's media cache with old entries up to `MEDIA_CACHE_ENTRIES` (src/memory/db/media-store.ts), the cache's size.
 */
function fillCache(store: Untyped) {
  const cache = cacheView(store, 'g1');
  for (let n = Object.keys(cache).length; n < MEDIA_CACHE_ENTRIES; n += 1) cache[`old${n}`] = { text: 'old', ts: 1 };
}

// `media.cacheEntries` is the constant MEDIA_CACHE_ENTRIES, so the cache is filled to it before the next entry.
test('describe: LRU-trims the cache to media.cacheEntries, evicting the least recently used', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const llm = fakeLlm([{ text: 'one' }, { text: 'two' }, { text: 'three' }]);
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });

  await describer.describe('g1', pictureItem('a1'));
  fillCache(store);
  await describer.describe('g1', pictureItem('a2')); // evicts a1 (oldest)

  const cache = cacheView(store, 'g1');
  assert.deepEqual([Object.keys(cache).length, 'a1' in cache, 'a2' in cache], [MEDIA_CACHE_ENTRIES, false, true]);
});

test('describe: LRU access order -- re-describing (cache hit) bumps recency, protecting it from eviction', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const llm = fakeLlm([{ text: 'one' }, { text: 'two' }, { text: 'three' }]);
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });

  await describer.describe('g1', pictureItem('a1'));
  await describer.describe('g1', pictureItem('a2'));
  fillCache(store);
  await describer.describe('g1', pictureItem('a1')); // cache hit: a1 becomes most-recent
  await describer.describe('g1', pictureItem('a3')); // must evict a2, not a1

  const cache = cacheView(store, 'g1');
  assert.deepEqual(['a1' in cache, 'a2' in cache, 'a3' in cache], [true, false, true]);
});

test('describe: the media cache is persisted across store instances', async () => {
  const { dir, memoryDb } = memDataDir();
  const storeA = createStore({ dataDir: dir, memoryDb });
  const hot = fakeHot();
  const llm = fakeLlm({ text: 'a cat' });
  const describerA = createDescriber({ hot, store: storeA, llm, imageFetcher: fakeImageFetcher() });
  await describerA.describe('g1', pictureItem('a1'));
  storeA.flush();
  await storeA.flushSettled({});

  const storeB = createStore({ dataDir: dir, memoryDb });
  assert.equal(loose(cacheView(storeB, 'g1')).a1.text, 'a cat');
});

// The picture the vision model gets is the item's `previewUrl`, which the adapter sized for the platform it came from
// (tests/interfaces/discord/collect.test.ts); the core never rewrites an address by its host.
test('describe: an item with a preview url is downloaded from the preview, never from its own url', async () => {
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({
    hot: fakeHot(),
    store: createStore(memoryAt(tmpDataDir())),
    llm: fakeLlm({ text: 'a dog runs' }),
    imageFetcher,
  });
  const preview = 'https://previews.example/p/1.webp?w=194';
  await describer.describe(
    'g1',
    pictureItem('v1', { kind: 'video', url: 'https://files.example/clip.mp4', previewUrl: preview })
  );
  assert.deepEqual(
    imageFetcher.calls.map((call: { url: string }) => call.url),
    [preview]
  );
});

test('describe: an item with no preview url is downloaded from its own url exactly as given', async () => {
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({
    hot: fakeHot(),
    store: createStore(memoryAt(tmpDataDir())),
    llm: fakeLlm({ text: 'a cat' }),
    imageFetcher,
  });
  const url = 'https://cdn.discordapp.com/x/pic.png?ex=1';
  await describer.describe('g1', pictureItem('a1', { url, width: 988, height: 1306 }));
  assert.deepEqual(
    imageFetcher.calls.map((call: { url: string }) => call.url),
    [url],
    'no host rewriting and no size parameters of the core'
  );
});

// --- stickers, custom emoji, link thumbnails -------------------------

test('describe: an emoji item is downloaded as-is, never through the media proxy (cdn.discordapp.com host must survive)', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  const llm = fakeLlm({ text: 'a surprised cat face' });
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot, store, llm, imageFetcher });

  const emojiPicture = pictureItem('emoji:e1', {
    kind: 'emoji',
    url: 'https://cdn.discordapp.com/emojis/e1.webp?size=96',
  });
  await describer.describe('g1', emojiPicture);
  const firstCall = imageFetcher.calls[0];
  assert.equal(firstCall.url, 'https://cdn.discordapp.com/emojis/e1.webp?size=96');
});

test('describe: a helper request -- llm.analyzerTimeoutMs, never llm.timeoutMs, counted, purpose describe', async () => {
  const run = async (llmCfg: Untyped) => {
    const llm = fakeLlm({ text: 'a cat' });
    const describer = createDescriber({
      hot: fakeHot({ config: { llm: llmCfg } }),
      store: createStore(memoryAt(tmpDataDir())),
      llm,
      imageFetcher: fakeImageFetcher(),
    });
    await describer.describe('g1', pictureItem('a1'));
    const firstCall = llm.calls[0];
    return firstCall.options;
  };
  const tuned = await run({ timeoutMs: 90000, analyzerTimeoutMs: 12345 });
  assert.equal(tuned.timeoutMs, 12345);
  assert.equal(tuned.countAgainstDailyCap, true);
  assert.equal(tuned.purpose, 'describe');
  assert.equal(tuned.role, 'vision');
  assert.equal(tuned.maxOutputTokens, 120);
  const unset = await run({ timeoutMs: 90000 });
  assert.equal(unset.timeoutMs, roleRequestOptions({}).timeoutMs, 'the helper fallback, not the reply timeout');
});

// A GIF is never described from one frame.
test('describe: a picture request of every kind (image, video poster, link, sticker, emoji) skips the text calibration', async () => {
  const items = [
    pictureItem('a1'),
    pictureItem('a3', { kind: 'video', url: 'https://cdn.discordapp.com/x/poster.png' }),
    pictureItem('link:abcd1234', { kind: 'link', url: 'https://cdn.discordapp.com/x/thumb.jpg' }),
    pictureItem('sticker:s1', { kind: 'sticker', url: 'https://media.discordapp.net/stickers/s1.png?size=160' }),
    pictureItem('emoji:e1', { kind: 'emoji', url: 'https://cdn.discordapp.com/emojis/e1.webp?size=96' }),
  ];
  for (const item of items) {
    const llm = fakeLlm({ text: 'a cat' });
    const describer = createDescriber({
      hot: fakeHot(),
      store: createStore(memoryAt(tmpDataDir())),
      llm,
      imageFetcher: fakeImageFetcher(),
    });
    await describer.describe('g1', item);
    assert.equal(llm.calls.length, 1, item.kind);
    const firstCall = llm.calls[0];
    const secondMessage = firstCall.messages[1];
    const firstContent = secondMessage.content[0];
    assert.equal(firstContent.type, 'image_url', item.kind);
    assert.equal(
      firstCall.options.skipCalibration,
      true,
      `${item.kind}: a picture request must never feed the text calibration`
    );
  }
});

test('describe: a picture describe through the real client never reaches the calibrator, even with prompt_tokens counted', async () => {
  const hot = fakeHot({
    config: {
      llm: {
        baseUrl: 'https://openrouter.test/api/v1',
        temperature: 1,
        maxOutputTokens: 100,
        maxRequestTokens: 50_000,
        maxRequestsPerDay: 300,
        timeoutMs: 5_000,
        retries: 0,
      },
    },
  });
  const observed: Array<Untyped> = [];
  const llm = makeLlm({
    apiKey: 'k',
    getConfig: () => hot.config,
    calibrator: {
      ratio: 1,
      apply: (n: number) => n,
      observe: (raw: number, counted: number) => observed.push({ raw, counted }),
    },
    state: { data: {}, markDirty() {} },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'a cat' } }], usage: { prompt_tokens: 1500 } }),
    }),
  });
  const describer = createDescriber({
    hot,
    store: createStore(memoryAt(tmpDataDir())),
    llm,
    imageFetcher: fakeImageFetcher(),
  });

  assert.equal(loose(await describer.describe('g1', pictureItem('a1'))).text, 'a cat');
  assert.deepEqual(observed, [], 'a vision prompt count says nothing about the text ratio');
});

// --- describeMany --------------------------------------------------------

test('describeMany: caps NEW descriptions at maxNew, cache hits are free', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  const llm = fakeLlm([{ text: 'one' }, { text: 'two' }, { text: 'three' }]);
  const describer = createDescriber({ hot, store, llm, imageFetcher: fakeImageFetcher() });

  // Pre-cache "a1" so its lookup is free and does not count toward maxNew.
  await describer.describe('g1', pictureItem('a1'));

  const items = [pictureItem('a1'), pictureItem('a2'), pictureItem('a3'), pictureItem('a4')];
  const { descriptions, newCount } = await describer.describeMany('g1', items, { maxNew: 2 });

  assert.equal(newCount, 2);
  assert.equal(descriptions.size, 3, 'a1 (cached) + 2 new ones');
  assert.ok(descriptions.has('a1'));
  assert.ok(descriptions.has('a2'));
  assert.ok(descriptions.has('a3'));
  assert.ok(!descriptions.has('a4'), 'maxNew reached before a4');
});

test('describeMany: calls onCharge once per NEW request, never for a cache hit', async () => {
  const dir = tmpDataDir();
  const store = createStore(memoryAt(dir));
  const hot = fakeHot();
  const llm = fakeLlm([
    { text: 'one', usage: { prompt_tokens: 10 } },
    { text: 'two', usage: { prompt_tokens: 20 } },
  ]);
  const describer = createDescriber({ hot, store, llm, imageFetcher: fakeImageFetcher() });
  await describer.describe('g1', pictureItem('a1'));

  const charges: Array<Untyped> = [];
  await describer.describeMany('g1', [pictureItem('a1'), pictureItem('a2')], { onCharge: (r) => charges.push(r) });

  assert.equal(charges.length, 1);
  const firstChargeUsage = charges[0].usage;
  assert.equal(firstChargeUsage.prompt_tokens, 20);
});

/** A fake llm whose answers wait until `release()`: shows which requests were in flight together. */
function gatedLlm(text = 'a cat') {
  const calls: Array<Untyped> = [];
  let open: (value?: unknown) => void = () => {};
  const gate = new Promise((resolve) => {
    open = resolve;
  });
  return {
    calls,
    release: () => open(),
    complete: async (messages: Untyped, options: Untyped) => {
      calls.push({ messages, options });
      await gate;
      return { text };
    },
  };
}

test('describeMany: two concurrent calls on one new picture share one download and one request', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = gatedLlm();
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher });
  const charges = [];

  const first = describer.describeMany('g1', [pictureItem('s1', { kind: 'sticker' })], {
    onCharge: (r) => charges.push(r),
  });
  const second = describer.describeMany('g1', [pictureItem('s1', { kind: 'sticker' })], {
    onCharge: (r) => charges.push(r),
  });
  await new Promise((resolve) => setImmediate(resolve));
  llm.release();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(imageFetcher.calls.length, 1);
  assert.equal(llm.calls.length, 1);
  // A Greek caption costs a second request, so this test answers in English.
  assert.equal(a.descriptions.get('s1'), 'a cat');
  assert.equal(b.descriptions.get('s1'), 'a cat');
  assert.equal(charges.length, 1, 'the request is charged to the caller that sent it, once');
});

test('describeMany: every picked item counts toward maxNew, a failure included', async () => {
  const items = Array.from({ length: 15 }, (_, i) => pictureItem(`f${i}`));
  const failing = fakeLlm(new Error('provider down'));
  const failingRun = createDescriber({
    hot: fakeHot(),
    store: createStore(memoryAt(tmpDataDir())),
    llm: failing,
    imageFetcher: fakeImageFetcher(),
  });
  const failed = await failingRun.describeMany('g1', items, { maxNew: 6 });
  assert.equal(failing.calls.length, 6);
  assert.equal(failed.newCount, 6);
  assert.equal(failed.descriptions.size, 0);

  const empty = fakeLlm({ text: '   ' });
  const emptyRun = createDescriber({
    hot: fakeHot(),
    store: createStore(memoryAt(tmpDataDir())),
    llm: empty,
    imageFetcher: fakeImageFetcher(),
  });
  await emptyRun.describeMany('g1', items.slice(0, 10), { maxNew: 1 });
  assert.equal(empty.calls.length, 1);

  const imageFetcher = fakeImageFetcher(null);
  const noDownload = createDescriber({
    hot: fakeHot(),
    store: createStore(memoryAt(tmpDataDir())),
    llm: fakeLlm({ text: 'x' }),
    imageFetcher,
  });
  assert.equal((await noDownload.describeMany('g1', items, { maxNew: 3 })).newCount, 3);
  assert.equal(imageFetcher.calls.length, 3, 'a failed download is an attempt too');
});

test('describeMany: the picked items are described in parallel; cached captions anywhere are filled in free', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  loose(cacheView(store, 'g1')).old = { text: 'une vieille photo', ts: 1 };
  const llm = gatedLlm();
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });
  const items = [pictureItem('a1'), pictureItem('a2'), pictureItem('a3'), pictureItem('old')];

  const running = describer.describeMany('g1', items, { maxNew: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(llm.calls.length, 2, 'both picked requests are out before either answers');
  llm.release();
  const { descriptions, newCount } = await running;

  assert.equal(newCount, 2);
  assert.deepEqual([...descriptions.keys()], ['a1', 'a2', 'old'], 'in the order of the items; a3 is past maxNew');
  assert.equal(descriptions.get('old'), 'une vieille photo');
});

/** fakeLlm plus a read-only capLeft that reports `left` (and counts its reads). */
function cappedLlm(left: Untyped, responses = { text: 'a cat' }) {
  const llm = fakeLlm(responses);
  loose(llm).capReads = 0;
  loose(llm).capLeft = () => {
    loose(llm).capReads += 1;
    return typeof left === 'function' ? left() : left;
  };
  return llm;
}

test('describe: with the daily request cap spent nothing is downloaded, requested or cached', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = cappedLlm(0);
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher });

  assert.equal(await describer.describe('g1', pictureItem('a1')), null);
  const many = await describer.describeMany('g1', [pictureItem('a2'), pictureItem('a3')], { maxNew: 6 });
  assert.equal(many.newCount, 0);
  assert.equal(imageFetcher.calls.length, 0);
  assert.equal(llm.calls.length, 0);
  assert.deepEqual(Object.keys(cacheView(store, 'g1')), []);
});

test('describe: a refusal by the daily request cap caches no miss; the token rail still does', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const describer = createDescriber({
    hot: fakeHot(),
    store,
    llm: fakeLlm([new DailyCapError('day'), { text: 'a cat' }]),
    imageFetcher: fakeImageFetcher(),
  });
  const { result, logs } = await withCapturedLogs(() => describer.describe('g1', pictureItem('a1')));
  assert.equal(result, null);
  assert.equal(loose(cacheView(store, 'g1')).a1, undefined);
  assert.equal(loose(logs.find((l) => l.msg === 'describe: failed')).reason, 'daily-cap');
  assert.equal(
    loose(await describer.describe('g1', pictureItem('a1'))).text,
    'a cat',
    'described once the cap allows it'
  );

  const tokenStore = createStore(memoryAt(tmpDataDir()));
  const tokenRun = createDescriber({
    hot: fakeHot(),
    store: tokenStore,
    llm: fakeLlm(new TokenLimitError('too big')),
    imageFetcher: fakeImageFetcher(),
  });
  const token = await withCapturedLogs(() => tokenRun.describe('g1', pictureItem('a1')));
  assert.equal(loose(cacheView(tokenStore, 'g1')).a1.miss, true);
  assert.equal(loose(token.logs.find((l) => l.msg === 'describe: failed')).reason, 'token-limit');
});

// --- describeVideo -------------------------------------------------------

const VIDEO_PROMPT = 'Watch this clip and say what happens.';
// The video lengths, sizes, rates, the direct-URL sites and the processing mode are the describer's
// constants (VIDEO_FIXED of src/memory/describe.ts: a clip of at most 300 s and 14 500 000 bytes, a direct URL up to
// 3600 s at 10 tokens a second, a clip at 120, `agentic`), and the daily video cap is gone.
const VIDEO_CFG = {
  provider: { order: ['pinned'], allow_fallbacks: false },
  maxOutputTokens: 400,
  maxRequestTokens: 60_000,
  timeoutMs: 90_000,
  toolTimeoutMs: 60_000,
  sites: ['youtube.com', 'youtu.be', 'tiktok.com'],
  ytdlpPath: 'yt-dlp-test',
  ffmpegPath: 'ffmpeg-test',
  errorRetryMinutes: 60,
};

function videoHot({ video = {}, prompts = {} }: Opts = {}) {
  return {
    config: {
      models: { routes: chainsOf({ vision: 'x/haiku', video: 'x/video-model' }) },
      media: { maxOutputTokens: 120, video: { ...VIDEO_CFG, ...video } },
      context: { vision: { fetchTimeoutMs: 10_000 } },
    },
    prompts: { 'describe/picture': 'Describe this picture.', 'describe/video': VIDEO_PROMPT, ...prompts },
  };
}

// What media.video.audioMap resolves to when the config has no such key.
const AUDIO_MAP_ON = { noiseDb: -50, minSilenceSeconds: 0.5, mapBelowShare: 0.8, maxSpans: 20 };

function videoAttachment(itemId = 'v1', overrides = {}) {
  return {
    source: 'attachment',
    messageId: 'm1',
    itemId,
    kind: 'video',
    url: 'https://cdn.discordapp.com/attachments/1/2/clip.mp4?ex=secret',
    name: 'clip.mp4',
    durationSec: 12,
    bytes: 1000,
    ...overrides,
  };
}

function videoLink(itemId = 'video:url:0123456789abcdef', overrides = {}) {
  return {
    source: 'link',
    messageId: 'm1',
    itemId,
    kind: 'link',
    url: 'https://www.youtube.com/watch?v=abc',
    site: 'youtube.com',
    name: 'A title',
    durationSec: null,
    ...overrides,
  };
}

function videoDescriber({
  hot = videoHot(),
  llm = fakeLlm({ text: 'someone dances' }),
  videoFetcher = fakeVideoFetcher(),
  state = fakeState(),
  now,
  youtubeApiKey,
  summarize,
}: Opts = {}): Pick<Rig, 'describer' | 'store' | 'llm' | 'videoFetcher' | 'state' | 'hot'> {
  const store = createStore(memoryAt(tmpDataDir()));
  const describer = createDescriber({
    hot,
    store,
    llm,
    imageFetcher: fakeImageFetcher(),
    videoFetcher,
    state,
    ...(now ? { now } : {}),
    ...(youtubeApiKey !== undefined ? { youtubeApiKey } : {}),
    ...(summarize ? { summarize } : {}),
  });
  return { describer, store, llm, videoFetcher, state, hot };
}

test('describeVideo: attachment is watched through a data URL with the video settings', async () => {
  const { describer, llm, videoFetcher } = videoDescriber();
  const result = await describer.describeVideo('g1', videoAttachment());

  assert.equal(loose(result).state, 'watched');
  assert.equal(loose(result).text, 'someone dances');
  assert.equal(videoFetcher.calls.length, 1);
  const firstCall = videoFetcher.calls[0];
  assert.equal(firstCall.fn, 'fetchAttachment');
  assert.deepEqual(firstCall.options, {
    durationSec: 12,
    maxSeconds: 300,
    maxBytes: 14_500_000,
    toolTimeoutMs: 60_000,
    ffmpegPath: 'ffmpeg-test',
    audioMap: AUDIO_MAP_ON,
  });
  assert.equal(
    loose(firstCall.options).fetchTimeoutMs,
    undefined,
    'a video file is downloaded under toolTimeoutMs, not the picture fetch timeout'
  );
  assert.equal(llm.calls.length, 1);
  const callsFirstCall = llm.calls[0];
  const [system, user] = callsFirstCall.messages;
  assert.deepEqual(system, { role: 'system', content: VIDEO_PROMPT });
  assert.deepEqual(user.content, [{ type: 'video_url', video_url: { url: CLIP_DATA_URL } }]);
  const options = callsFirstCall.options;
  assert.equal(options.model, 'x/video-model');
  assert.equal(options.maxOutputTokens, 400);
  assert.equal(options.timeoutMs, 90_000);
  assert.equal(options.videoSeconds, 12);
  assert.equal(options.provider, undefined, 'a downloaded clip does not pin the provider');
  assert.equal(options.skipCalibration, true, 'a video request must never feed the text calibration');
  assert.equal(options.countAgainstDailyCap, true);
});

test('describeVideo: a direct-URL site within maxSeconds sends the public URL with the pinned provider', async () => {
  const { describer, llm, videoFetcher } = videoDescriber();
  const result = await describer.describeVideo('g1', videoLink());

  assert.equal(loose(result).state, 'watched');
  assert.deepEqual(
    videoFetcher.calls.map((c) => c.fn),
    ['probeSite']
  );
  const firstCall = videoFetcher.calls[0];
  assert.deepEqual(firstCall.options, {
    ytdlpPath: 'yt-dlp-test',
    toolTimeoutMs: 60_000,
    proxy: null,
    proxyRetryMinutes: undefined,
  });
  const callsFirstCall = llm.calls[0];
  const secondMessage = callsFirstCall.messages[1];
  assert.deepEqual(secondMessage.content, [
    { type: 'video_url', video_url: { url: 'https://www.youtube.com/watch?v=abc', processing: 'agentic' } },
  ]);
  assert.deepEqual(callsFirstCall.options.provider, VIDEO_CFG.provider);
  assert.equal(callsFirstCall.options.videoSeconds, 30);
});

test('describeVideo: a non-direct site downloads a clip; the raw URL never reaches the request', async () => {
  const { describer, llm, videoFetcher } = videoDescriber();
  const item = videoLink('video:url:aaaaaaaaaaaaaaaa', {
    url: 'https://www.tiktok.com/@someone/video/123',
    site: 'tiktok.com',
  });
  const result = await describer.describeVideo('g1', item);

  assert.equal(loose(result).state, 'watched');
  assert.deepEqual(
    videoFetcher.calls.map((c) => c.fn),
    ['probeSite', 'fetchSiteClip']
  );
  const secondCall = videoFetcher.calls[1];
  assert.deepEqual(secondCall.options, {
    ytdlpPath: 'yt-dlp-test',
    ffmpegPath: 'ffmpeg-test',
    maxSeconds: 300,
    maxBytes: 14_500_000,
    toolTimeoutMs: 60_000,
    durationSec: 30,
    proxy: null,
    proxyRetryMinutes: undefined,
    audioMap: AUDIO_MAP_ON,
  });
  const firstCall = llm.calls[0];
  const body = JSON.stringify(firstCall.messages);
  assert.ok(!body.includes('tiktok.com'), 'only the data URL is sent');
  assert.ok(body.includes(CLIP_DATA_URL));
  assert.equal(firstCall.options.provider, undefined);
  assert.equal(firstCall.options.videoSeconds, 60);
});

test('describeVideo: a direct-URL site longer than maxSeconds (or of unknown length) is clipped instead', async () => {
  for (const durationSec of [4000, null]) {
    const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec, title: null } });
    const { describer, llm } = videoDescriber({ videoFetcher });
    const result = await describer.describeVideo('g1', videoLink());
    assert.equal(loose(result).state, 'watched');
    assert.deepEqual(
      videoFetcher.calls.map((c) => c.fn),
      ['probeSite', 'fetchSiteClip']
    );
    const firstCall = llm.calls[0];
    assert.ok(!JSON.stringify(firstCall.messages).includes('youtube.com'));
    assert.equal(firstCall.options.provider, undefined);
  }
});

test('describeVideo: a cache hit is free and marked cached', async () => {
  const { describer, llm, videoFetcher } = videoDescriber();
  await describer.describeVideo('g1', videoAttachment());
  const again = await describer.describeVideo('g1', videoAttachment());

  assert.deepEqual(again, {
    state: 'watched',
    text: 'someone dances',
    watchedSeconds: 12,
    usage: null,
    estimated: 0,
    cached: true,
  });
  assert.equal(llm.calls.length, 1);
  assert.equal(videoFetcher.calls.length, 1);
});

test('describeVideo: an attachment size failure is a permanent limit, never retried', async () => {
  let t = 1_000_000;
  const videoFetcher = fakeVideoFetcher({ attachment: { ok: false, reason: 'size' } });
  const { describer, llm, store } = videoDescriber({ videoFetcher, now: () => t });

  assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'limit', reason: 'size' });
  t += 30 * 24 * 60 * 60_000;
  assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'limit', reason: 'size' });

  assert.equal(videoFetcher.calls.length, 1, 'the permanent miss is served from the cache');
  assert.equal(llm.calls.length, 0);
  assert.equal(loose(cacheView(store, 'g1'))['video:v1'].reason, 'size');
});

test('describeVideo: a download/tool/timeout failure is an error miss, retried after an hour', async () => {
  for (const reason of ['download', 'tool', 'timeout']) {
    let t = 1_000_000;
    const videoFetcher = fakeVideoFetcher({ attachment: { ok: false, reason } });
    const { describer } = videoDescriber({ videoFetcher, now: () => t });

    assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
    t += 30 * 60_000;
    assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
    assert.equal(videoFetcher.calls.length, 1, 'inside the hour the miss is served from the cache');
    t += 31 * 60_000;
    assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
    assert.equal(videoFetcher.calls.length, 2, 'after the hour it is retried');
  }
});

test('describeVideo: media.video.errorRetryMinutes sets the error-miss TTL, read at the moment of use', async () => {
  let t = 1_000_000;
  const hot = videoHot();
  hot.config.media.video.errorRetryMinutes = 30;
  const videoFetcher = fakeVideoFetcher({ attachment: { ok: false, reason: 'download' } });
  const { describer } = videoDescriber({ hot, videoFetcher, now: () => t });

  assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
  t += 29 * 60_000;
  assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
  assert.equal(videoFetcher.calls.length, 1, 'inside 30 minutes the miss is served from the cache');
  t += 2 * 60_000;
  assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
  assert.equal(videoFetcher.calls.length, 2, 'after 31 minutes it is retried');

  hot.config.media.video.errorRetryMinutes = 120;
  t += 61 * 60_000;
  await describer.describeVideo('g1', videoAttachment());
  assert.equal(videoFetcher.calls.length, 2, 'a live change applies to the next lookup');
});

test('describeVideo: without errorRetryMinutes an error miss waits exactly what config.json ships (code fallback = shipped value)', async () => {
  const shipped = JSON.parse(
    fs.readFileSync(new URL('../../../config/config.json', import.meta.url), 'utf8')
  ) as ShippedConfig;
  const mediaVideo = shipped.media.video;
  const minutes = mediaVideo.errorRetryMinutes;
  assert.ok(typeof minutes === 'number' && minutes > 0, 'config.json ships a usable retry delay');
  let t = 1_000_000;
  const hot = videoHot({ video: { errorRetryMinutes: undefined } });
  const videoFetcher = fakeVideoFetcher({ attachment: { ok: false, reason: 'download' } });
  const { describer } = videoDescriber({ hot, videoFetcher, now: () => t });

  assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
  t += minutes * 60_000 - 1;
  await describer.describeVideo('g1', videoAttachment());
  assert.equal(videoFetcher.calls.length, 1, 'just before the shipped delay the miss is served from the cache');
  t += 1;
  await describer.describeVideo('g1', videoAttachment());
  assert.equal(videoFetcher.calls.length, 2, 'once the shipped delay has passed it is retried');
});

test('describeVideo: force retries an error miss at once and logs forced: true', async () => {
  let t = 1_000_000;
  let attachment: Untyped = { ok: false, reason: 'download' };
  const videoFetcher = fakeVideoFetcher();
  const fetchAttachment = videoFetcher.fetchAttachment;
  videoFetcher.fetchAttachment = async (url, options) => {
    await fetchAttachment(url, options);
    return attachment;
  };
  const { describer, llm } = videoDescriber({ videoFetcher, now: () => t });

  assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
  t += 60_000;
  attachment = { ok: true, dataUrl: CLIP_DATA_URL, mimeType: 'video/mp4', seconds: 12, bytes: 4 };
  const { result, logs } = await withCapturedLogs(() =>
    describer.describeVideo('g1', videoAttachment(), { force: true })
  );

  assert.equal(loose(result).state, 'watched');
  assert.equal(loose(result).text, 'someone dances');
  assert.equal(videoFetcher.calls.length, 2);
  assert.equal(llm.calls.length, 1);
  const line = logs.find((l) => l.msg === 'describe: video');
  assert.equal(loose(line).forced, true);
  assert.equal(loose(line).cached, false);
  assert.ok(!JSON.stringify(logs).includes('someone dances'));
  assert.ok(!JSON.stringify(logs).includes('ex=secret'));
});

test('describeVideo: force still honours a limit miss and a watched entry', async () => {
  const limited = videoDescriber({ videoFetcher: fakeVideoFetcher({ attachment: { ok: false, reason: 'size' } }) });
  await limited.describer.describeVideo('g1', videoAttachment());
  assert.deepEqual(await limited.describer.describeVideo('g1', videoAttachment(), { force: true }), {
    state: 'limit',
    reason: 'size',
  });
  const videoFetcherCalls = limited.videoFetcher.calls;
  assert.equal(videoFetcherCalls.length, 1, 'a limit stays a limit');

  const watched = videoDescriber();
  await watched.describer.describeVideo('g1', videoAttachment());
  const again = await watched.describer.describeVideo('g1', videoAttachment(), { force: true });
  assert.equal(loose(again).cached, true);
  const watchedCalls = watched.videoFetcher.calls;
  assert.equal(watchedCalls.length, 1, 'a watched video is never re-fetched');
  const llmCalls = watched.llm.calls;
  assert.equal(llmCalls.length, 1);
});

test('describeVideo: a public-URL part carries the agentic processing; a data: URL part never does', async () => {
  const pinned = videoDescriber();
  await pinned.describer.describeVideo('g1', videoLink());
  const llmCalls = pinned.llm.calls;
  const firstLlmCallMessages = llmCalls[0].messages;
  assert.deepEqual(firstLlmCallMessages[1].content, [
    { type: 'video_url', video_url: { url: 'https://www.youtube.com/watch?v=abc', processing: 'agentic' } },
  ]);

  const clipped = videoDescriber();
  await clipped.describer.describeVideo(
    'g1',
    videoLink('video:url:aaaaaaaaaaaaaaaa', { url: 'https://www.tiktok.com/@someone/video/123', site: 'tiktok.com' })
  );
  const clippedCalls = clipped.llm.calls;
  const firstClippedCallMessages = clippedCalls[0].messages;
  assert.deepEqual(firstClippedCallMessages[1].content, [{ type: 'video_url', video_url: { url: CLIP_DATA_URL } }]);
});

// `media.video.reasoning` is the describer's constant, so the body always carries it.
test('describeVideo: the request body carries the video reasoning through the real client', async () => {
  const run = async () => {
    const hot = videoHot();
    loose(hot.config).llm = {
      baseUrl: 'https://openrouter.test/api/v1',
      temperature: 1,
      maxOutputTokens: 100,
      maxRequestTokens: 50_000,
      maxRequestsPerDay: 300,
      timeoutMs: 5_000,
      retries: 0,
    };
    const bodies: Array<Untyped> = [];
    const llm = makeLlm({
      apiKey: 'k',
      getConfig: () => hot.config,
      calibrator: { ratio: 1, apply: (n: number) => n, observe: () => {} },
      state: { data: {}, markDirty() {} },
      fetchImpl: async (url: string, init: Untyped) => {
        bodies.push(JSON.parse(loose(init).body as string));
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: 'someone dances' } }], usage: {} }),
        };
      },
    });
    const { describer } = videoDescriber({ hot, llm });
    assert.equal(loose(await describer.describeVideo('g1', videoAttachment())).state, 'watched');
    return bodies[0];
  };
  assert.deepEqual((await run()).reasoning, { effort: 'low' });
});

test('describeVideo: a forced retry and a re-watch pass media.video.reasoning too', async () => {
  let t = 1_000_000;
  let attachment: Untyped = { ok: false, reason: 'download' };
  const videoFetcher = fakeVideoFetcher();
  videoFetcher.fetchAttachment = async () => attachment;
  const hot = videoHot({ video: { reasoning: { effort: 'low' } } });
  loose(hot.prompts)['describe/rewatch'] = 'Answer {{question}} in {{maxChars}}.';
  const { describer, llm } = videoDescriber({ hot, videoFetcher, now: () => t });
  await describer.describeVideo('g1', videoAttachment());
  attachment = { ok: true, dataUrl: CLIP_DATA_URL, mimeType: 'video/mp4', seconds: 12, bytes: 4 };
  t += 60_000;
  await describer.describeVideo('g1', videoAttachment(), { force: true });
  await describer.rewatchVideo('g1', videoAttachment(), 'τι χρώμα;');
  assert.equal(llm.calls.length, 2);
  for (const call of llm.calls) assert.deepEqual(call.options.reasoning, { effort: 'low' });
});

test('describeVideo: a failed probe maps its reason like a fetch failure', async () => {
  const videoFetcher = fakeVideoFetcher({ probe: { ok: false, reason: 'tool' } });
  const { describer, llm } = videoDescriber({ videoFetcher });
  assert.deepEqual(await describer.describeVideo('g1', videoLink()), { state: 'error' });
  assert.equal(llm.calls.length, 0);
});

test('describeVideo: an LLM error (the token rail included) is an error miss', async () => {
  for (const error of [new Error('boom'), new TokenLimitError('cap')]) {
    const { describer, store } = videoDescriber({ llm: fakeLlm(error) });
    assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
    assert.equal(loose(cacheView(store, 'g1'))['video:v1'].reason, 'error');
  }
});

test('describeVideo: a refusal by the daily request cap caches no miss, so the video is watched after the reset', async () => {
  const { describer, store, videoFetcher } = videoDescriber({
    llm: fakeLlm([new DailyCapError('day'), { text: 'someone dances' }]),
  });
  const { result, logs } = await withCapturedLogs(() => describer.describeVideo('g1', videoAttachment()));
  assert.equal(result, null);
  assert.equal(loose(cacheView(store, 'g1'))['video:v1'], undefined);
  const line = logs.find((l) => l.msg === 'describe: video');
  assert.equal(loose(line).state, 'skipped');
  assert.equal(loose(line).reason, 'daily-cap');
  assert.equal(videoFetcher.calls.length, 1);
  assert.equal(loose(await describer.describeVideo('g1', videoAttachment())).state, 'watched');
});

test('describeVideo: with the daily request cap spent nothing is fetched, nothing is cached', async () => {
  const llm = cappedLlm(0);
  const { describer, store, videoFetcher } = videoDescriber({ llm });
  const { result, logs } = await withCapturedLogs(() =>
    describer.describeVideos('g1', [videoAttachment('v1'), videoLink()], { maxNew: 1 })
  );
  assert.equal(result.videos.size, 0);
  assert.equal(result.newCount, 0, 'the spent cap is no attempt');
  assert.equal(videoFetcher.calls.length, 0);
  assert.equal(llm.calls.length, 0);
  assert.deepEqual(Object.keys(cacheView(store, 'g1')), []);
  assert.ok(
    logs.filter((l) => l.msg === 'describe: video').every((l) => l.state === 'skipped' && l.reason === 'daily-cap')
  );
});

test('rewatchVideo: with the daily request cap spent nothing is fetched', async () => {
  const llm = cappedLlm(0);
  const { describer, videoFetcher } = videoDescriber({ hot: rewatchHot(), llm });
  assert.equal(await describer.rewatchVideo('g1', videoAttachment(), 'τι χρώμα;'), null);
  assert.equal(videoFetcher.calls.length, 0);
});

test('videoStateFromCache: watched, a permanent limit, or null -- a length miss that fits the cap now is no limit', () => {
  const config = { media: { video: { maxSeconds: 60 } } };
  assert.deepEqual(videoStateFromCache({ text: 'ένας χορός', ts: 1, watched: true }, config), {
    state: 'watched',
    text: 'ένας χορός',
  });
  assert.deepEqual(videoStateFromCache({ text: 'ένας χορός', ts: 1, watched: true, watchedSeconds: 300 }, config), {
    state: 'watched',
    text: 'ένας χορός',
    watchedSeconds: 300,
  });
  assert.deepEqual(videoStateFromCache({ miss: true, ts: 1, reason: 'size' }, config), {
    state: 'limit',
    reason: 'size',
  });
  assert.deepEqual(videoStateFromCache({ miss: true, ts: 1, reason: 'length', durationSec: 600 }, config), {
    state: 'limit',
    reason: 'length',
  });
  assert.equal(
    videoStateFromCache({ miss: true, ts: 1, reason: 'length', durationSec: 30 }, config),
    null,
    'fits the cap now'
  );
  assert.equal(
    videoStateFromCache({ miss: true, ts: 1, reason: 'length' }, config),
    null,
    'unknown length: one probe to learn it'
  );
  assert.equal(
    videoStateFromCache({ miss: true, ts: 1, reason: 'error' }, config),
    null,
    'an error miss is not a lasting state'
  );
  // @ts-expect-error: the test passes a missing entry on purpose, to check that it reads as no state
  assert.equal(videoStateFromCache(undefined, config), null);
  // A pinnable direct-URL link has its own, larger cap.
  const direct = {
    media: {
      video: { maxSeconds: 60, directUrlMaxSeconds: 900, provider: { order: ['p'] }, directUrlSites: ['youtube.com'] },
    },
  };
  const link = { source: 'link', url: 'https://www.youtube.com/watch?v=abc' };
  assert.equal(videoStateFromCache({ miss: true, ts: 1, reason: 'length', durationSec: 600 }, direct, link), null);
  assert.deepEqual(videoStateFromCache({ miss: true, ts: 1, reason: 'length', durationSec: 600 }, direct), {
    state: 'limit',
    reason: 'length',
  });
});

test('describeVideo: a missing prompt or a non-video item -> null without any request', async () => {
  const cases = [
    { hot: videoHot({ prompts: { 'describe/video': undefined } }), item: videoAttachment() },
    { hot: videoHot(), item: pictureItem('a1') },
  ];
  for (const { hot, item } of cases) {
    const { describer, llm, videoFetcher } = videoDescriber({ hot });
    assert.equal(await describer.describeVideo('g1', item), null);
    assert.equal(llm.calls.length, 0);
    assert.equal(videoFetcher.calls.length, 0);
  }
});

// A picture, a sticker and an emoji take 750 characters, a GIF 1,000, a video 5,000.
test('describeVideo: a 7000-character answer goes to summarize on one line with 5000 and kind video', async () => {
  const long = `  Première   scène\n\nκάποιος χορεύει\t${'mot '.repeat(1745)}fin`;
  const flat = `Première scène κάποιος χορεύει ${'mot '.repeat(1745)}fin`;
  assert.equal(flat.length, 7014);
  const summary = fakeSummarize(() => 'Première scène, puis une danse.');
  const { describer } = videoDescriber({ llm: fakeLlm({ text: long }), summarize: summary.summarize });
  const text = String(loose(await describer.describeVideo('g1', videoAttachment())).text);

  assert.deepEqual(summary.calls, [{ text: flat, options: { maxChars: 5000, kind: 'video' } }]);
  assert.equal(text, 'Première scène, puis une danse.');
});

test('describeVideo: an empty answer is an error miss', async () => {
  const { describer, store } = videoDescriber({ llm: fakeLlm({ text: '  \n ' }) });
  assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error' });
  assert.equal(loose(cacheView(store, 'g1'))['video:v1'].reason, 'error');
});

test('describeVideo: logs codes only -- never the text or a full URL', async () => {
  const { describer } = videoDescriber({ llm: fakeLlm({ text: 'a secret caption' }) });
  const { logs } = await withCapturedLogs(() => describer.describeVideo('g1', videoAttachment()));
  assert.ok(
    logs.some((line) => JSON.stringify(line).includes('describe: video')),
    'one describe: video line'
  );
  const all = JSON.stringify(logs);
  assert.ok(!all.includes('a secret caption'));
  assert.ok(!all.includes('ex=secret'));
});

test('describeVideo: two concurrent calls for one video send one request', async () => {
  const { describer, llm, videoFetcher } = videoDescriber();
  const [a, b] = await Promise.all([
    describer.describeVideo('g1', videoAttachment()),
    describer.describeVideo('g1', videoAttachment()),
  ]);
  assert.equal(loose(a).state, 'watched');
  assert.equal(loose(b).state, 'watched');
  assert.equal(llm.calls.length, 1);
  assert.equal(videoFetcher.calls.length, 1);
});

// --- describeVideos ------------------------------------------------------

test('describeVideos: caps NEW requests at maxNew; cache hits and limit states are free', async () => {
  const { describer, llm, store } = videoDescriber({
    llm: fakeLlm([{ text: 'one' }, { text: 'two' }, { text: 'three' }]),
  });
  await describer.describeVideo('g1', videoAttachment('v1'));
  loose(cacheView(store, 'g1'))['video:v0'] = {
    miss: true,
    ts: Date.now(),
    reason: 'length',
    durationSec: 600,
  };

  const items = [videoAttachment('v0'), videoAttachment('v1'), videoAttachment('v2'), videoAttachment('v3')];
  const { videos, newCount } = await describer.describeVideos('g1', items, { maxNew: 1 });

  assert.equal(newCount, 1);
  assert.equal(llm.calls.length, 2);
  assert.deepEqual(videos.get('v0'), { state: 'limit', reason: 'length' });
  assert.equal(videos.get('v1').text, 'one');
  assert.equal(videos.get('v2').text, 'two');
  assert.ok(!videos.has('v3'), 'maxNew reached: v3 is neither watched nor cached');
});

test('describeVideos: past maxNew an already-watched video still comes from the cache', async () => {
  const { describer, llm } = videoDescriber({ llm: fakeLlm([{ text: 'old' }, { text: 'new' }]) });
  await describer.describeVideo('g1', videoAttachment('old'));

  const { videos, newCount } = await describer.describeVideos('g1', [videoAttachment('new'), videoAttachment('old')], {
    maxNew: 1,
  });
  assert.equal(newCount, 1);
  assert.equal(llm.calls.length, 2);
  assert.equal(videos.get('new').text, 'new');
  assert.equal(videos.get('old').text, 'old');
});

test('describeVideos: onCharge fires once per sent request, never for a cache hit or a failed fetch (which still counts as an attempt)', async () => {
  let n = 0;
  const videoFetcher = fakeVideoFetcher();
  videoFetcher.fetchAttachment = async (url) => {
    n += 1;
    return url.includes('broken')
      ? { ok: false, reason: 'download' }
      : { ok: true, dataUrl: CLIP_DATA_URL, mimeType: 'video/mp4', seconds: 5, bytes: 4 };
  };
  const { describer } = videoDescriber({
    llm: fakeLlm([
      { text: 'one', usage: { prompt_tokens: 9 } },
      { text: 'two', usage: { prompt_tokens: 11 } },
    ]),
    videoFetcher,
  });
  await describer.describeVideo('g1', videoAttachment('v1'));

  const charges: Array<Untyped> = [];
  const items = [
    videoAttachment('v1'),
    videoAttachment('vb', { url: 'https://cdn.discordapp.com/broken.mp4' }),
    videoAttachment('v2'),
  ];
  const { videos, newCount } = await describer.describeVideos('g1', items, { onCharge: (r) => charges.push(r) });

  assert.equal(newCount, 2, 'the failed fetch and the sent request are both attempts; the cache hit is not');
  assert.equal(charges.length, 1);
  const firstChargeUsage = charges[0].usage;
  assert.equal(firstChargeUsage.prompt_tokens, 11);
  assert.deepEqual(videos.get('vb'), { state: 'error' });
  assert.equal(n, 3);
});

test('describeVideos: a failed fetch counts toward maxNew -- with maxNew 1 the next uncached item is never attempted', async () => {
  const videoFetcher = fakeVideoFetcher({ attachment: { ok: false, reason: 'timeout' } });
  const { describer, llm } = videoDescriber({ videoFetcher });

  const { videos, newCount } = await describer.describeVideos('g1', [videoAttachment('v1'), videoAttachment('v2')], {
    maxNew: 1,
  });

  assert.equal(newCount, 1);
  assert.equal(videoFetcher.calls.length, 1, 'v2 is never fetched');
  const firstCall = videoFetcher.calls[0];
  assert.equal(firstCall.url, videoAttachment('v1').url);
  assert.equal(llm.calls.length, 0);
  assert.deepEqual(videos.get('v1'), { state: 'error' });
  assert.ok(!videos.has('v2'));
});

test('describeVideo: without a usable provider object a direct-URL site is downloaded, never sent by public URL', async () => {
  for (const provider of [null, undefined, 'google-ai-studio', ['pinned']]) {
    const { describer, llm, videoFetcher } = videoDescriber({ hot: videoHot({ video: { provider } }) });
    const result = await describer.describeVideo('g1', videoLink());

    assert.equal(loose(result).state, 'watched');
    assert.deepEqual(
      videoFetcher.calls.map((c) => c.fn),
      ['probeSite', 'fetchSiteClip'],
      `provider ${JSON.stringify(provider)}`
    );
    const firstCall = llm.calls[0];
    const body = JSON.stringify(firstCall.messages);
    assert.ok(!body.includes('youtube.com'), 'only the data URL is sent');
    assert.ok(body.includes(CLIP_DATA_URL));
    assert.equal(firstCall.options.provider, undefined);
  }
});

// --- the link chain: yt-dlp, then the YouTube probe, then the unknown-duration switch ---

const TIKTOK = { url: 'https://www.tiktok.com/@someone/video/123', site: 'tiktok.com' };
const PROBE_FAILED = { ok: false, reason: 'download' };
const LINK_KEY = 'video:video:url:0123456789abcdef';

test('describeVideo: yt-dlp fails on YouTube -> the page probe gives the duration -> the URL goes out pinned', async () => {
  const videoFetcher = fakeVideoFetcher({ probe: PROBE_FAILED, youtube: { ok: true, durationSec: 42 } });
  const { describer, llm } = videoDescriber({ videoFetcher, youtubeApiKey: 'test-key' });

  const result = await describer.describeVideo('g1', videoLink());

  assert.equal(loose(result).state, 'watched');
  assert.deepEqual(
    videoFetcher.calls.map((c) => c.fn),
    ['probeSite', 'probeYoutube']
  );
  const secondCall = videoFetcher.calls[1];
  assert.equal(secondCall.url, 'https://www.youtube.com/watch?v=abc');
  assert.deepEqual(secondCall.options, { fetchTimeoutMs: 10_000, apiKey: 'test-key' });
  const firstCall = llm.calls[0];
  const secondMessage = firstCall.messages[1];
  assert.deepEqual(secondMessage.content, [
    { type: 'video_url', video_url: { url: 'https://www.youtube.com/watch?v=abc', processing: 'agentic' } },
  ]);
  assert.deepEqual(firstCall.options.provider, VIDEO_CFG.provider);
  assert.equal(firstCall.options.videoSeconds, 42);
});

test('describeVideo: the YouTube probe runs only when yt-dlp failed and only for a YouTube URL', async () => {
  const ok = fakeVideoFetcher({ youtube: { ok: true, durationSec: 42 } });
  await videoDescriber({ videoFetcher: ok }).describer.describeVideo('g1', videoLink());
  assert.deepEqual(
    ok.calls.map((c) => c.fn),
    ['probeSite']
  );

  const tiktok = fakeVideoFetcher({ probe: PROBE_FAILED, youtube: { ok: true, durationSec: 42 } });
  const { describer, llm } = videoDescriber({ videoFetcher: tiktok });
  assert.deepEqual(await describer.describeVideo('g1', videoLink('video:url:bbbbbbbbbbbbbbbb', TIKTOK)), {
    state: 'error',
  });
  assert.deepEqual(
    tiktok.calls.map((c) => c.fn),
    ['probeSite']
  );
  assert.equal(llm.calls.length, 0);
});

test('describeVideo: every probe failed and directUrlUnknownDuration off (or not exactly true) -> error miss, no request', async () => {
  for (const directUrlUnknownDuration of [false, undefined, 'true', 1]) {
    const videoFetcher = fakeVideoFetcher({ probe: PROBE_FAILED });
    const { describer, llm, store } = videoDescriber({
      videoFetcher,
      hot: videoHot({ video: { directUrlUnknownDuration } }),
    });

    assert.deepEqual(
      await describer.describeVideo('g1', videoLink()),
      { state: 'error' },
      String(directUrlUnknownDuration)
    );
    assert.deepEqual(
      videoFetcher.calls.map((c) => c.fn),
      ['probeSite', 'probeYoutube']
    );
    assert.equal(llm.calls.length, 0);
    assert.equal(loose(cacheView(store, 'g1'))[LINK_KEY].reason, 'error');
  }
});

test('describeVideo: directUrlUnknownDuration never sends a non-direct site or an unpinned URL', async () => {
  const on = videoHot({ video: { directUrlUnknownDuration: true } });
  const first = videoDescriber({ videoFetcher: fakeVideoFetcher({ probe: PROBE_FAILED }), hot: on });
  assert.deepEqual(await first.describer.describeVideo('g1', videoLink('video:url:bbbbbbbbbbbbbbbb', TIKTOK)), {
    state: 'error',
  });
  const llmCalls = first.llm.calls;
  assert.equal(llmCalls.length, 0);

  const second = videoDescriber({
    videoFetcher: fakeVideoFetcher({ probe: PROBE_FAILED }),
    hot: videoHot({ video: { directUrlUnknownDuration: true, provider: null } }),
  });
  assert.deepEqual(await second.describer.describeVideo('g1', videoLink()), { state: 'error' });
  const secondCalls = second.llm.calls;
  assert.equal(secondCalls.length, 0);
});

test('describeVideo: longer than maxSeconds and the clip fails -> a permanent length limit, never retried', async () => {
  // A YouTube link is sent as a URL up to the constant 3600 s, so the long video here is longer than that.
  const setups = [
    { probe: { ok: true, durationSec: 4000, title: null } },
    { probe: PROBE_FAILED, youtube: { ok: true, durationSec: 4000 } },
  ];
  for (const setup of setups) {
    for (const reason of ['download', 'tool', 'timeout', 'size']) {
      let t = 1_000_000;
      const videoFetcher = fakeVideoFetcher({ ...setup, clip: { ok: false, reason } });
      const { describer, llm, store } = videoDescriber({ videoFetcher, now: () => t });

      assert.deepEqual(await describer.describeVideo('g1', videoLink()), { state: 'limit', reason: 'length' });
      assert.equal(loose(cacheView(store, 'g1'))[LINK_KEY].reason, 'length');
      const fetches = videoFetcher.calls.length;
      t += 30 * 24 * 60 * 60_000;
      assert.deepEqual(await describer.describeVideo('g1', videoLink()), { state: 'limit', reason: 'length' });
      assert.equal(videoFetcher.calls.length, fetches, 'the permanent miss is served from the cache');
      assert.equal(llm.calls.length, 0);
    }
  }
});

test('describeVideo: a clip failure of a video within maxSeconds (or of unknown length) stays an error miss', async () => {
  for (const durationSec of [30, null]) {
    const videoFetcher = fakeVideoFetcher({
      probe: { ok: true, durationSec, title: null },
      clip: { ok: false, reason: 'download' },
    });
    const { describer } = videoDescriber({ videoFetcher });
    assert.deepEqual(await describer.describeVideo('g1', videoLink('video:url:bbbbbbbbbbbbbbbb', TIKTOK)), {
      state: 'error',
    });
  }
});

// --- directUrlMaxSeconds and re-evaluated length misses ------------------

test('describeVideo: a direct-URL link of 120 s (within directUrlMaxSeconds) goes out pinned with videoSeconds 120', async () => {
  const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec: 120, title: null } });
  const { describer, llm } = videoDescriber({ videoFetcher });
  assert.equal(loose(await describer.describeVideo('g1', videoLink())).state, 'watched');
  assert.deepEqual(
    videoFetcher.calls.map((c) => c.fn),
    ['probeSite']
  );
  const firstCall = llm.calls[0];
  const secondMessage = firstCall.messages[1];
  assert.deepEqual(secondMessage.content, [
    { type: 'video_url', video_url: { url: 'https://www.youtube.com/watch?v=abc', processing: 'agentic' } },
  ]);
  assert.deepEqual(firstCall.options.provider, VIDEO_CFG.provider);
  assert.equal(firstCall.options.videoSeconds, 120);
});

test('describeVideo: a pinned YouTube link with a playlist goes out by its canonical watch URL', async () => {
  const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec: 120, title: null } });
  const { describer, llm } = videoDescriber({ videoFetcher });
  const link = videoLink(undefined, { url: 'https://www.youtube.com/watch?v=abc&list=OLAK5uy_xyz&si=track' });
  assert.equal(loose(await describer.describeVideo('g1', link)).state, 'watched');
  const firstCall = videoFetcher.calls[0];
  assert.equal(firstCall.url, link.url, 'the probe still gets the link as posted');
  const callsFirstCall = llm.calls[0];
  const secondMessage = callsFirstCall.messages[1];
  assert.deepEqual(secondMessage.content, [
    { type: 'video_url', video_url: { url: 'https://www.youtube.com/watch?v=abc', processing: 'agentic' } },
  ]);
});

// A clip is at most the constant 300 s, so the link here is 400 s long.
test('describeVideo: a 400 s non-direct link whose clip fails stores a length miss with durationSec 400', async () => {
  const videoFetcher = fakeVideoFetcher({
    probe: { ok: true, durationSec: 400, title: null },
    clip: { ok: false, reason: 'download' },
  });
  const { describer, store } = videoDescriber({ videoFetcher, now: () => 7_000 });
  const item = videoLink('video:url:bbbbbbbbbbbbbbbb', TIKTOK);
  assert.deepEqual(await describer.describeVideo('g1', item), { state: 'limit', reason: 'length' });
  assert.deepEqual(loose(cacheView(store, 'g1'))['video:video:url:bbbbbbbbbbbbbbbb'], {
    miss: true,
    ts: 7_000,
    reason: 'length',
    durationSec: 400,
  });
  // Still over maxSeconds for a non-direct site: served from the cache, no new fetch.
  assert.deepEqual(await describer.describeVideo('g1', item), { state: 'limit', reason: 'length' });
  assert.equal(videoFetcher.calls.length, 2);
});

// The caps are constants (300 s for a clip), so a miss stored under a lower cap is the case that is re-read.
test('describeVideo: a cached length miss is re-read against the caps of today (300 s for a non-direct site)', async () => {
  const { describer, store, videoFetcher } = videoDescriber();
  const item = videoLink('video:url:bbbbbbbbbbbbbbbb', TIKTOK);
  const miss = (durationSec: Untyped) => ({ miss: true, ts: 1, reason: 'length', durationSec });
  loose(cacheView(store, 'g1'))['video:video:url:bbbbbbbbbbbbbbbb'] = miss(400);
  assert.deepEqual(await describer.describeVideo('g1', item), { state: 'limit', reason: 'length' });
  assert.equal(videoFetcher.calls.length, 0);
  loose(cacheView(store, 'g1'))['video:video:url:bbbbbbbbbbbbbbbb'] = miss(120);
  assert.equal(loose(await describer.describeVideo('g1', item)).state, 'watched');
  assert.equal(videoFetcher.calls.length, 2);
});

test('describeVideo: every video request carries media.video.maxRequestTokens as its own pre-flight cap', async () => {
  const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec: 180, title: null } });
  const { describer, llm } = videoDescriber({ videoFetcher });
  assert.equal(loose(await describer.describeVideo('g1', videoLink())).state, 'watched');
  const firstCall = llm.calls[0];
  assert.equal(firstCall.options.videoSeconds, 180, '180 s is within directUrlMaxSeconds: sent pinned');
  assert.deepEqual(firstCall.options.provider, VIDEO_CFG.provider);
  assert.equal(firstCall.options.maxRequestTokens, 60_000);

  const clip = videoDescriber();
  await clip.describer.describeVideo('g1', videoAttachment());
  const llmCalls = clip.llm.calls;
  const firstLlmCallOptions = llmCalls[0].options;
  assert.equal(firstLlmCallOptions.maxRequestTokens, 60_000, 'a downloaded clip too');
});

// The rates are constants (10 tokens a second for an agentic URL), so the global cap is set low enough for a
// 3000 s link to pass the video cap of 60 000 and fail the global one of 30 000.
test('describeVideo: a 3000 s direct-URL video passes the video cap through the real client, while the 30 000 global cap alone would refuse it', async () => {
  const hot = videoHot();
  const { llm, bodies } = realVideoLlm(hot);
  loose(hot.config).llm.maxRequestTokens = 30_000;
  const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec: 3000, title: null } });
  const { describer } = videoDescriber({ hot, llm, videoFetcher });

  assert.equal(loose(await describer.describeVideo('g1', videoLink())).state, 'watched');
  assert.equal(bodies.length, 1);

  const messages = [
    { role: 'system', content: VIDEO_PROMPT },
    { role: 'user', content: [{ type: 'video_url', video_url: { url: 'https://www.youtube.com/watch?v=abc' } }] },
  ];
  await assert.rejects(
    llm.complete(messages, { videoSeconds: 3000, videoTokensPerSecond: 10, skipCalibration: true }),
    (err) => err instanceof TokenLimitError
  );
  assert.equal(bodies.length, 1, 'the refused request never left the process');
});
test('describeVideo: a cached length miss with durationSec null or absent (an older entry) is retried', async () => {
  for (const extra of [{ durationSec: null }, {}]) {
    const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec: 120, title: null } });
    const { describer, store, llm } = videoDescriber({ videoFetcher });
    loose(cacheView(store, 'g1'))[LINK_KEY] = {
      miss: true,
      ts: 1,
      reason: 'length',
      ...extra,
    };
    assert.equal(loose(await describer.describeVideo('g1', videoLink())).state, 'watched', JSON.stringify(extra));
    assert.deepEqual(
      videoFetcher.calls.map((c) => c.fn),
      ['probeSite']
    );
    assert.equal(llm.calls.length, 1);
    assert.equal(loose(cacheView(store, 'g1'))[LINK_KEY].watched, true);
  }
});

// --- directUrlTokensPerSecond: the estimate of an agentic public-URL request ---

/** A real client (fake fetch) over `hot`, recording every request body that left the process. */
function realVideoLlm(hot: Untyped) {
  hot.config.llm = {
    baseUrl: 'https://openrouter.test/api/v1',
    maxOutputTokens: 100,
    maxRequestTokens: 50_000,
    maxRequestsPerDay: 300,
    timeoutMs: 5_000,
    retries: 0,
  };
  const bodies: Array<Untyped> = [];
  const llm = makeLlm({
    apiKey: 'k',
    getConfig: () => hot.config,
    calibrator: { ratio: 1, apply: (n: number) => n, observe: () => {} },
    state: { data: {}, markDirty() {} },
    fetchImpl: async (url: string, init: Untyped) => {
      bodies.push(JSON.parse(loose(init).body as string));
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'someone talks' } }], usage: {} }),
      };
    },
  });
  return { llm, bodies };
}

test('describeVideo: a pinned agentic link of 3289 s goes out by URL, estimated at directUrlTokensPerSecond under maxRequestTokens', async () => {
  const hot = videoHot();
  const { llm, bodies } = realVideoLlm(hot);
  const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec: 3289, title: null } });
  const { describer } = videoDescriber({ hot, llm, videoFetcher });

  const result = await describer.describeVideo('g1', videoLink());

  assert.equal(loose(result).state, 'watched');
  assert.ok(loose(result).estimated >= 32_890 && loose(result).estimated < 60_000, String(loose(result).estimated));
  assert.deepEqual(
    videoFetcher.calls.map((c) => c.fn),
    ['probeSite']
  );
  assert.equal(bodies.length, 1);
  const firstBodyMessages = bodies[0].messages;
  assert.deepEqual(firstBodyMessages[1].content, [
    { type: 'video_url', video_url: { url: 'https://www.youtube.com/watch?v=abc', processing: 'agentic' } },
  ]);
  assert.deepEqual(bodies[0].provider, VIDEO_CFG.provider);
});

/** Which route a pinnable link of `durationSec` takes: 'url' (sent pinned) or 'clip'. */
async function linkRoute(durationSec: Untyped) {
  const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec, title: null } });
  const { describer, llm } = videoDescriber({ videoFetcher });
  await describer.describeVideo('g1', videoLink());
  const firstCall = llm.calls[0];
  const secondMessage = firstCall.messages[1];
  const firstContent = secondMessage.content[0];
  const pinned = firstContent.video_url.url === 'https://www.youtube.com/watch?v=abc';
  return pinned ? 'url' : 'clip';
}

test('describeVideo: an agentic pinnable link is capped at directUrlMaxSeconds alone', async () => {
  assert.equal(await linkRoute(3600), 'url');
  assert.equal(await linkRoute(3601), 'clip');
});

// `media.video.tokensPerSecond` is the constant 120.
test('describeVideo: a data-URL clip is still estimated at tokensPerSecond', async () => {
  const hot = videoHot();
  const { llm, bodies } = realVideoLlm(hot);
  const { describer } = videoDescriber({ hot, llm });
  const watched = await describer.describeVideo('g1', videoAttachment());
  assert.equal(loose(watched).state, 'watched');
  assert.ok(loose(watched).estimated >= 12 * 120, String(loose(watched).estimated));
  assert.equal(bodies.length, 1);

  const attachment = videoDescriber();
  await attachment.describer.describeVideo('g1', videoAttachment());
  const llmCalls = attachment.llm.calls;
  const firstLlmCallOptions = llmCalls[0].options;
  assert.equal(firstLlmCallOptions.videoTokensPerSecond, undefined);

  const siteClip = videoDescriber();
  await siteClip.describer.describeVideo('g1', videoLink('video:url:bbbbbbbbbbbbbbbb', TIKTOK));
  const siteClipCalls = siteClip.llm.calls;
  const firstSiteClipCallMessages = siteClipCalls[0].messages;
  const secondFirstSiteClipCallMessageContent = firstSiteClipCallMessages[1].content;
  const firstSecondFirstSiteClipCallMessageContentVideoUrl = secondFirstSiteClipCallMessageContent[0].video_url;
  assert.equal(firstSecondFirstSiteClipCallMessageContentVideoUrl.url, CLIP_DATA_URL);
  const firstSiteClipCallOptions = siteClipCalls[0].options;
  assert.equal(firstSiteClipCallOptions.videoTokensPerSecond, undefined);
});

test('describeVideo: cached length misses of 2719 s and 570 s pinned links are retried under the 3600 s cap, not served', async () => {
  for (const durationSec of [2719, 570]) {
    const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec, title: null } });
    const { describer, store, llm } = videoDescriber({ videoFetcher });
    loose(cacheView(store, 'g1'))[LINK_KEY] = {
      miss: true,
      ts: 1,
      reason: 'length',
      durationSec,
    };

    const result = await describer.describeVideo('g1', videoLink());

    assert.equal(loose(result).state, 'watched', String(durationSec));
    assert.deepEqual(
      videoFetcher.calls.map((c) => c.fn),
      ['probeSite']
    );
    const firstCall = llm.calls[0];
    const secondMessage = firstCall.messages[1];
    const firstContent = secondMessage.content[0];
    assert.equal(firstContent.video_url.url, 'https://www.youtube.com/watch?v=abc');
    assert.equal(firstCall.options.videoSeconds, durationSec);
    assert.equal(firstCall.options.videoTokensPerSecond, 10);
    assert.equal(loose(cacheView(store, 'g1'))[LINK_KEY].watched, true);
  }
});

// The direct-URL cap (3600 s) and its rate (10 tokens a second) are the describer's constants; the request cap
// is still config.json's.
test('describeVideo: the direct-URL cap at the agentic rate stays within the maxRequestTokens config.json ships', async () => {
  const shipped = JSON.parse(
    fs.readFileSync(new URL('../../../config/config.json', import.meta.url), 'utf8')
  ) as ShippedConfig;
  const prompt = fs.readFileSync(new URL('../../../prompts/describe/video.md', import.meta.url), 'utf8');
  const { maxRequestTokens } = shipped.media.video;
  const hot = videoHot({ video: { maxRequestTokens }, prompts: { 'describe/video': prompt } });
  const { llm: client, bodies } = realVideoLlm(hot);
  const options: Array<Untyped> = [];
  const llm = {
    ...client,
    complete: (messages: Untyped, opts: Untyped) => {
      options.push(opts);
      return client.complete(messages, opts);
    },
  };
  const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec: 3600, title: null } });
  const { describer } = videoDescriber({ hot, llm, videoFetcher });

  const watched = await describer.describeVideo('g1', videoLink());

  assert.equal(loose(watched).state, 'watched');
  assert.deepEqual(
    videoFetcher.calls.map((c) => c.fn),
    ['probeSite'],
    'the longest direct-URL video is not clipped'
  );
  assert.equal(bodies.length, 1, 'the token rail let the request through');
  const firstBodyMessages = bodies[0].messages;
  const secondFirstBodyMessageContent = firstBodyMessages[1].content;
  const firstSecondFirstBodyMessageContentVideoUrl = secondFirstBodyMessageContent[0].video_url;
  assert.equal(firstSecondFirstBodyMessageContentVideoUrl.url, videoLink().url, 'sent by its public URL');
  assert.equal(options[0].videoSeconds, 3600);
  assert.equal(options[0].videoTokensPerSecond, 10);
  assert.ok(loose(watched).estimated >= 3600 * 10, String(loose(watched).estimated));
  assert.ok(loose(watched).estimated < maxRequestTokens, String(loose(watched).estimated));
});
// The clip length (300 s) and its rate (120 tokens a second) are the describer's constants.
test('describeVideo: a clip of the longest length at its rate plus the shipped prompt stays under media.video.maxRequestTokens', async () => {
  const shipped = JSON.parse(
    fs.readFileSync(new URL('../../../config/config.json', import.meta.url), 'utf8')
  ) as ShippedConfig;
  const prompt = fs.readFileSync(new URL('../../../prompts/describe/video.md', import.meta.url), 'utf8');
  const { maxRequestTokens } = shipped.media.video;
  const hot = videoHot({ video: { maxRequestTokens }, prompts: { 'describe/video': prompt } });
  const { llm, bodies } = realVideoLlm(hot);
  const videoFetcher = fakeVideoFetcher({
    attachment: { ok: true, dataUrl: CLIP_DATA_URL, mimeType: 'video/mp4', seconds: 300, bytes: 4 },
  });
  const { describer } = videoDescriber({ hot, llm, videoFetcher });

  const watched = await describer.describeVideo('g1', videoAttachment('v1', { durationSec: 300 }));

  assert.equal(loose(watched).state, 'watched');
  assert.equal(bodies.length, 1, 'the token rail let the request through');
  assert.ok(loose(watched).estimated >= 300 * 120, String(loose(watched).estimated));
  assert.ok(loose(watched).estimated < maxRequestTokens, String(loose(watched).estimated));
});
test('rewatchVideo: a pinned agentic link passes directUrlTokensPerSecond like a watch; a clip does not', async () => {
  const pinned = videoDescriber({
    hot: rewatchHot(),
    videoFetcher: fakeVideoFetcher({ probe: { ok: true, durationSec: 3289, title: null } }),
    llm: fakeLlm({ text: 'rouge' }),
  });
  assert.equal(loose(await pinned.describer.rewatchVideo('g1', videoLink(), 'τι λέει;')).text, 'rouge');
  const llmCalls = pinned.llm.calls;
  const firstLlmCallOptions = llmCalls[0].options;
  assert.equal(firstLlmCallOptions.videoSeconds, 3289);
  assert.equal(firstLlmCallOptions.videoTokensPerSecond, 10);

  const clip = videoDescriber({ hot: rewatchHot(), llm: fakeLlm({ text: 'rouge' }) });
  await clip.describer.rewatchVideo('g1', videoAttachment(), 'τι λέει;');
  const clipCalls = clip.llm.calls;
  const firstClipCallOptions = clipCalls[0].options;
  assert.equal(firstClipCallOptions.videoTokensPerSecond, undefined);

  const hot = rewatchHot();
  const { llm, bodies } = realVideoLlm(hot);
  const real = videoDescriber({
    hot,
    llm,
    videoFetcher: fakeVideoFetcher({ probe: { ok: true, durationSec: 3289, title: null } }),
  });
  assert.equal(loose(await real.describer.rewatchVideo('g1', videoLink(), 'τι λέει;')).text, 'someone talks');
  assert.equal(bodies.length, 1);
});

// --- account length: media.video.summaryChars ------------------------------

// A picture, a sticker and an emoji take 750 characters, a GIF 1,000, a video 5,000.
test('describeVideo: {{maxChars}} of describe-video is filled with the video length', async () => {
  const hot = videoHot({ prompts: { 'describe/video': 'Summarise in at most {{maxChars}} characters.' } });
  const { describer, llm } = videoDescriber({ hot, llm: fakeLlm({ text: 'Première scène.' }) });
  await describer.describeVideo('g1', videoAttachment());
  const [{ messages }] = llm.calls;
  assert.equal(messages[0].content, 'Summarise in at most 5000 characters.');
});

// --- rewatchVideo: the second look on a question ---------------------------------

const REWATCH_PROMPT = 'Question: {{question}}. At most {{maxChars}} characters.';
// The second look has no daily cap, and its answer takes the length of its media.
const REWATCH_CFG = { maxOutputTokens: 600 };

function rewatchHot({ video = {}, rewatch = {}, prompts = {} }: Opts = {}) {
  return videoHot({
    video: { rewatch: { ...REWATCH_CFG, ...rewatch }, ...video },
    prompts: { 'describe/rewatch': REWATCH_PROMPT, ...prompts },
  });
}

function clock(start = Date.parse('2026-09-23T12:00:00Z')) {
  let t = start;
  const now = () => t;
  now.advance = (ms: number) => {
    t += ms;
  };
  return now;
}

// A picture, a sticker and an emoji take 750 characters, a GIF 1,000, a video 5,000.
test('rewatchVideo: one fetch and one video request with the question and answerChars filled', async () => {
  const now = clock();
  const { describer, llm, videoFetcher, store } = videoDescriber({
    hot: rewatchHot(),
    llm: fakeLlm({ text: '  la voiture   est rouge ' }),
    now,
  });

  const result = await describer.rewatchVideo('g1', videoAttachment(), 'De quelle couleur est la voiture ?');

  assert.deepEqual(result, { question: 'De quelle couleur est la voiture ?', text: 'la voiture est rouge' });
  assert.equal(videoFetcher.calls.length, 1);
  const firstCall = videoFetcher.calls[0];
  assert.equal(firstCall.fn, 'fetchAttachment');
  assert.equal(llm.calls.length, 1);
  const callsFirstCall = llm.calls[0];
  const [system, user] = callsFirstCall.messages;
  assert.equal(system.content, 'Question: De quelle couleur est la voiture ?. At most 5000 characters.');
  assert.deepEqual(user.content, [
    { type: 'text', text: 'De quelle couleur est la voiture ?' },
    { type: 'video_url', video_url: { url: CLIP_DATA_URL } },
  ]);
  const options = callsFirstCall.options;
  assert.equal(options.model, 'x/video-model', 'the second look uses the video model (the video chain)');
  assert.equal(options.maxOutputTokens, 600);
  assert.equal(options.maxRequestTokens, 60_000);
  assert.equal(options.videoSeconds, 12);
  assert.equal(options.skipCalibration, true);
  assert.equal(options.countAgainstDailyCap, true);
  const keys = Object.keys(cacheView(store, 'g1')).filter((k) => k.startsWith('video:v1:q:'));
  assert.equal(keys.length, 1);
  assert.equal(loose(cacheView(store, 'g1'))[keys[0]].answer, 'la voiture est rouge');
});

test('rewatchVideo: the persisted answer key keeps its shape (lower-cased, collapsed, sha1 prefix)', async () => {
  const { describer, store } = videoDescriber({ hot: rewatchHot(), llm: fakeLlm({ text: 'rouge' }) });
  await describer.rewatchVideo('g1', videoAttachment(), '  De quelle   COULEUR ? ');
  const digest = createHash('sha1').update('de quelle couleur ?').digest('hex').slice(0, 16);
  assert.equal(loose(cacheView(store, 'g1'))[`video:v1:q:${digest}`].answer, 'rouge');
});

test('rewatchVideo: the same question within an hour is free; after an hour it is asked again', async () => {
  const now = clock();
  const { describer, llm, videoFetcher } = videoDescriber({
    hot: rewatchHot(),
    llm: fakeLlm({ text: 'rouge' }),
    now,
  });

  await describer.rewatchVideo('g1', videoAttachment(), 'Quelle couleur ?');
  now.advance(59 * 60_000);
  const again = await describer.rewatchVideo('g1', videoAttachment(), '  quelle   COULEUR ? ');
  assert.equal(loose(again).text, 'rouge');
  assert.equal(videoFetcher.calls.length, 1, 'a cached answer costs no fetch');
  assert.equal(llm.calls.length, 1);

  now.advance(2 * 60_000);
  await describer.rewatchVideo('g1', videoAttachment(), 'Quelle couleur ?');
  assert.equal(videoFetcher.calls.length, 2, 'past an hour the answer is stale');
  assert.equal(llm.calls.length, 2);
});

test('rewatchVideo: a failure is not cached -- the next call fetches again', async () => {
  const llm = fakeLlm([new Error('boom'), { text: 'rouge' }]);
  const { describer, videoFetcher, store } = videoDescriber({ hot: rewatchHot(), llm });

  assert.equal(await describer.rewatchVideo('g1', videoAttachment(), 'Quelle couleur ?'), null);
  assert.equal(Object.keys(cacheView(store, 'g1')).filter((k) => k.includes(':q:')).length, 0);
  assert.deepEqual(await describer.rewatchVideo('g1', videoAttachment(), 'Quelle couleur ?'), {
    question: 'Quelle couleur ?',
    text: 'rouge',
  });
  assert.equal(videoFetcher.calls.length, 2);
});

test('rewatchVideo: a missing prompt, a non-video item or an empty question -> null, no fetch', async () => {
  const cases = [
    { hot: rewatchHot({ prompts: { 'describe/rewatch': undefined } }), item: videoAttachment(), question: 'q?' },
    { hot: rewatchHot(), item: pictureItem('a1'), question: 'q?' },
    { hot: rewatchHot(), item: videoAttachment(), question: '   ' },
  ];
  for (const { hot, item, question } of cases) {
    const { describer, llm, videoFetcher } = videoDescriber({ hot });
    assert.equal(await describer.rewatchVideo('g1', item, question), null);
    assert.equal(videoFetcher.calls.length, 0);
    assert.equal(llm.calls.length, 0);
  }
});

test('rewatchVideo: logs one describe: rewatch line -- never the question, the answer or a full URL', async () => {
  const { describer } = videoDescriber({ hot: rewatchHot(), llm: fakeLlm({ text: 'a secret answer' }) });
  const { logs } = await withCapturedLogs(() => describer.rewatchVideo('g1', videoAttachment(), 'a secret question'));
  const line = logs.find((entry) => JSON.stringify(entry).includes('describe: rewatch'));
  assert.ok(line);
  const all = JSON.stringify(logs);
  assert.ok(!all.includes('a secret answer'));
  assert.ok(!all.includes('a secret question'));
  assert.ok(!all.includes('ex=secret'));
});

// --- relookImage: the second look at a picture on a question ----------------------

/** rewatchHot with the picture switches on and the image settings the download reads. */
function relookHot({ rewatch = {}, prompts = {} }: Opts = {}) {
  return rewatchHot({ rewatch, prompts });
}

function relookDescriber({
  hot = relookHot(),
  llm = fakeLlm({ text: '  pas de chargeur,   juste un reflet ' }),
  imageFetcher = fakeImageFetcher(),
  state = fakeState(),
  now,
}: Opts = {}): Pick<Rig, 'describer' | 'store' | 'llm' | 'imageFetcher' | 'state'> {
  const store = createStore(memoryAt(tmpDataDir()));
  const describer = createDescriber({
    hot,
    store,
    llm,
    imageFetcher,
    videoFetcher: fakeVideoFetcher(),
    state,
    ...(now ? { now } : {}),
  });
  return { describer, store, llm, imageFetcher, state };
}

// A picture, a sticker and an emoji take 750 characters, a GIF 1,000, a video 5,000.
test('relookImage: one download and one vision request with the question; the answer is not the picture caption', async () => {
  const { describer, store, llm, imageFetcher } = relookDescriber({ now: clock() });
  const item = pictureItem('a1', { previewUrl: 'https://previews.example/a1.webp' });
  const result = await describer.relookImage('g1', item, 'Y a-t-il un chargeur dans la pupille ?');
  assert.deepEqual(result, {
    question: 'Y a-t-il un chargeur dans la pupille ?',
    text: 'pas de chargeur, juste un reflet',
  });
  assert.equal(imageFetcher.calls.length, 1);
  const firstCall = imageFetcher.calls[0];
  assert.equal(firstCall.url, 'https://previews.example/a1.webp', 'the preview address as given');
  assert.equal(llm.calls.length, 1);
  const callsFirstCall = llm.calls[0];
  const [system, user] = callsFirstCall.messages;
  assert.equal(system.content, 'Question: Y a-t-il un chargeur dans la pupille ?. At most 750 characters.');
  assert.deepEqual(user.content, [
    { type: 'text', text: 'Y a-t-il un chargeur dans la pupille ?' },
    { type: 'image_url', image_url: { url: SUCCESSFUL_DOWNLOAD.dataUrl } },
  ]);
  const options = callsFirstCall.options;
  assert.equal(options.model, 'x/haiku', 'the picture is looked at by the vision model (the vision chain)');
  assert.equal(options.role, 'vision');
  assert.equal(options.purpose, 'relook');
  assert.equal(options.maxOutputTokens, 600, 'media.video.rewatch.maxOutputTokens');
  assert.equal(options.countAgainstDailyCap, true);
  const cache = cacheView(store, 'g1');
  assert.equal(loose(cache).a1, undefined, 'never stored as the picture caption');
  const keys = Object.keys(cache).filter((k) => k.startsWith('image:a1:q:'));
  assert.equal(keys.length, 1);
  assert.equal(loose(cache)[keys[0]].answer, 'pas de chargeur, juste un reflet');
});

// A picture, a sticker and an emoji take 750 characters, a GIF 1,000, a video 5,000.
test('relookImage: with no {{question}} in the prompt the question goes only as the user text part, next to the image', async () => {
  const hot = relookHot({ prompts: { 'describe/rewatch': 'Answer in at most {{maxChars}} characters.' } });
  const { describer, llm, imageFetcher } = relookDescriber({ hot, now: clock() });
  const item = pictureItem('a1', { width: 1306, height: 988, previewUrl: 'https://previews.example/a1.webp' });
  await describer.relookImage('g1', item, 'Quelle couleur ?');

  const firstCall = llm.calls[0];
  const [system, user] = firstCall.messages;
  assert.equal(system.content, 'Answer in at most 750 characters.');
  assert.ok(!system.content.includes('{{question}}'));
  assert.ok(!system.content.includes('Quelle couleur'));
  assert.deepEqual(user.content, [
    { type: 'text', text: 'Quelle couleur ?' },
    { type: 'image_url', image_url: { url: SUCCESSFUL_DOWNLOAD.dataUrl } },
  ]);
  const callsFirstCall = imageFetcher.calls[0];
  assert.equal(callsFirstCall.url, 'https://previews.example/a1.webp');
});

test('relookImage: the same question within an hour is free; another question asks again', async () => {
  const now = clock();
  const { describer, llm, imageFetcher } = relookDescriber({ now });
  await describer.relookImage('g1', pictureItem('a1'), 'Quelle couleur ?');
  assert.deepEqual(await describer.relookImage('g1', pictureItem('a1'), '  quelle   COULEUR ? '), {
    question: 'Quelle couleur ?',
    text: 'pas de chargeur, juste un reflet',
  });
  assert.equal(llm.calls.length, 1);
  await describer.relookImage('g1', pictureItem('a1'), 'Combien de singes ?');
  assert.equal(llm.calls.length, 2);
  assert.equal(imageFetcher.calls.length, 2);
  now.advance(61 * 60_000);
  await describer.relookImage('g1', pictureItem('a1'), 'Quelle couleur ?');
  assert.equal(llm.calls.length, 3, 'an answer older than an hour is asked again');
});

test('relookImage: a spent llm.maxRequestsPerDay downloads nothing; a failed download or request caches nothing', async () => {
  const capped = relookDescriber({ llm: { ...fakeLlm({ text: 'x' }), capLeft: () => 0 } });
  assert.equal(await capped.describer.relookImage('g1', pictureItem('a1'), 'q?'), null);
  const imageFetcherCalls = capped.imageFetcher.calls;
  assert.equal(imageFetcherCalls.length, 0);

  const noDownload = relookDescriber({ imageFetcher: fakeImageFetcher(null) });
  assert.equal(await noDownload.describer.relookImage('g1', pictureItem('a1'), 'q?'), null);
  const llmCalls = noDownload.llm.calls;
  assert.equal(llmCalls.length, 0);

  const failed = relookDescriber({ llm: fakeLlm(new Error('boom')) });
  assert.equal(await failed.describer.relookImage('g1', pictureItem('a1'), 'q?'), null);
  assert.deepEqual(Object.keys(cacheView(failed.store, 'g1')), []);
});

test('relookImage: no rewatch-answer prompt, a non-picture or an empty question -> null, no download', async () => {
  const cases = [
    { hot: relookHot({ prompts: { 'describe/rewatch': undefined } }), item: pictureItem('a1'), question: 'q?' },
    { hot: relookHot(), item: pictureItem('a1', { kind: 'gif' }), question: 'q?' },
    { hot: relookHot(), item: videoAttachment(), question: 'q?' },
    { hot: relookHot(), item: pictureItem('a1'), question: '   ' },
  ];
  for (const [i, { hot, item, question }] of cases.entries()) {
    const { describer, llm, imageFetcher } = relookDescriber({ hot });
    assert.equal(await describer.relookImage('g1', item, question), null, `case ${i}`);
    assert.equal(imageFetcher.calls.length, 0, `case ${i}`);
    assert.equal(llm.calls.length, 0, `case ${i}`);
  }
});

test('relookImage: logs one describe: relook line -- never the question or the answer', async () => {
  const { describer } = relookDescriber({ llm: fakeLlm({ text: 'a secret answer' }) });
  const { logs } = await withCapturedLogs(() => describer.relookImage('g1', pictureItem('a1'), 'a secret question'));
  assert.equal(logs.filter((entry) => JSON.stringify(entry).includes('describe: relook')).length, 1);
  const all = JSON.stringify(logs);
  assert.ok(!all.includes('a secret answer'));
  assert.ok(!all.includes('a secret question'));
});

// --- {{today}}: the current date in every describer prompt --------------------

const TODAY_NOW = Date.parse('2026-09-30T23:30:00Z');

test('describe: {{today}} in the describe prompt is filled with the date of the injected now', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const hot = fakeHot({ prompts: { 'describe/picture': 'Today is {{today}}; at most {{maxChars}} characters.' } });
  const llm = fakeLlm({ text: 'Une affiche datée.' });
  const describer = createDescriber({ hot, store, llm, imageFetcher: fakeImageFetcher(), now: () => TODAY_NOW });
  await describer.describe('g1', pictureItem('a1'));
  // A picture is described under 750 characters.
  const [{ messages }] = llm.calls;
  assert.equal(messages[0].content, 'Today is 2026-09-30; at most 750 characters.');
});

// cachedDescriptions / cachedVideos: the cache-only accessors the address
// classifier (src/behavior/pipeline.ts) reads -- never a download, never a request.

test('cachedDescriptions: returns only cached captions, skips misses and unknown items, makes no request', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = fakeLlm({ text: 'never asked' });
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher });
  const cache = cacheView(store, 'g1');
  loose(cache)['sticker:s1'] = { text: 'a cat waving', ts: 1 };
  loose(cache).a2 = { miss: true, ts: Date.now() };

  const before = Date.now();
  const descriptions = describer.cachedDescriptions('g1', [
    pictureItem('sticker:s1', { kind: 'sticker' }),
    pictureItem('a2'),
    pictureItem('a3'),
  ]);

  assert.deepEqual([...descriptions], [['sticker:s1', 'a cat waving']]);
  assert.equal(llm.calls.length, 0);
  assert.equal(imageFetcher.calls.length, 0);
  // The cache keeps no key order: a hit's recency is its stamp and its row's last use (store-media.ts).
  assert.equal(loose(cache)['sticker:s1'].usedAt >= before, true, 'a hit is LRU-touched like describe() does');
});

test('cachedVideos: returns cached video states only, never fetches or spends a daily slot', async () => {
  const { describer, store, llm, videoFetcher } = videoDescriber();
  loose(cacheView(store, 'g1'))['video:v1'] = {
    text: 'someone dances',
    ts: 1,
    watched: true,
  };

  const videos = await describer.cachedVideos('g1', [videoAttachment('v1'), videoAttachment('v2')]);

  assert.deepEqual([...videos.keys()], ['v1']);
  assert.equal(videos.get('v1').state, 'watched');
  assert.equal(videos.get('v1').text, 'someone dances');
  assert.equal(llm.calls.length, 0);
  assert.equal(videoFetcher.calls.length, 0);
});

// Provider routing: every request says which role makes it (llm.providerByModel keys of the form "<prefix>@<role>").

// --- GIFs: watched like a short video --------------------------------------

const GIF_CLIP_URL = 'data:video/mp4;base64,Z2lm';
const GIF_VIDEO_PROMPT = 'Account of this clip, up to {{maxChars}} characters.';

/** videoHot plus the GIF settings and a describe-video prompt that shows its cap. */
// GIF watching is code, and its length (15 s) and the caption length (1,000) are the describer's constants.
function gifHot({ video = {}, media = {}, prompts = {} }: Opts = {}) {
  const hot = videoHot({ video, prompts: { 'describe/video': GIF_VIDEO_PROMPT, ...prompts } });
  hot.config.media = { ...hot.config.media, ...media };
  return hot;
}

/** fakeVideoFetcher plus fetchGif; `gif` is its result, or a function `(url, options) => result`. */
function gifFetcher(
  gif: Untyped = (url: string, options: Untyped) => ({
    ok: true,
    dataUrl: GIF_CLIP_URL,
    mimeType: 'video/mp4',
    seconds: options.maxSeconds,
    bytes: 9,
  })
) {
  const fetcher = fakeVideoFetcher();
  loose(fetcher).fetchGif = async (url: string, options: Untyped) => {
    fetcher.calls.push({ fn: 'fetchGif', url, options });
    return typeof gif === 'function' ? gif(url, options) : gif;
  };
  return fetcher;
}

function gifDescriber({
  hot = gifHot(),
  llm = fakeLlm({ text: 'a man pulls a child back as a train rushes past' }),
  videoFetcher = gifFetcher(),
  imageFetcher = fakeImageFetcher(),
  state = fakeState(),
  now,
  summarize,
  freshAddress,
}: Opts = {}): Rig {
  const store = createStore(memoryAt(tmpDataDir()));
  const describer = createDescriber({
    hot,
    store,
    llm,
    imageFetcher,
    videoFetcher,
    state,
    ...(now ? { now } : {}),
    ...(summarize ? { summarize } : {}),
    ...(freshAddress ? { freshAddress } : {}),
  });
  return { describer, store, llm, videoFetcher, imageFetcher, state, hot };
}

const TENOR_MP4 = 'https://images-ext-1.discordapp.net/external/v/https/media.tenor.com/x/AAAPo/loop.mp4';
const GIF_STILL_PREVIEW = 'https://previews.example/still.png'; // the adapter's preview, downloaded as given

/** A tenor gifv embed's picture item (src/media/classify.ts#collectPictures). */
function gifEmbedItem(itemId = 'm1#e0', overrides = {}) {
  return {
    source: 'embed',
    messageId: 'm1',
    itemId,
    kind: 'gif',
    url: 'https://images-ext-1.discordapp.net/external/t/https/media.tenor.com/x/AAAAe/still.png',
    animationUrl: TENOR_MP4,
    previewUrl: GIF_STILL_PREVIEW,
    name: 'Tenor',
    ...overrides,
  };
}

/** An attached .gif's picture item. */
function gifAttachmentItem(itemId = 'a9', overrides = {}) {
  return {
    source: 'attachment',
    messageId: 'm1',
    itemId,
    kind: 'gif',
    url: 'https://cdn.discordapp.com/attachments/1/2/anim.gif?ex=secret',
    previewUrl: GIF_STILL_PREVIEW,
    name: 'anim.gif',
    ...overrides,
  };
}

// A GIF is described under 1,000 characters.
test('describe: a gifv embed is watched from its mp4 by the video model, cached watched under its own id', async () => {
  const { describer, store, llm, videoFetcher, imageFetcher } = gifDescriber();

  const result = await describer.describe('g1', gifEmbedItem());

  assert.equal(loose(result).text, 'a man pulls a child back as a train rushes past');
  assert.equal(loose(result).cached, undefined);
  assert.equal(imageFetcher.calls.length, 0, 'no still frame is fetched');
  assert.deepEqual(
    videoFetcher.calls.map((c) => [c.fn, c.url]),
    [['fetchGif', TENOR_MP4]]
  );
  const firstCall = videoFetcher.calls[0];
  assert.deepEqual(firstCall.options, {
    maxSeconds: 15,
    maxBytes: 14_500_000,
    toolTimeoutMs: 60_000,
    ffmpegPath: 'ffmpeg-test',
    fetchTimeoutMs: 10_000,
  });
  assert.equal(llm.calls.length, 1);
  const callsFirstCall = llm.calls[0];
  const [system, user] = callsFirstCall.messages;
  assert.deepEqual(system, { role: 'system', content: 'Account of this clip, up to 1000 characters.' });
  assert.deepEqual(user.content, [{ type: 'video_url', video_url: { url: GIF_CLIP_URL } }]);
  const options = callsFirstCall.options;
  assert.equal(options.role, 'video');
  assert.equal(options.model, 'x/video-model');
  assert.equal(options.maxOutputTokens, 400);
  assert.equal(options.maxRequestTokens, 60_000, 'the video token cap applies');
  assert.equal(options.videoSeconds, 15);
  assert.equal(options.provider, undefined);
  assert.equal(options.skipCalibration, true);

  const entry = loose(cacheView(store, 'g1'))['m1#e0'];
  assert.equal(entry.text, 'a man pulls a child back as a train rushes past');
  assert.equal(entry.watched, true);
  assert.equal(entry.gif, true);
  assert.equal(
    loose(cacheView(store, 'g1'))['video:m1#e0'],
    undefined,
    'the key a GIF caption has always used, nothing else'
  );

  const again = await describer.describe('g1', gifEmbedItem());
  assert.equal(loose(again).cached, true);
  assert.equal(llm.calls.length, 1);
});

test('describe: an attached .gif is downloaded and converted by the fetcher, then watched', async () => {
  const { describer, videoFetcher, llm, store } = gifDescriber();

  const result = await describer.describe('g1', gifAttachmentItem());

  assert.equal(loose(result).text, 'a man pulls a child back as a train rushes past');
  const firstCall = videoFetcher.calls[0];
  assert.equal(firstCall.fn, 'fetchGif');
  assert.equal(
    firstCall.url,
    'https://cdn.discordapp.com/attachments/1/2/anim.gif?ex=secret',
    'the file itself, never the proxy still'
  );
  const callsFirstCall = llm.calls[0];
  assert.equal(callsFirstCall.options.role, 'video');
  assert.equal(loose(cacheView(store, 'g1')).a9.watched, true);
});

test('describe: the GIF length (15 s) caps the watched length', async () => {
  const capped = gifDescriber();
  await capped.describer.describe('g1', gifEmbedItem());
  const videoFetcherCalls = capped.videoFetcher.calls;
  const firstVideoFetcherCallOptions = videoFetcherCalls[0].options;
  assert.equal(firstVideoFetcherCallOptions.maxSeconds, 15);
  const llmCalls = capped.llm.calls;
  const firstLlmCallOptions = llmCalls[0].options;
  assert.equal(firstLlmCallOptions.videoSeconds, 15);

  // A fetcher reporting more than asked never raises the billed length.
  const liar = gifDescriber({
    videoFetcher: gifFetcher({ ok: true, dataUrl: GIF_CLIP_URL, mimeType: 'video/mp4', seconds: 600, bytes: 9 }),
  });
  await liar.describer.describe('g1', gifEmbedItem());
  const liarCalls = liar.llm.calls;
  const firstLiarCallOptions = liarCalls[0].options;
  assert.equal(firstLiarCallOptions.videoSeconds, 15);
});

// A GIF's answer goes to the summarizer on one line with 1,000 and kind GIF, never cut.
test('describe: a watched GIF answer goes to summarize on one line with 1000 and kind GIF', async () => {
  const words = proseLine(300);
  const summary = fakeSummarize(() => 'A short account of the loop.');
  const { describer, store } = gifDescriber({
    llm: fakeLlm({ text: `Première ligne.\n${words}` }),
    summarize: summary.summarize,
  });
  const result = await describer.describe('g1', gifEmbedItem());
  assert.deepEqual(summary.calls, [{ text: `Première ligne. ${words}`, options: { maxChars: 1000, kind: 'GIF' } }]);
  assert.equal(loose(result).text, 'A short account of the loop.');
  const cache = loose(cacheView(store, 'g1'));
  assert.equal(cache['m1#e0'].text, 'A short account of the loop.');
});

/** Asserts a GIF ended as a stored miss with `reason`: no picture fetched or requested, no description. */
function assertGifMiss({ imageFetcher, llm, store }: Opts, itemId: string, reason: string) {
  assert.equal(imageFetcher.calls.length, 0, 'no still frame is fetched');
  const roles = llm.calls.map((call: Untyped) => call.options.role);
  assert.ok(!roles.includes('vision'), 'no picture request');
  const entry = cacheView(store, 'g1')[itemId];
  assert.equal(entry.miss, true);
  assert.equal(entry.reason, reason);
  assert.equal(typeof entry.ts, 'number');
  assert.equal(entry.gif, undefined);
  assert.equal(entry.text, undefined);
}

// A GIF is never described from one frame.
test('describe: with no describe-gif and no describe-video prompt a GIF sends no request and stores nothing', async () => {
  const hot = gifHot({ prompts: { 'describe/video': undefined } });
  const run = gifDescriber({ hot, llm: fakeLlm({ text: 'a sign by a railway crossing' }) });
  const {
    videoFetcher: { calls: videoCalls },
    imageFetcher: { calls: imageCalls },
    llm: { calls: llmCalls },
  } = run;
  const result = await run.describer.describe('g1', gifEmbedItem());
  assert.equal(result, null);
  assert.equal(videoCalls.length, 0);
  assert.equal(imageCalls.length, 0);
  assert.equal(llmCalls.length, 0);
  assert.deepEqual(Object.keys(cacheView(run.store, 'g1')), []);
});

// A GIF is never described from one frame.
test('describe: a GIF whose clip cannot be fetched or converted is stored as a miss with its reason, logging codes only', async () => {
  for (const reason of ['download', 'tool', 'size', 'timeout']) {
    const run = gifDescriber({ videoFetcher: gifFetcher({ ok: false, reason }), llm: fakeLlm({ text: 'a still' }) });
    const {
      llm: { calls: llmCalls },
    } = run;
    const { result, logs } = await withCapturedLogs(() => run.describer.describe('g1', gifAttachmentItem()));
    assert.equal(result, null, reason);
    assertGifMiss(run, 'a9', reason);
    assert.equal(llmCalls.length, 0);
    const line = logs.find((l) => l.msg === 'describe: gif');
    assert.equal(loose(line).state, 'failed');
    assert.equal(loose(line).reason, reason);
    assert.equal(loose(line).location, 'cdn.discordapp.com/attachments/1/2/anim.gif');
    assert.ok(!JSON.stringify(logs).includes('secret'));
  }
});

// A GIF is never described from one frame.
test('describe: a GIF whose watch request fails is stored as a miss, with no picture request', async () => {
  const failing = gifDescriber({
    llm: fakeLlm([Object.assign(new Error('boom'), { statusCode: 502 }), { text: 'a still' }]),
  });
  const {
    llm: { calls: llmCalls },
  } = failing;
  assert.equal(await failing.describer.describe('g1', gifEmbedItem()), null);
  assert.equal(llmCalls.length, 1);
  assertGifMiss(failing, 'm1#e0', 'llm');
});

// A GIF is never described from one frame.
test('describe: a GIF whose watch answer is empty is stored as a miss, with no picture request', async () => {
  const empty = gifDescriber({ llm: fakeLlm([{ text: '   ' }, { text: 'a still' }]) });
  const {
    llm: { calls: llmCalls },
  } = empty;
  assert.equal(await empty.describer.describe('g1', gifEmbedItem()), null);
  assert.equal(llmCalls.length, 1);
  assertGifMiss(empty, 'm1#e0', 'empty');
});

// A GIF is never described from one frame.
test('describe: a failed GIF is not watched again within media.video.errorRetryMinutes, and is after it', async () => {
  let t = 1_000_000;
  const run = gifDescriber({ videoFetcher: gifFetcher({ ok: false, reason: 'download' }), now: () => t });
  const {
    videoFetcher: { calls: videoCalls },
    imageFetcher: { calls: imageCalls },
    llm: { calls: llmCalls },
  } = run;
  assert.equal(await run.describer.describe('g1', gifAttachmentItem()), null);
  t += 59 * 60_000;
  assert.equal(await run.describer.describe('g1', gifAttachmentItem()), null);
  assert.equal(videoCalls.length, 1, 'inside the hour the miss is served from the cache');
  assert.equal(llmCalls.length, 0);
  t += 2 * 60_000;
  await run.describer.describe('g1', gifAttachmentItem());
  assert.equal(videoCalls.length, 2, 'after the hour the GIF is watched again');
  assert.equal(imageCalls.length, 0);
});

// A GIF is never described from one frame.
test('describe: a spent request cap on a GIF watch stores nothing and sends no picture request', async () => {
  const capped = gifDescriber({ llm: fakeLlm([new DailyCapError('cap'), { text: 'a still' }]) });
  const {
    imageFetcher: { calls: imageCalls },
    llm: { calls: llmCalls },
  } = capped;
  assert.equal(await capped.describer.describe('g1', gifEmbedItem()), null);
  assert.equal(llmCalls.length, 1);
  assert.equal(imageCalls.length, 0);
  assert.deepEqual(Object.keys(cacheView(capped.store, 'g1')), []);
});

// --- A fresh address for an attached GIF ------------------------------------------

const FRESH_GIF_URL = 'https://cdn.discordapp.com/attachments/1/2/anim.gif?ex=fresh';

/** A freshAddress fake that records its items and answers the url `answer` with the preview address `previewUrl`. */
function fakeFreshAddress(answer: string | null, previewUrl: string | null = null) {
  const calls: Array<Untyped> = [];
  const freshAddress = (item: Untyped) => {
    calls.push(item);
    return Promise.resolve(answer === null ? null : { url: answer, previewUrl });
  };
  return { calls, freshAddress };
}

// A GIF is never described from one frame.
test('describe: an attached GIF asks freshAddress once and fetches the clip from the address it returns', async () => {
  const fresh = fakeFreshAddress(FRESH_GIF_URL);
  const run = gifDescriber({ freshAddress: fresh.freshAddress });
  const {
    videoFetcher: { calls: videoCalls },
  } = run;
  const item = gifAttachmentItem();
  await run.describer.describe('g1', item);
  assert.equal(fresh.calls.length, 1);
  const firstCall = fresh.calls[0];
  assert.equal(firstCall.itemId, 'a9');
  assert.deepEqual(
    videoCalls.map((c) => [c.fn, c.url]),
    [['fetchGif', FRESH_GIF_URL]]
  );
  assert.equal(cacheView(run.store, 'g1').a9.watched, true);
});

// A GIF is never described from one frame.
test('describe: an attached GIF whose freshAddress returns null fetches the stored address', async () => {
  const fresh = fakeFreshAddress(null);
  const run = gifDescriber({ freshAddress: fresh.freshAddress });
  const {
    videoFetcher: { calls: videoCalls },
  } = run;
  await run.describer.describe('g1', gifAttachmentItem());
  assert.equal(fresh.calls.length, 1);
  assert.deepEqual(
    videoCalls.map((c) => c.url),
    ['https://cdn.discordapp.com/attachments/1/2/anim.gif?ex=secret']
  );
});

// A GIF is never described from one frame.
test('describe: a GIF embed is fetched by its stored mp4 address with no call of freshAddress', async () => {
  const fresh = fakeFreshAddress(FRESH_GIF_URL);
  const run = gifDescriber({ freshAddress: fresh.freshAddress });
  const {
    videoFetcher: { calls: videoCalls },
  } = run;
  await run.describer.describe('g1', gifEmbedItem());
  assert.equal(fresh.calls.length, 0);
  assert.deepEqual(
    videoCalls.map((c) => c.url),
    [TENOR_MP4]
  );
});

// A GIF is never described from one frame.
test('describe: a cached GIF text is served as it is, never re-watched automatically', async () => {
  const run = gifDescriber();
  loose(cacheView(run.store, 'g1'))['m1#e0'] = {
    text: 'a sign in a foreign script',
    ts: 1,
  };
  const result = await run.describer.describe('g1', gifEmbedItem());
  assert.equal(loose(result).text, 'a sign in a foreign script');
  assert.equal(loose(result).cached, true);
  const videoFetcherCalls = run.videoFetcher.calls;
  assert.equal(videoFetcherCalls.length, 0);
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 0);
});

test('describe: two callers reaching the same new GIF at once share one watch', async () => {
  const run = gifDescriber();
  const [a, b] = await Promise.all([
    run.describer.describe('g1', gifEmbedItem()),
    run.describer.describe('g1', gifEmbedItem()),
  ]);
  assert.equal(loose(a).text, loose(b).text);
  const videoFetcherCalls = run.videoFetcher.calls;
  assert.equal(videoFetcherCalls.length, 1);
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 1);
});

test('describe: pictures and videos are untouched by the GIF watch', async () => {
  const run = gifDescriber({ llm: fakeLlm({ text: 'a cat' }) });
  await run.describer.describe('g1', pictureItem('p1', { source: 'attachment' }));
  await run.describer.describe(
    'g1',
    pictureItem('v1', { source: 'attachment', kind: 'video', url: 'https://cdn.discordapp.com/x/clip.mp4' })
  );
  const videoFetcherCalls = run.videoFetcher.calls;
  assert.equal(videoFetcherCalls.length, 0);
  const imageFetcherCalls = run.imageFetcher.calls;
  assert.equal(imageFetcherCalls.length, 2);
  assert.deepEqual(Object.keys(loose(cacheView(run.store, 'g1')).p1 as object).sort(), [
    'describedAt',
    'model',
    'text',
    'ts',
  ]);
  assert.deepEqual(Object.keys(loose(cacheView(run.store, 'g1')).v1 as object).sort(), [
    'describedAt',
    'model',
    'text',
    'ts',
  ]);
  const llmCalls = run.llm.calls;
  assert.ok(llmCalls.every((c: Untyped) => c.options.role === 'vision'));

  const video = await run.describer.describeVideo('g1', videoAttachment());
  assert.equal(loose(video).state, 'watched');
  assert.equal(videoFetcherCalls[0].fn, 'fetchAttachment');
});

// --- The GIF watch's own prompt ----------------------------------------------

// A GIF is described under 1,000 characters.
test('describe: a GIF watch uses describe-gif when present, with {{maxChars}} and {{seconds}}', async () => {
  const hot = gifHot({
    prompts: { 'describe/gif': 'Silent loop of {{seconds}} s, caption up to {{maxChars}}, {{today}}.' },
  });
  const run = gifDescriber({ hot, now: () => Date.parse('2026-10-01T12:00:00Z') });
  await run.describer.describe('g1', gifEmbedItem());
  const llmCalls = run.llm.calls;
  const firstLlmCallMessages = llmCalls[0].messages;
  assert.deepEqual(firstLlmCallMessages[0], {
    role: 'system',
    content: 'Silent loop of 15 s, caption up to 1000, 2026-10-01.',
  });
  const firstLlmCallOptions = llmCalls[0].options;
  assert.equal(firstLlmCallOptions.role, 'video');
});

// A GIF is described under 1,000 characters.
test('describe: describe-gif alone (no describe-video) is enough to watch GIFs', async () => {
  const run = gifDescriber({
    hot: gifHot({ prompts: { 'describe/video': undefined, 'describe/gif': 'Loop, {{maxChars}}.' } }),
  });
  assert.equal(run.describer.gifWatchBlocker(), null);
  await run.describer.describe('g1', gifEmbedItem());
  const videoFetcherCalls = run.videoFetcher.calls;
  assert.equal(videoFetcherCalls[0].fn, 'fetchGif');
  const [{ messages }] = run.llm.calls;
  assert.equal(messages[0].content, 'Loop, 1000.');
});

// --- A GIF is one text ---------------------------------------------------------

// A GIF's answer is prose kept as one text; the three labelled fields go.
test('describe: a GIF answer of three paragraphs is stored as one line with no reaction, action or screen', async () => {
  const answer =
    'A grey cat lifts its chin slowly.\n\nIt looks pleased with itself.\n\nThe caption at the bottom reads "yes."';
  const { describer, store } = gifDescriber({ llm: fakeLlm({ text: answer }) });
  const result = await describer.describe('g1', gifEmbedItem());
  const line = 'A grey cat lifts its chin slowly. It looks pleased with itself. The caption at the bottom reads "yes."';
  assert.equal(loose(result).text, line);
  const entry = loose(cacheView(store, 'g1'))['m1#e0'];
  assert.equal(entry.text, line);
  assert.deepEqual(
    ['reaction', 'action', 'screen'].filter((key) => key in entry),
    []
  );
});

// An entry of the new format holds only text and is served from the cache.
test('describe: a cached watched GIF entry that holds only text is served with no request', async () => {
  const run = gifDescriber();
  loose(cacheView(run.store, 'g1'))['m1#e0'] = {
    text: 'a grey cat lifts its chin',
    ts: 1,
    watched: true,
    gif: true,
    describedAt: 1,
    model: 'x/video-model',
  };
  const result = await run.describer.describe('g1', gifEmbedItem());
  assert.equal(loose(result).text, 'a grey cat lifts its chin');
  assert.equal(loose(result).cached, true);
  const videoFetcherCalls = run.videoFetcher.calls;
  assert.equal(videoFetcherCalls.length, 0);
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 0);
});

// --- rewatchGif / watchedGifs: the second look at a watched GIF -----------------

/** gifHot with the re-watch prompt and settings. */
function gifRewatchHot({ rewatch = {} }: Opts = {}) {
  return gifHot({
    video: { rewatch: { ...REWATCH_CFG, ...rewatch } },
    prompts: { 'describe/rewatch': REWATCH_PROMPT },
  });
}

const WATCHED_GIF_ENTRY = {
  text: 'a woman looks into a mirror',
  ts: 1,
  watched: true,
  gif: true,
};

// A GIF is never described from one frame.
test('watchedGifs: only watched GIF entries with an animation, from the cache alone', async () => {
  const run = gifDescriber({ hot: gifRewatchHot() });
  const cache = cacheView(run.store, 'g1');
  loose(cache)['m1#e0'] = { ...WATCHED_GIF_ENTRY };
  loose(cache)['m3#e0'] = { ...WATCHED_GIF_ENTRY };
  const items = [
    gifEmbedItem('m1#e0'),
    gifEmbedItem('m3#e0', { messageId: 'm3', animationUrl: undefined }),
    pictureItem('p1'),
  ];
  assert.deepEqual([...run.describer.watchedGifs('g1', items)], [['m1#e0', 'a woman looks into a mirror']]);
  const videoFetcherCalls = run.videoFetcher.calls;
  assert.equal(videoFetcherCalls.length, 0);
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 0);
});

// The second look at a GIF takes the GIF length, 1,000.
test('rewatchGif: one GIF clip fetch and one video request with the question; the answer cached under gif:<itemId>:q:', async () => {
  const run = gifDescriber({
    hot: gifRewatchHot(),
    llm: fakeLlm({ text: '  une autre personne   dans le miroir ' }),
  });

  const result = await run.describer.rewatchGif('g1', gifEmbedItem(), 'Qui est dans le miroir ?');

  assert.deepEqual(result, { question: 'Qui est dans le miroir ?', text: 'une autre personne dans le miroir' });
  const videoFetcherCalls = run.videoFetcher.calls;
  assert.deepEqual(
    videoFetcherCalls.map((c) => [c.fn, c.url, c.options.maxSeconds]),
    [['fetchGif', TENOR_MP4, 15]]
  );
  const llmCalls = run.llm.calls;
  assert.equal(llmCalls.length, 1);
  const [system, user] = llmCalls[0].messages;
  assert.equal(system.content, 'Question: Qui est dans le miroir ?. At most 1000 characters.');
  assert.deepEqual(user.content, [{ type: 'video_url', video_url: { url: GIF_CLIP_URL } }]);
  const options = llmCalls[0].options;
  assert.equal(options.role, 'video');
  assert.equal(options.maxOutputTokens, 600);
  assert.equal(options.videoSeconds, 15);
  const digest = createHash('sha1').update('qui est dans le miroir ?').digest('hex').slice(0, 16);
  assert.equal(loose(cacheView(run.store, 'g1'))[`gif:m1#e0:q:${digest}`].answer, 'une autre personne dans le miroir');

  const again = await run.describer.rewatchGif('g1', gifEmbedItem(), 'qui est dans le miroir ?');
  assert.equal(loose(again).text, 'une autre personne dans le miroir');
  assert.equal(llmCalls.length, 1, 'the same question within an hour is free');
});

test('rewatchGif: a failed fetch caches nothing', async () => {
  const failing = gifDescriber({ hot: gifRewatchHot(), videoFetcher: gifFetcher({ ok: false, reason: 'convert' }) });
  assert.equal(await failing.describer.rewatchGif('g1', gifEmbedItem(), 'q ?'), null);
  const llmCalls = failing.llm.calls;
  assert.equal(llmCalls.length, 0);
  assert.ok(!Object.keys(cacheView(failing.store, 'g1')).some((key) => key.startsWith('gif:')));
});

test('rewatchGif: no prompt, no animation or an empty question -> null, no fetch', async () => {
  const noPrompt = gifRewatchHot();
  delete loose(noPrompt.prompts)['describe/rewatch'];
  const cases: Array<[Untyped, Untyped, string]> = [
    [noPrompt, gifEmbedItem(), 'q ?'],
    [gifRewatchHot(), gifEmbedItem('m1#e0', { animationUrl: undefined }), 'q ?'],
    [gifRewatchHot(), gifEmbedItem(), '   '],
  ];
  for (const [hot, item, question] of cases) {
    const run = gifDescriber({ hot });
    assert.equal(await run.describer.rewatchGif('g1', item, question), null);
    const videoFetcherCalls = run.videoFetcher.calls;
    assert.equal(videoFetcherCalls.length, 0);
    const llmCalls = run.llm.calls;
    assert.equal(llmCalls.length, 0);
  }
});

test('rewatchGif: logs one describe: rewatch line with kind gif -- never the question, the answer or a signed URL', async () => {
  const run = gifDescriber({ hot: gifRewatchHot(), llm: fakeLlm({ text: 'a secret answer' }) });
  const { logs } = await withCapturedLogs(() =>
    run.describer.rewatchGif('g1', gifAttachmentItem(), 'a secret question')
  );
  const lines = logs.filter((entry) => entry.msg === 'describe: rewatch');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'gif');
  assert.equal(lines[0].state, 'answered');
  const all = JSON.stringify(logs);
  assert.ok(!all.includes('a secret answer'));
  assert.ok(!all.includes('a secret question'));
  assert.ok(!all.includes('ex=secret'));
});

// The describer takes the engine proxy for every site, which the proxy tests further down in this file cover.

// --- media.recacheBefore: provenance and staleness ------------------------------

const CUTOFF_ISO = '2026-10-15T00:00:00.000Z';
const CUTOFF = Date.parse(CUTOFF_ISO);
const HOUR = 60 * 60 * 1000;

/** A clock the test moves by hand. */
function handClock(start: Untyped) {
  const clock = { at: start, now: () => clock.at };
  return clock;
}

test('recacheCutoffMs: an ISO date-time as ms; null, a missing key or an invalid value is off', () => {
  assert.equal(recacheCutoffMs({ media: { recacheBefore: CUTOFF_ISO } }), CUTOFF);
  assert.equal(recacheCutoffMs({ media: { recacheBefore: null } }), null);
  assert.equal(recacheCutoffMs({ media: {} }), null);
  assert.equal(recacheCutoffMs({}), null);
  assert.equal(recacheCutoffMs({ media: { recacheBefore: 'not a date' } }), null);
  assert.equal(recacheCutoffMs({ media: { recacheBefore: 12 } }), null);
});

test('isStaleDescription: missing or earlier describedAt is stale; at or after the cutoff is not; no cutoff never is', () => {
  assert.equal(isStaleDescription({ text: 'a', ts: 1 }, CUTOFF), true, 'missing');
  assert.equal(isStaleDescription({ text: 'a', ts: 1, describedAt: CUTOFF - 1 }, CUTOFF), true, 'earlier');
  assert.equal(isStaleDescription({ text: 'a', ts: 1, describedAt: CUTOFF }, CUTOFF), false, 'at');
  assert.equal(isStaleDescription({ text: 'a', ts: 1, describedAt: CUTOFF + 1 }, CUTOFF), false, 'later');
  assert.equal(isStaleDescription({ text: 'a', ts: 1 }, null), false, 'recacheBefore null');
});

test('describe: a new picture entry carries describedAt (ms) and the model used', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = fakeLlm({ text: 'une tasse' });
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher(), now: () => 5_000 });
  await describer.describe('g1', pictureItem('a1'));
  const entry = loose(cacheView(store, 'g1')).a1;
  assert.equal(entry.describedAt, 5_000);
  assert.equal(entry.model, 'x/haiku');
  const firstCall = llm.calls[0];
  assert.equal(entry.model, firstCall.options.model);
});

test('describe: with media.recacheBefore null an old entry is served from the cache', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  loose(cacheView(store, 'g1')).a1 = { text: 'une vieille photo', ts: 1 };
  const llm = fakeLlm({ text: 'new' });
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({
    hot: fakeHot({ config: { media: { recacheBefore: null } } }),
    store,
    llm,
    imageFetcher,
    now: () => CUTOFF + HOUR,
  });
  const result = await describer.describe('g1', pictureItem('a1'));
  assert.equal(loose(result).text, 'une vieille photo');
  assert.equal(loose(result).cached, true);
  assert.equal(llm.calls.length, 0);
  assert.equal(imageFetcher.calls.length, 0);
});

test('describe: with media.recacheBefore set, an entry described before it (or never stamped) is described again; a later one is served', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const cache = cacheView(store, 'g1');
  loose(cache).old = { text: 'une vieille photo', ts: 1 };
  loose(cache).earlier = { text: 'une photo', ts: 2, describedAt: CUTOFF - 1, model: 'x/old' };
  loose(cache).fresh = { text: 'une photo récente', ts: 3, describedAt: CUTOFF + 1, model: 'x/haiku' };
  const llm = fakeLlm({ text: 'une nouvelle description' });
  const hot = fakeHot({ config: { media: { recacheBefore: CUTOFF_ISO } } });
  const describer = createDescriber({ hot, store, llm, imageFetcher: fakeImageFetcher(), now: () => CUTOFF + HOUR });

  assert.equal(loose(await describer.describe('g1', pictureItem('old'))).text, 'une nouvelle description');
  assert.equal(loose(await describer.describe('g1', pictureItem('earlier'))).text, 'une nouvelle description');
  const fresh = await describer.describe('g1', pictureItem('fresh'));
  assert.equal(loose(fresh).text, 'une photo récente');
  assert.equal(loose(fresh).cached, true);
  assert.equal(llm.calls.length, 2);
  assert.equal(loose(cache).old.describedAt, CUTOFF + HOUR);
  assert.equal(loose(cache).old.model, 'x/haiku');
  // Described again now: served from the cache from here on.
  assert.equal(loose(await describer.describe('g1', pictureItem('old'))).cached, true);
  assert.equal(llm.calls.length, 2);
});

test('describe: a stale entry whose new description fails keeps its old text and is not retried until the miss TTL', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const cache = cacheView(store, 'g1');
  loose(cache).a1 = { text: 'une vieille photo', ts: 1 };
  const clock = handClock(CUTOFF + HOUR);
  const llm = fakeLlm([new Error('boom'), { text: 'enfin' }]);
  const hot = fakeHot({ config: { media: { recacheBefore: CUTOFF_ISO } } });
  const describer = createDescriber({ hot, store, llm, imageFetcher: fakeImageFetcher(), now: clock.now });

  const failed = await describer.describe('g1', pictureItem('a1'));
  assert.equal(loose(failed).text, 'une vieille photo', 'better a stale description than none');
  assert.equal(loose(cache).a1.text, 'une vieille photo');
  assert.equal(loose(cache).a1.miss, undefined);
  assert.equal(llm.calls.length, 1);

  clock.at += 30 * 60 * 1000;
  assert.equal(loose(await describer.describe('g1', pictureItem('a1'))).text, 'une vieille photo');
  assert.equal(llm.calls.length, 1, 'not retried within the hour');

  clock.at += 31 * 60 * 1000;
  assert.equal(loose(await describer.describe('g1', pictureItem('a1'))).text, 'enfin');
  assert.equal(llm.calls.length, 2);
  assert.equal(loose(cache).a1.describedAt, clock.at);
});

test('describe: a stale entry whose download fails keeps its old text', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  loose(cacheView(store, 'g1')).a1 = { text: 'une vieille photo', ts: 1 };
  const hot = fakeHot({ config: { media: { recacheBefore: CUTOFF_ISO } } });
  const describer = createDescriber({
    hot,
    store,
    llm: fakeLlm({ text: 'x' }),
    imageFetcher: fakeImageFetcher(null),
    now: () => CUTOFF + HOUR,
  });
  assert.equal(loose(await describer.describe('g1', pictureItem('a1'))).text, 'une vieille photo');
  assert.equal(loose(cacheView(store, 'g1')).a1.text, 'une vieille photo');
});

test('describe: a stale entry with the daily request cap spent is served as it is, nothing downloaded', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  loose(cacheView(store, 'g1')).a1 = { text: 'une vieille photo', ts: 1 };
  const llm = cappedLlm(0);
  const imageFetcher = fakeImageFetcher();
  const hot = fakeHot({ config: { media: { recacheBefore: CUTOFF_ISO } } });
  const describer = createDescriber({ hot, store, llm, imageFetcher, now: () => CUTOFF + HOUR });
  assert.equal(loose(await describer.describe('g1', pictureItem('a1'))).text, 'une vieille photo');
  const many = await describer.describeMany('g1', [pictureItem('a1')], { maxNew: 6 });
  assert.equal(many.descriptions.get('a1'), 'une vieille photo');
  assert.equal(imageFetcher.calls.length, 0);
  assert.equal(llm.calls.length, 0);
});

test('describeMany: stale entries count toward maxNew; past it their old text is served', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const cache = cacheView(store, 'g1');
  loose(cache).s1 = { text: 'vieux un', ts: 1 };
  loose(cache).s2 = { text: 'vieux deux', ts: 1 };
  const llm = fakeLlm({ text: 'neuf' });
  const hot = fakeHot({ config: { media: { recacheBefore: CUTOFF_ISO } } });
  const describer = createDescriber({ hot, store, llm, imageFetcher: fakeImageFetcher(), now: () => CUTOFF + HOUR });
  const charged = [];
  const { descriptions, newCount } = await describer.describeMany('g1', [pictureItem('s1'), pictureItem('s2')], {
    maxNew: 1,
    onCharge: (r) => charged.push(r),
  });
  assert.equal(newCount, 1);
  assert.equal(descriptions.get('s1'), 'neuf');
  assert.equal(descriptions.get('s2'), 'vieux deux');
  assert.equal(llm.calls.length, 1);
  assert.equal(charged.length, 1);
});

test('describe: a watched GIF entry carries describedAt and the video model', async () => {
  const run = gifDescriber({ now: () => 9_000 });
  await run.describer.describe('g1', gifEmbedItem());
  const entry = loose(cacheView(run.store, 'g1'))['m1#e0'];
  assert.equal(entry.watched, true);
  assert.equal(entry.describedAt, 9_000);
  assert.equal(entry.model, 'x/video-model');
});

test('describe: a stale watched GIF is watched again; a failed watch keeps the watched text, never one frame', async () => {
  const hot = gifHot({ media: { recacheBefore: CUTOFF_ISO } });
  const ok = gifDescriber({ hot, now: () => CUTOFF + HOUR });
  loose(cacheView(ok.store, 'g1'))['m1#e0'] = { ...WATCHED_GIF_ENTRY };
  assert.equal(
    loose(await ok.describer.describe('g1', gifEmbedItem())).text,
    'a man pulls a child back as a train rushes past'
  );
  assert.equal(loose(cacheView(ok.store, 'g1'))['m1#e0'].describedAt, CUTOFF + HOUR);

  const failing = gifDescriber({
    hot,
    videoFetcher: gifFetcher({ ok: false, reason: 'tool' }),
    now: () => CUTOFF + HOUR,
  });
  loose(cacheView(failing.store, 'g1'))['m1#e0'] = { ...WATCHED_GIF_ENTRY };
  const kept = await failing.describer.describe('g1', gifEmbedItem());
  assert.equal(loose(kept).text, WATCHED_GIF_ENTRY.text);
  const entry = loose(cacheView(failing.store, 'g1'))['m1#e0'];
  assert.equal(entry.watched, true);
  assert.equal(entry.text, WATCHED_GIF_ENTRY.text);
  const imageFetcherCalls = failing.imageFetcher.calls;
  assert.equal(imageFetcherCalls.length, 0, 'no one-frame fallback over a watched caption');
  const llmCalls = failing.llm.calls;
  assert.equal(llmCalls.length, 0);
});

test('describeVideo: a watched entry carries describedAt and the video model', async () => {
  const { describer, store } = videoDescriber({ now: () => 4_000 });
  await describer.describeVideo('g1', videoAttachment());
  const entry = loose(cacheView(store, 'g1'))['video:v1'];
  assert.equal(entry.describedAt, 4_000);
  assert.equal(entry.model, 'x/video-model');
});

test('describeVideo: with media.recacheBefore set a stale summary is watched again; the cache-only read serves the old one', async () => {
  const hot = videoHot();
  loose(hot.config.media).recacheBefore = CUTOFF_ISO;
  const { describer, store, llm } = videoDescriber({ hot, now: () => CUTOFF + HOUR });
  loose(cacheView(store, 'g1'))['video:v1'] = {
    text: 'une vieille vidéo',
    ts: 1,
    watched: true,
  };
  const cachedOnly = await describer.cachedVideos('g1', [videoAttachment()]);
  assert.equal(cachedOnly.get('v1').text, 'une vieille vidéo');
  assert.equal(llm.calls.length, 0);
  const result = await describer.describeVideo('g1', videoAttachment());
  assert.equal(loose(result).text, 'someone dances');
  assert.equal(loose(cacheView(store, 'g1'))['video:v1'].describedAt, CUTOFF + HOUR);
});

test('describeVideo: a stale summary whose watch fails keeps its text and waits errorRetryMinutes', async () => {
  const hot = videoHot();
  loose(hot.config.media).recacheBefore = CUTOFF_ISO;
  const clock = handClock(CUTOFF + HOUR);
  const { describer, store, llm } = videoDescriber({
    hot,
    llm: fakeLlm([new Error('boom'), { text: 'enfin' }]),
    now: clock.now,
  });
  loose(cacheView(store, 'g1'))['video:v1'] = {
    text: 'une vieille vidéo',
    ts: 1,
    watched: true,
  };
  const kept = await describer.describeVideo('g1', videoAttachment());
  assert.equal(loose(kept).state, 'watched');
  assert.equal(loose(kept).text, 'une vieille vidéo');
  assert.equal(loose(cacheView(store, 'g1'))['video:v1'].text, 'une vieille vidéo');
  assert.equal(loose(cacheView(store, 'g1'))['video:v1'].miss, undefined);

  clock.at += 30 * 60 * 1000;
  assert.equal(loose(await describer.describeVideo('g1', videoAttachment())).text, 'une vieille vidéo');
  assert.equal(llm.calls.length, 1, 'not retried within errorRetryMinutes');

  clock.at += 31 * 60 * 1000;
  assert.equal(loose(await describer.describeVideo('g1', videoAttachment())).text, 'enfin');
});

// --- the measured audio note and the watched length ---------------------------

const AUDIO_LABELS = { videoAudio: { none: 'NO-SOUND-NOTE', map: 'SOUND-ONLY {spans}' } };

test('describeVideo: a measured silent clip appends videoAudio.none to the system prompt after a blank line', async () => {
  const hot = videoHot({ prompts: { labels: AUDIO_LABELS } });
  const videoFetcher = fakeVideoFetcher({
    attachment: {
      ok: true,
      dataUrl: CLIP_DATA_URL,
      mimeType: 'video/mp4',
      seconds: 12,
      bytes: 4,
      audio: { kind: 'none' },
    },
  });
  const { describer, llm } = videoDescriber({ hot, videoFetcher });
  await describer.describeVideo('g1', videoAttachment());
  const firstCall = llm.calls[0];
  const firstMessage = firstCall.messages[0];
  assert.equal(firstMessage.content, `${VIDEO_PROMPT}\n\nNO-SOUND-NOTE`);
});

test('describeVideo: a mostly silent clip gets videoAudio.map with its stretches; full, unmeasured or a blank label add nothing', async () => {
  const cases = [
    [
      {
        kind: 'map',
        spans: [
          [12.2, 13.4],
          [65, 80],
        ],
      },
      AUDIO_LABELS,
      `${VIDEO_PROMPT}\n\nSOUND-ONLY 0:12-0:14, 1:05-1:20`,
    ],
    [{ kind: 'full' }, AUDIO_LABELS, VIDEO_PROMPT],
    [null, AUDIO_LABELS, VIDEO_PROMPT],
    [{ kind: 'none' }, { videoAudio: { none: '' } }, VIDEO_PROMPT],
  ];
  for (const [audio, labels, expected] of cases) {
    const hot = videoHot({ prompts: { labels } });
    const clip = { ok: true, dataUrl: CLIP_DATA_URL, mimeType: 'video/mp4', seconds: 60, bytes: 4, audio };
    const item = videoLink('video:url:aaaaaaaaaaaaaaaa', {
      url: 'https://www.tiktok.com/@someone/video/123',
      site: 'tiktok.com',
    });
    const { describer, llm } = videoDescriber({ hot, videoFetcher: fakeVideoFetcher({ clip }) });
    await describer.describeVideo('g1', item);
    const firstCall = llm.calls[0];
    const firstMessage = firstCall.messages[0];
    assert.equal(firstMessage.content, expected);
  }
});

test('rewatchVideo: the measured note is appended to the rewatch-answer prompt too', async () => {
  const hot = rewatchHot({ prompts: { labels: AUDIO_LABELS } });
  const videoFetcher = fakeVideoFetcher({
    attachment: {
      ok: true,
      dataUrl: CLIP_DATA_URL,
      mimeType: 'video/mp4',
      seconds: 12,
      bytes: 4,
      audio: { kind: 'none' },
    },
  });
  const { describer, llm } = videoDescriber({ hot, videoFetcher, llm: fakeLlm({ text: 'nothing heard' }) });
  await describer.rewatchVideo('g1', videoAttachment(), 'τι ακούγεται;');
  const firstCall = llm.calls[0];
  const firstMessage = firstCall.messages[0];
  const system = firstMessage.content;
  assert.ok(system.endsWith('\n\nNO-SOUND-NOTE'), system);
});

test('describeVideo: a downloaded clip stores its length as watchedSeconds; a pinned public URL stores none and gets no note', async () => {
  const hot = videoHot({ prompts: { labels: AUDIO_LABELS } });
  const item = videoAttachment('v9', { durationSec: 400 });
  const videoFetcher = fakeVideoFetcher({
    attachment: { ok: true, dataUrl: CLIP_DATA_URL, mimeType: 'video/mp4', seconds: 60, bytes: 4 },
  });
  const clip = videoDescriber({ hot, videoFetcher });
  const watched = await clip.describer.describeVideo('g1', item);
  assert.equal(loose(watched).watchedSeconds, 60);
  assert.equal(loose(cacheView(clip.store, 'g1'))['video:v9'].watchedSeconds, 60);
  assert.equal(loose(await clip.describer.describeVideo('g1', item)).watchedSeconds, 60, 'a cache hit carries it');

  // A link clip also stores its probed total, and a cache hit carries both.
  const tiktok = videoLink('video:url:bbbbbbbbbbbbbbbb', {
    url: 'https://www.tiktok.com/@someone/video/9',
    site: 'tiktok.com',
  });
  const linkClip = videoDescriber({
    hot,
    videoFetcher: fakeVideoFetcher({ probe: { ok: true, durationSec: 400, title: null } }),
  });
  const linkWatched = await linkClip.describer.describeVideo('g1', tiktok);
  assert.equal(loose(linkWatched).watchedSeconds, 60);
  assert.equal(loose(linkWatched).totalSeconds, 400);
  assert.equal(loose(cacheView(linkClip.store, 'g1'))[`video:${tiktok.itemId}`].totalSeconds, 400);
  const linkHit = await linkClip.describer.describeVideo('g1', tiktok);
  assert.equal(loose(linkHit).totalSeconds, 400);
  assert.equal(loose(linkHit).watchedSeconds, 60);
  assert.equal(
    'totalSeconds' in loose(cacheView(clip.store, 'g1'))['video:v9'],
    false,
    'an attachment carries its own length'
  );

  const pinned = videoDescriber({ hot });
  const link = videoLink();
  const result = await pinned.describer.describeVideo('g1', link);
  assert.equal(loose(result).state, 'watched');
  assert.equal('watchedSeconds' in loose(result), false);
  assert.equal('watchedSeconds' in loose(cacheView(pinned.store, 'g1'))[`video:${link.itemId}`], false);
  assert.equal('totalSeconds' in loose(cacheView(pinned.store, 'g1'))[`video:${link.itemId}`], false);
  const llmCalls = pinned.llm.calls;
  const firstLlmCallMessages = llmCalls[0].messages;
  assert.equal(firstLlmCallMessages[0].content, VIDEO_PROMPT);
});

// --- A picture's caption is the whole answer ---------------

/** `count` words of five characters each, so a text of known length is built without sentence marks. */
function fiveCharWords(count: number) {
  return Array.from({ length: count }, (_, i) => `mot${i % 10}é`).join(' ');
}

test('describe: a picture keeps every paragraph of the answer, joined into one line', async () => {
  const { result } = await describeWith(
    'A street at night, a man in a red coat.\n\nThe left hand is drawn with six fingers.\n\nA sign reads "OPEN".'
  );
  assert.equal(
    loose(result).text,
    'A street at night, a man in a red coat. The left hand is drawn with six fingers. A sign reads "OPEN".'
  );
});

// A picture, a sticker and an emoji take 750 characters, a GIF 1,000, a video 5,000.
test('describe: a caption of 700 characters is stored as it is', async () => {
  const answer = fiveCharWords(117); // 117 words and 116 spaces: 701 characters
  const summary = fakeSummarize((text) => text);
  const { store } = await describeWith(answer, undefined, summary.summarize);
  const cache = loose(cacheView(store, 'g1'));
  assert.equal(cache.a1.text, answer);
});

// The answer of a second look goes to the summarizer as text, with its media's length.
test('relookImage: the answer goes to summarize with 750 and kind text, and its result is returned', async () => {
  const summary = fakeSummarize(() => 'no charger');
  const store = createStore(memoryAt(tmpDataDir()));
  const describer = createDescriber({
    hot: relookHot(),
    store,
    llm: fakeLlm({ text: '  pas de chargeur,\n juste un reflet ' }),
    imageFetcher: fakeImageFetcher(),
    videoFetcher: fakeVideoFetcher(),
    state: fakeState(),
    summarize: summary.summarize,
  });
  const result = await describer.relookImage('g1', pictureItem('a1'), 'Un chargeur ?');
  assert.deepEqual(summary.calls, [
    { text: 'pas de chargeur, juste un reflet', options: { maxChars: 750, kind: 'text' } },
  ]);
  assert.equal(loose(result).text, 'no charger');
});

// --- Animated custom emoji and stickers ------------------------------------------

// An animated custom emoji or sticker is a GIF, watched as a clip and never from one still.
const MOVING_PROMPTS = { 'describe/gif': 'Loop of {{seconds}} s, up to {{maxChars}}.' };
const EMOJI_GIF = 'https://cdn.discordapp.com/emojis/e2.gif';
const STICKER_GIF = 'https://media.discordapp.net/stickers/s3.gif?size=160';

/** An animated custom emoji's item, as collectEmojiItems lists it. */
function animatedEmojiItem(overrides = {}) {
  return {
    source: 'emoji',
    messageId: 'm1',
    itemId: 'emoji:e2',
    kind: 'emoji',
    url: 'https://cdn.discordapp.com/emojis/e2.webp?size=96',
    name: 'kekw',
    animated: true,
    animationUrl: EMOJI_GIF,
    ...overrides,
  };
}

/** An animated sticker's item, as collectPictures lists it. */
function animatedStickerItem(overrides = {}) {
  return {
    source: 'sticker',
    messageId: 'm1',
    itemId: 'sticker:s3',
    kind: 'sticker',
    url: STICKER_GIF,
    name: 'dance',
    animated: true,
    animationUrl: STICKER_GIF,
    ...overrides,
  };
}

/** Asserts one watch of `clip` with describe-gif, no picture fetched or requested, the text stored watched. */
function assertWatched(run: Rig, itemId: string, clip: string) {
  const { videoFetcher, imageFetcher, llm, store } = run;
  assert.deepEqual(
    videoFetcher.calls.map((c) => [c.fn, c.url]),
    [['fetchGif', clip]]
  );
  assert.equal(imageFetcher.calls.length, 0, 'no still frame is fetched');
  assert.equal(llm.calls.length, 1);
  const [{ messages, options }] = llm.calls;
  assert.equal(options.role, 'video');
  assert.equal(messages[0].content, 'Loop of 15 s, up to 1000.');
  const entry = loose(cacheView(store, 'g1'))[itemId];
  assert.equal(entry.text, 'a man pulls a child back as a train rushes past');
  assert.equal(entry.watched, true);
}

test('describe: an animated emoji is watched from its gif address with describe-gif, stored watched under emoji:<id>', async () => {
  const run = gifDescriber({ hot: gifHot({ prompts: MOVING_PROMPTS }) });
  await run.describer.describe('g1', animatedEmojiItem());
  assertWatched(run, 'emoji:e2', EMOJI_GIF);
});

test('describe: an animated sticker is watched from its animation address with describe-gif, stored watched', async () => {
  const run = gifDescriber({ hot: gifHot({ prompts: MOVING_PROMPTS }) });
  await run.describer.describe('g1', animatedStickerItem());
  assertWatched(run, 'sticker:s3', STICKER_GIF);
});

test('describe: a still emoji and a still sticker are described as pictures, with no clip fetched', async () => {
  const run = gifDescriber({ hot: gifHot({ prompts: MOVING_PROMPTS }), llm: fakeLlm({ text: 'a frog' }) });
  const emoji = animatedEmojiItem({ itemId: 'emoji:e1', animated: false, animationUrl: undefined });
  const sticker = animatedStickerItem({
    itemId: 'sticker:s1',
    url: 'https://media.discordapp.net/stickers/s1.png?size=160',
    animated: false,
    animationUrl: undefined,
  });
  await run.describer.describe('g1', emoji);
  await run.describer.describe('g1', sticker);
  const { videoFetcher, imageFetcher, llm, store } = run;
  assert.equal(videoFetcher.calls.length, 0);
  assert.equal(imageFetcher.calls.length, 2);
  const roles: Array<string> = [];
  for (const { options } of llm.calls) roles.push(String(options.role));
  assert.deepEqual(roles, ['vision', 'vision']);
  const cache = loose(cacheView(store, 'g1'));
  assert.equal(cache['emoji:e1'].text, 'a frog');
  assert.equal(cache['emoji:e1'].watched, undefined);
  assert.equal(cache['sticker:s1'].text, 'a frog');
});

test('describe: an animated emoji whose clip fetch fails is stored as a miss with its reason, no picture request', async () => {
  const run = gifDescriber({
    hot: gifHot({ prompts: MOVING_PROMPTS }),
    videoFetcher: gifFetcher({ ok: false, reason: 'download' }),
  });
  const { describer, llm } = run;
  await describer.describe('g1', animatedEmojiItem());
  assert.equal(llm.calls.length, 0);
  assertGifMiss(run, 'emoji:e2', 'download');
});

// --- A fresh address for every attachment -----------------------------------------

// Every attachment is read from a fresh address, as a GIF is. A signed address lapses, so the
// fakes below answer the stored address as gone (404) and the fresh one as readable.
const STORED_URL = 'https://cdn.discordapp.com/attachments/7/8/file.bin?ex=lapsed';
const FRESH_URL = 'https://cdn.discordapp.com/attachments/7/8/file.bin?ex=renewed';
const FILE_WORDS = 'shopping list: flour, eggs, lemons';

/** One describer for every kind, its fetchers answering a download of STORED_URL as a 404. */
function lapsedRig(
  freshAddress?: (item: Untyped) => Promise<{ url: string; previewUrl: string | null } | null>,
  hot: Untyped = videoHot({ prompts: { 'describe/audio': 'Retell what is heard in up to {{maxChars}} characters.' } })
) {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = fakeLlm({ text: 'a lemon on a table' });
  const reads: Array<string> = [];
  const imageFetcher = fakeImageFetcher((url: string) => {
    reads.push(url);
    return url === STORED_URL ? null : SUCCESSFUL_DOWNLOAD;
  });
  const videoFetcher = {
    ...fakeVideoFetcher(),
    fetchAttachment: (url: string): Promise<Record<string, Untyped>> => {
      reads.push(url);
      return Promise.resolve(
        url === STORED_URL
          ? { ok: false, reason: 'download', status: 404 }
          : { ok: true, dataUrl: CLIP_DATA_URL, mimeType: 'video/mp4', seconds: 12, bytes: 4 }
      );
    },
    fetchGif: (url: string): Promise<Record<string, Untyped>> => {
      reads.push(url);
      return Promise.resolve(
        url === STORED_URL
          ? { ok: false, reason: 'download' }
          : { ok: true, dataUrl: GIF_CLIP_URL, seconds: 4, bytes: 9 }
      );
    },
    fetchAudio: (url: string): Promise<Record<string, Untyped>> => {
      reads.push(url);
      return Promise.resolve(
        url === STORED_URL
          ? { ok: false, reason: 'download' }
          : { ok: true, dataUrl: CLIP_DATA_URL, seconds: 9, bytes: 4 }
      );
    },
  };
  const fetchText = (url: string): Promise<{ ok: boolean; text?: string; reason?: string }> => {
    reads.push(url);
    return Promise.resolve(url === STORED_URL ? { ok: false, reason: 'download' } : { ok: true, text: FILE_WORDS });
  };
  const describer = createDescriber({
    hot,
    store,
    llm,
    imageFetcher,
    videoFetcher,
    state: fakeState(),
    fetchText,
    ...(freshAddress ? { freshAddress } : {}),
  });
  return { describer, store, reads };
}

/** An attachment of `kind` posted with message m7 at the stored address. */
function lapsedAttachment(kind: string, overrides = {}) {
  return {
    source: 'attachment',
    messageId: 'm7',
    itemId: `${kind}-a1`,
    kind,
    url: STORED_URL,
    durationSec: 9,
    ...overrides,
  };
}

test('describe: a picture attachment whose stored address is gone is described from the fresh address of its message', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer, store, reads } = lapsedRig(fresh.freshAddress);
  const result = await describer.describe('g1', lapsedAttachment('image'));
  assert.equal(loose(result ?? {}).text, 'a lemon on a table');
  assert.deepEqual(reads, [FRESH_URL]);
  const [asked] = fresh.calls;
  assert.equal(fresh.calls.length, 1);
  assert.equal(asked.messageId, 'm7');
  assert.equal(store.mediaEntry('g1', 'image-a1')?.text, 'a lemon on a table');
});

test('describeVideo: a video attachment whose stored address is gone is watched from the fresh address of its message', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer, reads } = lapsedRig(fresh.freshAddress);
  const result = await describer.describeVideo('g1', lapsedAttachment('video'));
  assert.equal(loose(result).state, 'watched');
  assert.deepEqual(reads, [FRESH_URL]);
  assert.equal(fresh.calls.length, 1);
});

test('describe: a voice message whose stored address is gone is heard from the fresh address of its message', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer, store, reads } = lapsedRig(fresh.freshAddress);
  const heard = await describer.describeMany('g1', [lapsedAttachment('voice')]);
  assert.equal(heard.descriptions.get('voice-a1'), 'a lemon on a table');
  assert.deepEqual(reads, [FRESH_URL]);
  assert.equal(fresh.calls.length, 1);
  assert.equal(store.mediaEntry('g1', 'voice-a1')?.reason, undefined);
});

test('describe: a text file whose stored address is gone is read from the fresh address of its message', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer, reads } = lapsedRig(fresh.freshAddress);
  const result = await describer.describe('g1', lapsedAttachment('text'));
  assert.equal(loose(result ?? {}).text, FILE_WORDS);
  assert.deepEqual(reads, [FRESH_URL]);
  assert.equal(fresh.calls.length, 1);
});

test('describe: an attachment with no message id is read from its stored address and asks for no fresh one', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer, reads } = lapsedRig(fresh.freshAddress);
  const item = { source: 'attachment', itemId: 'text-a2', kind: 'text', url: 'https://cdn.example.invalid/notes.txt' };
  const result = await describer.describe('g1', item);
  assert.equal(loose(result ?? {}).text, FILE_WORDS);
  assert.deepEqual(reads, ['https://cdn.example.invalid/notes.txt']);
  assert.equal(fresh.calls.length, 0);
});

test('describe: a picture attachment whose message is gone fails as a download miss and stores no description', async () => {
  const fresh = fakeFreshAddress(null);
  const { describer, store, reads } = lapsedRig(fresh.freshAddress);
  const result = await describer.describe('g1', lapsedAttachment('image'));
  assert.equal(result, null);
  assert.equal(fresh.calls.length, 1);
  assert.deepEqual(reads, [STORED_URL]);
  const entry = store.mediaEntry('g1', 'image-a1');
  assert.equal(entry?.miss, true);
  assert.equal(entry?.text, undefined);
});

test('describe: a voice message whose message is gone stays undescribed with the download cause', async () => {
  const fresh = fakeFreshAddress(null);
  const { describer, store } = lapsedRig(fresh.freshAddress);
  const { descriptions } = await describer.describeMany('g1', [lapsedAttachment('voice')]);
  assert.equal(descriptions.size, 0);
  assert.equal(fresh.calls.length, 1);
  assert.equal(store.mediaEntry('g1', 'voice-a1')?.reason, 'download');
});

test('describeVideo: a video link asks for no fresh address', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer } = lapsedRig(fresh.freshAddress);
  await describer.describeVideo('g1', videoLink());
  assert.equal(fresh.calls.length, 0);
});

test('describe: an embedded picture from a link asks for no fresh address', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer, reads } = lapsedRig(fresh.freshAddress);
  await describer.describe('g1', pictureItem('m7#e0', { source: 'embed', messageId: 'm7' }));
  assert.equal(fresh.calls.length, 0);
  assert.deepEqual(reads, ['https://cdn.discordapp.com/x/pic.png']);
});

test('describe: a still sticker asks for no fresh address', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer } = lapsedRig(fresh.freshAddress);
  await describer.describe('g1', animatedStickerItem({ animated: false, animationUrl: undefined, url: STORED_URL }));
  assert.equal(fresh.calls.length, 0);
});

test('describe: a custom emoji asks for no fresh address', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer } = lapsedRig(fresh.freshAddress);
  await describer.describe('g1', animatedEmojiItem({ animated: false, animationUrl: undefined }));
  assert.equal(fresh.calls.length, 0);
});

test('rewatchVideo: the second look at a video attachment whose stored address is gone reads the fresh address', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer, reads } = lapsedRig(fresh.freshAddress, rewatchHot());
  const answer = await describer.rewatchVideo('g1', lapsedAttachment('video'), 'what colour is the car?');
  assert.equal(loose(answer ?? {}).text, 'a lemon on a table');
  assert.deepEqual(reads, [FRESH_URL]);
  assert.equal(fresh.calls.length, 1);
});

test('rewatchGif: the second look at an attached GIF whose stored address is gone reads the fresh address', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer, reads } = lapsedRig(fresh.freshAddress, gifRewatchHot());
  const answer = await describer.rewatchGif('g1', lapsedAttachment('gif'), 'who waves?');
  assert.equal(loose(answer ?? {}).text, 'a lemon on a table');
  assert.deepEqual(reads, [FRESH_URL]);
  assert.equal(fresh.calls.length, 1);
});

// A stored preview address lapses with its url, so a fresh answer without a preview address leaves the url to download.
const STALE_PREVIEW = 'https://media.discordapp.net/attachments/7/8/file.bin?ex=lapsed&width=640';

test('describe: downloads a picture from its fresh address when its stored preview address has lapsed', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const { describer, reads } = lapsedRig(fresh.freshAddress);
  await describer.describe('g1', lapsedAttachment('image', { previewUrl: STALE_PREVIEW }));
  assert.deepEqual(reads, [FRESH_URL]);
});

// Bug: the fresh preview address was dropped, so every picture was downloaded whole and one over the size cap was never seen.
test('describe: downloads a picture from the fresh preview address its message gives', async () => {
  const freshPreview = 'https://media.discordapp.net/attachments/7/8/file.bin?ex=renewed&width=1024';
  const fresh = fakeFreshAddress(FRESH_URL, freshPreview);
  const { describer, reads } = lapsedRig(fresh.freshAddress);
  await describer.describe('g1', lapsedAttachment('image', { previewUrl: STALE_PREVIEW }));
  assert.deepEqual(reads, [freshPreview]);
});

test('relookImage: looks again at a picture from its fresh address when its stored preview address has lapsed', async () => {
  const fresh = fakeFreshAddress(FRESH_URL);
  const hot = videoHot({ prompts: { 'describe/rewatch': REWATCH_PROMPT } });
  const { describer, reads } = lapsedRig(fresh.freshAddress, hot);
  await describer.relookImage('g1', lapsedAttachment('image', { previewUrl: STALE_PREVIEW }), 'What colour?');
  assert.deepEqual(reads, [FRESH_URL]);
});

// Bug: a description whose request is out when the engine stops leaves no trace on its item, so the start
// cannot tell it from an item never tried. The item's entry says `pending` while the request is out.
test('describe: while the vision request is out the item holds a pending entry', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const asked: Array<unknown> = [];
  const llm = {
    complete: (messages: unknown) => {
      asked.push(messages);
      return new Promise<never>(() => {});
    },
  };
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });
  void describer.describe('g1', pictureItem('a-out'));
  for (let tick = 0; tick < 20 && asked.length === 0; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked.length, 1, 'the request went out');
  assert.equal(cacheView(store, 'g1')['a-out']?.pending, true);
});

// Bug: a description of an item that already holds an entry left no mark while its
// request was out, so a stop that cut it left the old text standing as if nothing had been tried. The entry keeps its
// text and says `pending` while the new request is out.
test('describe: while a stale entry is described again its entry keeps its text and holds a pending mark', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  loose(cacheView(store, 'g1')).again = { text: 'une vieille photo', ts: 1 };
  const asked: Array<unknown> = [];
  const llm = {
    complete: (messages: unknown) => {
      asked.push(messages);
      return new Promise<never>(() => {});
    },
  };
  const hot = fakeHot({ config: { media: { recacheBefore: CUTOFF_ISO } } });
  const describer = createDescriber({ hot, store, llm, imageFetcher: fakeImageFetcher(), now: () => CUTOFF + HOUR });
  void describer.describe('g1', pictureItem('again'));
  for (let tick = 0; tick < 20 && asked.length === 0; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked.length, 1, 'the request went out');
  const entry = loose(cacheView(store, 'g1')).again;
  assert.deepEqual([entry.text, entry.pending], ['une vieille photo', true]);
});

// Bug: two picture descriptions hold a line break. The describer joins every
// line of the vision answer into one (src/memory/describe.ts, "the whole answer on one line"), but the summary of a
// long answer is stored as the summarizer returns it, breaks and all.
test('describe: a summary of a long picture answer is stored on one line', async () => {
  const summary = fakeSummarize(() => 'A street scene.\n\nThe left hand has six fingers.');
  const { store } = await describeWith(proseLine(400), undefined, summary.summarize);
  assert.equal(loose(cacheView(store, 'g1')).a1.text, 'A street scene. The left hand has six fingers.');
});

// A `video` request carries its purpose, as a `vision` request does, so its usage row and a
// `models.byPurpose` pin name it. The purpose is one that goes out on the `video` role.
const roleOfPurpose = (purpose: unknown): string | null =>
  Object.entries(PURPOSE_ROLES).find(([name]) => name === purpose)?.[1] ?? null;

test('describeVideo: a watched clip goes out with a purpose of the video role', async () => {
  // Bug: every `video` usage row has a null purpose, so nothing tells a watch from another request.
  const { describer, llm } = videoDescriber();
  await describer.describeVideo('g1', videoAttachment());
  const [call] = llm.calls;
  assert.equal(roleOfPurpose(call.options.purpose), 'video');
});

test('describe: a watched GIF goes out with a purpose of the video role', async () => {
  // Bug: a GIF watch on the video model carries no purpose in its usage row.
  const { describer, llm } = gifDescriber();
  await describer.describe('g1', gifEmbedItem());
  const [call] = llm.calls;
  assert.equal(roleOfPurpose(call.options.purpose), 'video');
});

// --- Every final description is plain text -----------------------------------------

// The describer stores and returns a description with no markdown and no em dash, whatever
// the model wrote, so the persona never reads layout marks as part of what was seen.
const MARKED_ANSWER = 'A **grey** cat \u2014 *asleep* on `the` couch.';
const PLAIN_ANSWER = 'A grey cat, asleep on the couch.';

const stillSticker = (): ReturnType<typeof pictureItem> =>
  pictureItem('sticker:s1', { kind: 'sticker', url: 'https://media.discordapp.net/stickers/s1.png?size=160' });
const stillEmoji = (): ReturnType<typeof pictureItem> =>
  pictureItem('emoji:e1', { source: 'emoji', kind: 'emoji', url: 'https://cdn.discordapp.com/emojis/e1.webp?size=96' });

async function storedStill(item: ReturnType<typeof pictureItem>): Promise<{ returned: string; stored: string }> {
  const store = createStore(memoryAt(tmpDataDir()));
  const describer = createDescriber({
    hot: fakeHot(),
    store,
    llm: fakeLlm({ text: MARKED_ANSWER }),
    imageFetcher: fakeImageFetcher(),
  });
  const result = await describer.describe('g1', item);
  const entry = loose(cacheView(store, 'g1'))[String(item.itemId)] as { text: string };
  return { returned: String(loose(result).text), stored: entry.text };
}

test('describe: a picture answer with emphasis and an em dash is stored and returned plain', async () => {
  // Bug: the caption keeps `**` and the em dash, and the persona reads them as part of the picture.
  assert.deepEqual(await storedStill(pictureItem('a1')), { returned: PLAIN_ANSWER, stored: PLAIN_ANSWER });
});

test('describe: a still sticker answer with emphasis and an em dash is stored and returned plain', async () => {
  assert.deepEqual(await storedStill(stillSticker()), { returned: PLAIN_ANSWER, stored: PLAIN_ANSWER });
});

test('describe: a still emoji answer with emphasis and an em dash is stored and returned plain', async () => {
  assert.deepEqual(await storedStill(stillEmoji()), { returned: PLAIN_ANSWER, stored: PLAIN_ANSWER });
});

test('describe: a watched GIF answer with emphasis and an em dash is stored and returned plain', async () => {
  const { describer, store } = gifDescriber({ llm: fakeLlm({ text: MARKED_ANSWER }) });
  const result = await describer.describe('g1', gifEmbedItem());
  assert.equal(loose(result).text, PLAIN_ANSWER);
  assert.equal(loose(cacheView(store, 'g1'))['m1#e0'].text, PLAIN_ANSWER);
});

test('describeVideo: a video answer with emphasis and an em dash is stored and returned plain', async () => {
  const { describer, store } = videoDescriber({ llm: fakeLlm({ text: MARKED_ANSWER }) });
  const result = await describer.describeVideo('g1', videoAttachment());
  assert.equal(loose(result).text, PLAIN_ANSWER);
  assert.equal(loose(cacheView(store, 'g1'))['video:v1'].text, PLAIN_ANSWER);
});

test('describe: a summary of an over-long picture answer is stored plain', async () => {
  // Bug: the cleanup runs before the summary, and the summarizer's own emphasis is kept.
  const summary = fakeSummarize(() => MARKED_ANSWER);
  const { store } = await describeWith(proseLine(200), undefined, summary.summarize);
  assert.equal(loose(cacheView(store, 'g1')).a1.text, PLAIN_ANSWER);
});

test('relookImage: a second-look answer with emphasis and an em dash is returned plain', async () => {
  const { describer } = relookDescriber({ llm: fakeLlm({ text: MARKED_ANSWER }), now: clock() });
  const result = await describer.relookImage('g1', pictureItem('a1'), 'Le chat dort ?');
  assert.equal(loose(result).text, PLAIN_ANSWER);
});

test('rewatchVideo: a second-look answer with emphasis and an em dash is returned plain', async () => {
  const { describer } = videoDescriber({ hot: rewatchHot(), llm: fakeLlm({ text: MARKED_ANSWER }), now: clock() });
  const result = await describer.rewatchVideo('g1', videoAttachment(), 'Le chat dort ?');
  assert.equal(loose(result).text, PLAIN_ANSWER);
});

test('rewatchGif: a second-look answer with emphasis and an em dash is returned plain', async () => {
  const run = gifDescriber({ hot: gifRewatchHot(), llm: fakeLlm({ text: MARKED_ANSWER }) });
  const result = await run.describer.rewatchGif('g1', gifEmbedItem(), 'Le chat dort ?');
  assert.equal(loose(result).text, PLAIN_ANSWER);
});

/** The system text of the first request `llm` received. */
function systemOf(llm: Rig['llm']): string {
  const [call] = llm.calls;
  const [system] = call.messages;
  return String(system.content);
}

// --- The length of each kind -------------------------------------------------------

// A picture, a sticker and an emoji take 750 characters, a GIF 1,000.
async function promptOfStill(item: ReturnType<typeof pictureItem>): Promise<string> {
  const llm = fakeLlm({ text: 'a cat' });
  const describer = createDescriber({
    hot: fakeHot({ prompts: { 'describe/picture': 'At most {{maxChars}}.' } }),
    store: createStore(memoryAt(tmpDataDir())),
    llm,
    imageFetcher: fakeImageFetcher(),
  });
  await describer.describe('g1', item);
  return systemOf(llm);
}

test('describe: a still sticker is asked for the picture length in {{maxChars}}', async () => {
  // Bug: a sticker takes the GIF length, and its legend line grows past what a sticker needs.
  assert.equal(await promptOfStill(stillSticker()), 'At most 750.');
});

test('describe: a still emoji is asked for the picture length in {{maxChars}}', async () => {
  assert.equal(await promptOfStill(stillEmoji()), 'At most 750.');
});

// --- The real length of a GIF ------------------------------------------------------

// `{{seconds}}` is the length of the clip the model watches, and a GIF longer than the
// watching limit is told that it sees only its first part. The fetcher reports the clip's `seconds` and the whole
// GIF's `totalSeconds`.
function gifClipOf(seconds: number, totalSeconds: number): Rig {
  const hot = gifHot({
    prompts: { 'describe/gif': 'Loop of {{seconds}} s.', labels: { gifCut: 'CUT {seconds} OF {total}' } },
  });
  return gifDescriber({
    hot,
    videoFetcher: gifFetcher({
      ok: true,
      dataUrl: GIF_CLIP_URL,
      mimeType: 'video/mp4',
      seconds,
      totalSeconds,
      bytes: 9,
    }),
  });
}

test('describe: a GIF of 3.24 s is told its length to one decimal and nothing of a cut', async () => {
  // Bug: the prompt says 15 s for every GIF, and the model invents motion for the seconds that do not exist.
  const run = gifClipOf(3.24, 3.24);
  await run.describer.describe('g1', gifEmbedItem());
  assert.equal(systemOf(run.llm), 'Loop of 3.2 s.');
});

test('describe: a GIF of 4 s is told 4, with no decimal', async () => {
  const run = gifClipOf(4, 4);
  await run.describer.describe('g1', gifEmbedItem());
  assert.equal(systemOf(run.llm), 'Loop of 4 s.');
});

test('describe: a GIF longer than the watching limit is told the clip length and the gifCut line with both lengths', async () => {
  // Bug: the model is not told it sees only the start, and describes the clip as the whole GIF.
  const run = gifClipOf(15, 42.46);
  await run.describer.describe('g1', gifEmbedItem());
  assert.equal(systemOf(run.llm), 'Loop of 15 s.\n\nCUT 15 OF 42.5');
});

// --- an answer the provider cut short is no description -------------------------------

// An answer whose finish reason is not a normal stop is asked once more; a second cut is a
// miss with `filter` (the content filter) or `cut` (the output cap or any other abnormal finish).
type Answer = { text: string; finishReason: string; nativeFinishReason?: string };
const FILTERED: Answer = {
  text: 'A woman holds a sign that',
  finishReason: 'content_filter',
  nativeFinishReason: 'PROHIBITED_CONTENT',
};
const CAPPED: Answer = { text: 'Three cats on a roof, the second', finishReason: 'length' };
const whole = (text: string): Answer => ({ text, finishReason: 'stop' });

test('describe: a picture answer the filter cut is asked once more and the second, whole answer is stored', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = fakeLlm([FILTERED, whole('A grey cat on a couch.')]);
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });
  const result = await describer.describe('g1', pictureItem('a1'));
  const [first, second] = llm.calls;
  assert.equal(llm.calls.length, 2);
  assert.deepEqual(second.messages, first.messages, 'the same request');
  assert.equal(loose(result).text, 'A grey cat on a couch.');
  assert.equal(loose(cacheView(store, 'g1')).a1.text, 'A grey cat on a couch.');
});

test('describe: a picture answer the filter cut twice is a miss with reason "filter" and no third request', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = fakeLlm([FILTERED, FILTERED, whole('never asked')]);
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });
  assert.equal(await describer.describe('g1', pictureItem('a1')), null);
  assert.equal(llm.calls.length, 2);
  const entry = loose(cacheView(store, 'g1')).a1;
  assert.deepEqual([entry.miss, entry.reason, entry.text], [true, 'filter', undefined]);
});

test('describe: a picture answer the output cap cut twice is a miss with reason "cut"', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = fakeLlm([CAPPED, CAPPED]);
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });
  assert.equal(await describer.describe('g1', pictureItem('a1')), null);
  const entry = loose(cacheView(store, 'g1')).a1;
  assert.deepEqual([entry.miss, entry.reason, entry.text], [true, 'cut', undefined]);
});

test('describe: a stale picture whose new answers are cut twice keeps its older description', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const cache = loose(cacheView(store, 'g1'));
  cache.a1 = { text: 'an old photo of a harbour', ts: 1 };
  const llm = fakeLlm([FILTERED, FILTERED]);
  const hot = fakeHot({ config: { media: { maxOutputTokens: 120, recacheBefore: CUTOFF_ISO } } });
  const describer = createDescriber({ hot, store, llm, imageFetcher: fakeImageFetcher(), now: () => CUTOFF + HOUR });
  const result = await describer.describe('g1', pictureItem('a1'));
  assert.equal(llm.calls.length, 2);
  assert.equal(loose(result).text, 'an old photo of a harbour');
  assert.equal(cache.a1.text, 'an old photo of a harbour');
});

test('describe: a picture answer that ends normally is stored after one request', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = fakeLlm([whole('A red bicycle.'), whole('never asked')]);
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });
  assert.equal(loose(await describer.describe('g1', pictureItem('a1'))).text, 'A red bicycle.');
  assert.equal(llm.calls.length, 1);
});

test('describe: a still sticker whose answer the filter cut is asked once more and the second answer is stored', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = fakeLlm([FILTERED, whole('A fox waving.')]);
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });
  await describer.describe('g1', pictureItem('sticker:s1', { kind: 'sticker' }));
  assert.equal(llm.calls.length, 2);
  assert.equal(loose(cacheView(store, 'g1'))['sticker:s1'].text, 'A fox waving.');
});

test('describe: a cut picture answer logs its kind and both finish reasons, never its text', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  const llm = fakeLlm([FILTERED, FILTERED]);
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher: fakeImageFetcher() });
  const { logs } = await withCapturedLogs(() => describer.describe('g1', pictureItem('a1')));
  const cuts = logs.filter((entry) => entry.msg === 'describe: cut');
  assert.equal(cuts.length, 2, 'one line per cut answer');
  assert.deepEqual(
    [cuts[0].kind, cuts[0].finishReason, cuts[0].nativeFinishReason],
    ['image', 'content_filter', 'PROHIBITED_CONTENT']
  );
  assert.ok(!JSON.stringify(logs).includes('holds a sign'), 'no text of the answer in any log line');
});

test('describeDataUrl: a caption the filter cut twice is null after two requests', async () => {
  const llm = fakeLlm([FILTERED, FILTERED, whole('never asked')]);
  const describer = createDescriber({
    hot: fakeHot(),
    store: createStore(memoryAt(tmpDataDir())),
    llm,
    imageFetcher: fakeImageFetcher(),
  });
  assert.equal(await describer.describeDataUrl('g1', SUCCESSFUL_DOWNLOAD.dataUrl), null);
  assert.equal(llm.calls.length, 2);
});

test('describeDataUrl: a caption the filter cut is asked once more and the second answer is returned', async () => {
  const llm = fakeLlm([FILTERED, whole('A drawn lighthouse at dusk.')]);
  const describer = createDescriber({
    hot: fakeHot(),
    store: createStore(memoryAt(tmpDataDir())),
    llm,
    imageFetcher: fakeImageFetcher(),
  });
  assert.equal(await describer.describeDataUrl('g1', SUCCESSFUL_DOWNLOAD.dataUrl), 'A drawn lighthouse at dusk.');
});

test('describe: a GIF watch answer the filter cut is asked once more and the second answer is stored', async () => {
  const { describer, llm } = gifDescriber({ llm: fakeLlm([FILTERED, whole('A man runs for a train.')]) });
  assert.equal(loose(await describer.describe('g1', gifEmbedItem())).text, 'A man runs for a train.');
  assert.equal(llm.calls.length, 2);
});

test('describe: a GIF watch answer the filter cut twice is a miss with reason "filter"', async () => {
  const run = gifDescriber({ llm: fakeLlm([FILTERED, FILTERED, whole('never asked')]) });
  const { describer, llm } = run;
  assert.equal(await describer.describe('g1', gifEmbedItem()), null);
  assert.equal(llm.calls.length, 2);
  assertGifMiss(run, 'm1#e0', 'filter');
});

test('describeVideo: a summary the filter cut is asked once more and the second summary is stored', async () => {
  const { describer, store, llm } = videoDescriber({ llm: fakeLlm([FILTERED, whole('Two people dance.')]) });
  const result = await describer.describeVideo('g1', videoAttachment());
  assert.equal(loose(result).text, 'Two people dance.');
  assert.equal(llm.calls.length, 2);
  assert.equal(loose(cacheView(store, 'g1'))['video:v1'].text, 'Two people dance.');
});

test('describeVideo: a summary cut by the output cap twice is an error with reason "cut" and no text', async () => {
  const { describer, store, llm } = videoDescriber({ llm: fakeLlm([CAPPED, CAPPED, whole('never asked')]) });
  assert.deepEqual(await describer.describeVideo('g1', videoAttachment()), { state: 'error', reason: 'cut' });
  assert.equal(llm.calls.length, 2);
  assert.equal(loose(cacheView(store, 'g1'))['video:v1'].text, undefined);
});

test('relookImage: an answer the filter cut is asked once more and the second answer is returned', async () => {
  const { describer, llm } = relookDescriber({ llm: fakeLlm([FILTERED, whole('The sign says open.')]), now: clock() });
  const result = await describer.relookImage('g1', pictureItem('a1'), 'What does the sign say?');
  assert.deepEqual(result, { question: 'What does the sign say?', text: 'The sign says open.' });
  assert.equal(llm.calls.length, 2);
});

test('relookImage: an answer the filter cut twice comes back failed "filter" with no text and nothing cached', async () => {
  const { describer, store, llm } = relookDescriber({ llm: fakeLlm([FILTERED, FILTERED]), now: clock() });
  const result = await describer.relookImage('g1', pictureItem('a1'), 'What does the sign say?');
  assert.deepEqual(result, { question: 'What does the sign say?', failed: 'filter' });
  assert.equal(llm.calls.length, 2);
  assert.deepEqual(Object.keys(cacheView(store, 'g1')), []);
});

test('rewatchVideo: an answer the output cap cut twice comes back failed "cut" with no text', async () => {
  const { describer, llm } = videoDescriber({ hot: rewatchHot(), llm: fakeLlm([CAPPED, CAPPED]), now: clock() });
  const result = await describer.rewatchVideo('g1', videoAttachment(), 'Which colour is the car?');
  assert.deepEqual(result, { question: 'Which colour is the car?', failed: 'cut' });
  assert.equal(llm.calls.length, 2);
});

test('rewatchVideo: an answer the filter cut is asked once more and the second answer is returned', async () => {
  const { describer } = videoDescriber({ hot: rewatchHot(), llm: fakeLlm([FILTERED, whole('red')]), now: clock() });
  const result = await describer.rewatchVideo('g1', videoAttachment(), 'Which colour is the car?');
  assert.deepEqual(result, { question: 'Which colour is the car?', text: 'red' });
});

test('rewatchGif: an answer the filter cut twice comes back failed "filter" with no text', async () => {
  const { describer, llm } = gifDescriber({ hot: gifRewatchHot(), llm: fakeLlm([FILTERED, FILTERED]) });
  const result = await describer.rewatchGif('g1', gifEmbedItem(), 'Who is in the mirror?');
  assert.deepEqual(result, { question: 'Who is in the mirror?', failed: 'filter' });
  assert.equal(llm.calls.length, 2);
});

test('rewatchGif: an answer the filter cut is asked once more and the second answer is returned', async () => {
  const run = gifDescriber({ hot: gifRewatchHot(), llm: fakeLlm([FILTERED, whole('a second woman')]) });
  const result = await run.describer.rewatchGif('g1', gifEmbedItem(), 'Who is in the mirror?');
  assert.deepEqual(result, { question: 'Who is in the mirror?', text: 'a second woman' });
});

// A picture that could not be seen shows it with its reason, as a failed GIF does.
test('failedMedia: a picture miss and a GIF miss map to their error states, a described picture is left out', () => {
  const run = gifDescriber();
  const cache = loose(cacheView(run.store, 'g1'));
  cache.a1 = { miss: true, ts: 1, reason: 'filter' };
  cache.a2 = { text: 'a cat', ts: 1 };
  cache['m1#e0'] = { miss: true, ts: 1, reason: 'download' };
  const failedMedia = loose(run.describer).failedMedia as (
    placeId: string,
    items: Array<object>
  ) => Map<string, object>;
  assert.deepEqual(
    failedMedia('g1', [pictureItem('a1'), pictureItem('a2'), gifEmbedItem()]),
    new Map([
      ['a1', { state: 'error', reason: 'filter' }],
      ['m1#e0', { state: 'error', reason: 'download' }],
    ])
  );
});

// --- every failed picture description keeps its reason ------------------------------------

// A picture's miss names its cause by the codes a GIF's and a video's misses use: `download` for an address that
// answers no picture (a fault, a refused status or type), `timeout`, `size`, `llm` for a failed request, `empty`.
type FetchAnswer = {
  ok?: boolean;
  status?: number;
  contentType?: string;
  contentLength?: number;
  fault?: Error;
};

/** A real image fetcher over a network that answers every request with `answer`. */
function networkFetcher(answer: FetchAnswer): ReturnType<typeof createImageFetcher> {
  const body = Buffer.from('invented-png-bytes');
  const fetchImpl = (): Promise<unknown> => {
    if (answer.fault) return Promise.reject(answer.fault);
    const headers: Record<string, string | undefined> = {
      'content-type': answer.contentType ?? 'image/png',
      'content-length': answer.contentLength === undefined ? undefined : String(answer.contentLength),
    };
    return Promise.resolve({
      ok: answer.ok ?? true,
      status: answer.status ?? 200,
      headers: { get: (name: string): string | null => headers[name.toLowerCase()] ?? null },
      arrayBuffer: (): Promise<ArrayBuffer> =>
        Promise.resolve(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)),
    });
  };
  return createImageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch });
}

/** The cached entry of `item` after one description over `imageFetcher` and `llm`. */
async function missAfter(
  item: { itemId: string; kind: string; url: string },
  imageFetcher:
    { fetchAsDataUrl: ReturnType<typeof createImageFetcher>['fetchAsDataUrl'] } | ReturnType<typeof fakeImageFetcher>,
  llm: ReturnType<typeof fakeLlm> = fakeLlm({ text: 'never asked' })
): Promise<Record<string, Untyped>> {
  const store = createStore(memoryAt(tmpDataDir()));
  const describer = createDescriber({ hot: fakeHot(), store, llm, imageFetcher });
  assert.equal(await describer.describe('g1', item), null);
  return loose(loose(cacheView(store, 'g1'))[item.itemId]);
}

test('describe: a picture whose expired address answers 404 is a miss with reason "download"', async () => {
  const entry = await missAfter(pictureItem('a1'), networkFetcher({ ok: false, status: 404 }));
  assert.deepEqual([entry.miss, entry.reason], [true, 'download']);
});

test('describe: a picture whose download meets a network fault is a miss with reason "download"', async () => {
  const entry = await missAfter(pictureItem('a1'), networkFetcher({ fault: new Error('ECONNRESET') }));
  assert.deepEqual([entry.miss, entry.reason], [true, 'download']);
});

test('describe: a picture whose download runs past its timeout is a miss with reason "timeout"', async () => {
  const fault = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const entry = await missAfter(pictureItem('a1'), networkFetcher({ fault }));
  assert.deepEqual([entry.miss, entry.reason], [true, 'timeout']);
});

test('describe: a picture served as a refused content type is a miss with reason "download"', async () => {
  const entry = await missAfter(pictureItem('a1'), networkFetcher({ contentType: 'image/svg+xml' }));
  assert.deepEqual([entry.miss, entry.reason], [true, 'download']);
});

test('describe: a picture over the size limit is a miss with reason "size"', async () => {
  const entry = await missAfter(pictureItem('a1'), networkFetcher({ contentLength: 9_000_000 }));
  assert.deepEqual([entry.miss, entry.reason], [true, 'size']);
});

test('describe: a picture whose model request fails is a miss with reason "llm"', async () => {
  const err = new Error('OpenRouter HTTP 502: bad gateway');
  loose(err).statusCode = 502;
  const entry = await missAfter(pictureItem('a1'), fakeImageFetcher(), fakeLlm(err));
  assert.deepEqual([entry.miss, entry.reason], [true, 'llm']);
});

test('describe: a picture whose answer is empty is a miss with reason "empty"', async () => {
  const entry = await missAfter(pictureItem('a1'), fakeImageFetcher(), fakeLlm({ text: '   ' }));
  assert.deepEqual([entry.miss, entry.reason], [true, 'empty']);
});

test('describe: a still sticker whose address answers 404 is a miss with reason "download"', async () => {
  const sticker = pictureItem('sticker:s1', { kind: 'sticker' });
  const entry = await missAfter(sticker, networkFetcher({ ok: false, status: 404 }));
  assert.deepEqual([entry.miss, entry.reason], [true, 'download']);
});

test('describe: a still emoji whose model request fails is a miss with reason "llm"', async () => {
  const emoji = pictureItem('emoji:e1', { kind: 'emoji' });
  const entry = await missAfter(emoji, fakeImageFetcher(), fakeLlm(new Error('OpenRouter HTTP 500')));
  assert.deepEqual([entry.miss, entry.reason], [true, 'llm']);
});

// A picture's miss waits the miss TTL and is tried again, whatever its reason; `size` is a video's permanent miss only.
test('describe: a picture miss with reason "size" older than the miss TTL is tried again', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  loose(cacheView(store, 'g1')).a1 = { miss: true, ts: 1, reason: 'size' };
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({
    hot: fakeHot(),
    store,
    llm: fakeLlm({ text: 'A lighthouse at dusk.' }),
    imageFetcher,
    now: () => 1 + 2 * HOUR,
  });
  assert.equal(loose(await describer.describe('g1', pictureItem('a1'))).text, 'A lighthouse at dusk.');
});

test('describe: a picture miss with reason "download" younger than the miss TTL is not tried again', async () => {
  const store = createStore(memoryAt(tmpDataDir()));
  loose(cacheView(store, 'g1')).a1 = { miss: true, ts: 1, reason: 'download' };
  const imageFetcher = fakeImageFetcher();
  const describer = createDescriber({ hot: fakeHot(), store, llm: fakeLlm({ text: 'x' }), imageFetcher, now: () => 2 });
  assert.equal(await describer.describe('g1', pictureItem('a1')), null);
  assert.equal(imageFetcher.calls.length, 0);
});

// A voice message and an audio file reach the describer (src/memory/describe.ts) on the
// existing `video` role through `describe/audio`, from the prefill (src/pipeline/media-prefill.ts); a failure leaves the item
// undescribed with its cause, and a refused file is not retried forever. A text file keeps its preview with no model. A stored
// text form is English with speech and on-screen text quoted in their language: one that is mostly another script is described
// again once, then kept and marked. A fake model and fake fetchers; no provider is added.

const AUDIO_CLIP = 'data:video/mp4;base64,YXVkaW8=';
const VIDEO_PROVIDER = { order: ['test-host'], allow_fallbacks: false };
const HEARD = 'she says "грибы рано в этом году"';
const NOW = Date.parse('2026-11-05T12:00:00.000Z');

function audioRig({
  video = 'x/flash',
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the default widens the parameter a caller replaces
  fetched = { ok: true, dataUrl: AUDIO_CLIP, seconds: 9, bytes: 4 } as Rec,
  now = () => NOW,
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the default widens the parameter a caller replaces
  answer = { text: HEARD, model: 'x/flash' } as unknown,
} = {}) {
  const store = createStore(memoryAt(tempDir('nep-media-memory-')));
  const llm = fakeLlm(answer);
  const fetchedUrls: Array<string> = [];
  const videoFetcher = {
    ...fakeVideoFetcher(),
    fetchAudio: (url: string) => {
      fetchedUrls.push(url);
      return Promise.resolve(fetched);
    },
  };
  const hot = {
    config: {
      models: { routes: chainsOf({ vision: 'x/vision', video }) },
      media: { maxOutputTokens: 120, video: { provider: VIDEO_PROVIDER } },
      context: { vision: { fetchTimeoutMs: 10_000 } },
    },
    prompts: {
      'describe/picture': 'Describe.',
      'describe/audio': 'Retell what is heard in up to {{maxChars}} characters.',
    },
  };
  const describer = createDescriber({
    hot,
    store,
    llm,
    videoFetcher,
    now,
    state: fakeState(),
  });
  return { describer, llm, fetchedUrls, store };
}

const voiceItem = (kind: string) => ({
  source: 'attachment',
  messageId: 'm1',
  itemId: `${kind}-1`,
  kind,
  url: `https://cdn.example.invalid/${kind}-1.ogg`,
  name: 'x.ogg',
  durationSec: 9,
});

for (const kind of ['voice', 'audio']) {
  test(`a ${kind} reaches the describer on the video role, through describe-audio, and is kept as its text form`, async () => {
    const { describer, llm, fetchedUrls } = audioRig();
    const { descriptions } = await describer.describeMany('g1', [voiceItem(kind)]);
    assert.equal(descriptions.get(`${kind}-1`), HEARD);
    assert.deepEqual(fetchedUrls, [`https://cdn.example.invalid/${kind}-1.ogg`]);
    assert.equal(llm.calls.length, 1);
    const { options, messages } = llm.calls[0];
    assert.equal(options.role, 'video');
    assert.equal(options.model, 'x/flash');
    assert.deepEqual(options.provider, VIDEO_PROVIDER);
    const request = JSON.stringify(messages);
    assert.ok(request.includes('Retell what is heard'), 'the prompt of the stage');
    assert.ok(request.includes(AUDIO_CLIP), 'the clip goes in the request');
    assert.equal(describer.cachedDescriptions('g1', [voiceItem(kind)]).get(`${kind}-1`), HEARD);
  });

  test(`a ${kind} already told makes no second request`, async () => {
    const { describer, llm } = audioRig();
    await describer.describeMany('g1', [voiceItem(kind)]);
    await describer.describeMany('g1', [voiceItem(kind)]);
    assert.equal(llm.calls.length, 1);
  });

  test(`a ${kind} makes no request when the video role is off`, async () => {
    const { describer, llm, fetchedUrls } = audioRig({ video: '' });
    const { descriptions } = await describer.describeMany('g1', [voiceItem(kind)]);
    assert.equal(descriptions.size, 0);
    assert.deepEqual([llm.calls.length, fetchedUrls.length], [0, 0]);
  });

  test(`a ${kind} whose file cannot be fetched stays undescribed with its cause, and costs no request`, async () => {
    const { describer, llm, store } = audioRig({ fetched: { ok: false, reason: 'download' } });
    const { descriptions } = await describer.describeMany('g1', [voiceItem(kind)]);
    assert.equal(descriptions.size, 0);
    assert.equal(llm.calls.length, 0);
    assert.equal(store.mediaEntry('g1', `${kind}-1`)?.reason, 'download');
  });

  test(`a refused ${kind} is never fetched again, however late`, async () => {
    let at = NOW;
    const { describer, fetchedUrls } = audioRig({ fetched: { ok: false, reason: 'size' }, now: () => at });
    await describer.describeMany('g1', [voiceItem(kind)]);
    at = NOW + 365 * 86_400_000;
    await describer.describeMany('g1', [voiceItem(kind)]);
    assert.equal(fetchedUrls.length, 1);
  });

  test(`a ${kind} that fails for a passing cause is tried again after the hour`, async () => {
    let at = NOW;
    const { describer, fetchedUrls } = audioRig({ fetched: { ok: false, reason: 'download' }, now: () => at });
    await describer.describeMany('g1', [voiceItem(kind)]);
    await describer.describeMany('g1', [voiceItem(kind)]);
    assert.equal(fetchedUrls.length, 1, 'not at once');
    at = NOW + 2 * 3_600_000;
    await describer.describeMany('g1', [voiceItem(kind)]);
    assert.equal(fetchedUrls.length, 2);
  });

  // An answer the provider cut short is asked once more, a second cut is a miss.
  test(`a ${kind} whose answer the filter cut twice stays undescribed with the reason "filter"`, async () => {
    const cut = { text: 'she says "грибы', finishReason: 'content_filter' };
    const { describer, store, llm } = audioRig({ answer: [cut, cut, { text: HEARD, finishReason: 'stop' }] });
    const { descriptions } = await describer.describeMany('g1', [voiceItem(kind)]);
    assert.equal(descriptions.size, 0);
    assert.equal(llm.calls.length, 2);
    assert.equal(store.mediaEntry('g1', `${kind}-1`)?.reason, 'filter');
  });

  test(`a ${kind} whose first answer the filter cut is kept from the second answer`, async () => {
    const cut = { text: 'she says "грибы', finishReason: 'content_filter' };
    const { describer, store } = audioRig({ answer: [cut, { text: HEARD, finishReason: 'stop' }] });
    await describer.describeMany('g1', [voiceItem(kind)]);
    assert.equal(store.mediaEntry('g1', `${kind}-1`)?.text, HEARD);
  });
}

test('a binary file is no kind a model can tell, and no request is made for it', async () => {
  assert.equal(isDescribable({ kind: 'file' }), false);
  const { describer, llm } = audioRig();
  const { descriptions } = await describer.describeMany('g1', [{ ...voiceItem('file'), itemId: 'z1' }]);
  assert.equal(descriptions.size, 0);
  assert.equal(llm.calls.length, 0);
});

test('a text file is kept as its text form from its own words, with no model', async () => {
  const store = createStore(memoryAt(tempDir('nep-media-memory-')));
  const llm = fakeLlm({ text: 'never asked' });
  const describer = createDescriber({
    hot: {
      config: { models: { routes: chainsOf({ vision: 'x/vision' }) } },
      prompts: { 'describe/picture': 'Describe.' },
    },
    store,
    llm,
    fetchText: () => Promise.resolve({ ok: true, text: 'marzipan recipes' }),
  });
  const item = { ...voiceItem('text'), itemId: 't1', url: 'https://x.invalid/notes.txt' };
  const { descriptions } = await describer.describeMany('g1', [item]);
  assert.equal(descriptions.get('t1'), 'marzipan recipes');
  assert.equal(llm.calls.length, 0);
});

/** A describer of text files that reads `body`, with a fake summarizer answering `answer` over the bound. */
function textFileRig(body: string, answer: string) {
  const calls: Array<{ text: string; options: { maxChars: number; kind: string } }> = [];
  const summarize = (text: string, options: { maxChars: number; kind: 'picture' | 'GIF' | 'video' | 'text' }) => {
    calls.push({ text, options });
    return Promise.resolve(Array.from(text).length > options.maxChars ? answer : text);
  };
  const describer = createDescriber({
    hot: {
      config: { models: { routes: chainsOf({ vision: 'x/vision' }) } },
      prompts: { 'describe/picture': 'Describe.' },
    },
    store: createStore(memoryAt(tempDir('nep-media-memory-'))),
    llm: fakeLlm({ text: 'never asked' }),
    fetchText: () => Promise.resolve({ ok: true, text: body }),
    summarize,
  });
  const item = { ...voiceItem('text'), itemId: 't1', url: 'https://x.invalid/notes.txt' };
  const described = async () => (await describer.describeMany('g1', [item])).descriptions.get('t1');
  return { calls, described };
}

// A text over its bound is summarized or kept whole, never cut.
test('a text file over 2000 characters goes to summarize once and its summary is the text form', async () => {
  // Catches: a long file cut silently at 2000 characters.
  const body = `${'marzipan recipes, '.repeat(150)}the end`;
  const { calls, described } = textFileRig(body, 'a list of marzipan recipes');
  assert.equal(await described(), 'a list of marzipan recipes');
  assert.deepEqual(calls, [{ text: body, options: { maxChars: 2000, kind: 'text' } }]);
});

// A text over its bound is summarized or kept whole, never cut.
test('a summary of a text file still over 2000 characters is the text form whole', async () => {
  // Catches: the summary cut at the bound.
  const longer = `${'a long retelling, '.repeat(130)}done`;
  const { described } = textFileRig('marzipan recipes, '.repeat(150), longer);
  assert.equal(await described(), longer);
});

// ---------- the standard of a stored text form ----------

function pictureRig(answers: Array<Rec>) {
  const store = createStore(memoryAt(tempDir('nep-media-memory-')));
  const llm = fakeLlm(answers);
  const describer = createDescriber({
    hot: {
      config: { models: { routes: chainsOf({ vision: 'x/vision' }) }, media: { maxOutputTokens: 120 } },
      prompts: { 'describe/picture': 'Describe.' },
    },
    store,
    llm,
    imageFetcher: fakeImageFetcher(),
  });
  const item = { itemId: 'p1', kind: 'image', url: 'https://x.invalid/p.png' };
  return { describer, llm, store, item };
}

test('a description mostly in another script is described again once, and the English one is kept', async () => {
  const { describer, llm, item } = pictureRig([{ text: 'маяк на скале у моря' }, { text: 'a lighthouse on a cliff' }]);
  const { descriptions } = await describer.describeMany('g1', [item]);
  assert.equal(llm.calls.length, 2);
  assert.equal(descriptions.get('p1'), 'a lighthouse on a cliff');
});

// The mark's name follows its standards (src/memory/describe.ts): `offScript`.
test('a description that fails twice is kept and marked, with no third request', async () => {
  const { describer, llm, store, item } = pictureRig([{ text: 'маяк на скале' }, { text: 'маяк на скале у моря' }]);
  const { descriptions } = await describer.describeMany('g1', [item]);
  assert.equal(llm.calls.length, 2);
  assert.equal(descriptions.get('p1'), 'маяк на скале у моря');
  assert.equal(store.mediaEntry('g1', 'p1')?.offScript, true);
});

test('text quoted in its own language is the standard: one request, no mark', async () => {
  const quoted = 'a sign reads "добро пожаловать в наш прекрасный город" on a wall';
  const { describer, llm, store, item } = pictureRig([{ text: quoted }]);
  const { descriptions } = await describer.describeMany('g1', [item]);
  assert.equal(llm.calls.length, 1);
  assert.equal(descriptions.get('p1'), quoted);
  assert.equal(store.mediaEntry('g1', 'p1')?.offScript, undefined);
});

// A `video` request carries its purpose, as a `vision` request does. The purpose is one that
// goes out on the `video` role.
test('a voice message goes out to the describer with a purpose of the video role', async () => {
  // Bug: the retelling of a voice message leaves a usage row with a null purpose.
  const { describer, llm } = audioRig();
  await describer.describeMany('g1', [voiceItem('voice')]);
  const { options } = llm.calls[0];
  assert.equal(Object.entries(PURPOSE_ROLES).find(([name]) => name === options.purpose)?.[1], 'video');
});

// The script check of a stored text form (src/memory/text-standard.ts) and who it applies to: a description a model writes of
// what it sees is held to English with quotes in their own language; a transcript and what the persona voiced are quoted speech as a
// whole, so they stay in the language spoken. A fake model and a fake fetcher; synthetic content.

const UNQUOTED = 'грибы рано в этом году, и дождь идёт каждый день';

test('a transcript with no quotation marks stays as heard: one request and no mark', async () => {
  const store = createStore(memoryAt(tempDir('nep-media-standard-')));
  const llm = fakeLlm({ text: UNQUOTED, model: 'x/flash' });
  const describer = createDescriber({
    hot: {
      config: {
        models: { routes: chainsOf({ vision: 'x/vision', video: 'x/flash' }) },
        media: { maxOutputTokens: 120 },
      },
      prompts: { 'describe/picture': 'Describe.', 'describe/audio': 'Retell in up to {{maxChars}} characters.' },
    },
    store,
    llm,
    videoFetcher: {
      ...fakeVideoFetcher(),
      fetchAudio: () => Promise.resolve({ ok: true, dataUrl: 'data:video/mp4;base64,YQ==', seconds: 9, bytes: 1 }),
    },
    state: fakeState(),
  });
  const item = { source: 'attachment', messageId: 'm1', itemId: 'v1', kind: 'voice', url: 'https://x.invalid/v.ogg' };
  const { descriptions } = await describer.describeMany('g1', [item]);
  assert.equal(descriptions.get('v1'), UNQUOTED);
  assert.equal(llm.calls.length, 1);
  assert.equal(store.mediaEntry('g1', 'v1')?.offScript, undefined);
});

// A paid description outlives the cache's cap and a reopen: it lives on its item's row of `media` (src/memory/store-media.ts),
// which the cap retires and the describer takes up again, and a failed refresh keeps the success and its cooldown.

const EXPORT_HOUR = 3_600_000;
const T = Date.parse('2026-11-03T12:00:00Z');
const picture = (itemId: string) => ({ itemId, kind: 'image', url: 'https://media.test/picture.png' });
const video = { itemId: 'v1', kind: 'video', source: 'attachment', url: 'https://media.test/clip.mp4', bytes: 1000 };
const textOf = (value: unknown): unknown => Reflect.get(Object(value), 'text');

async function fixture(responses: Parameters<typeof fakeLlm>[0]) {
  const clock = { at: T };
  const hot = {
    config: {
      models: { routes: chainsOf({ vision: 'fake/vision', video: 'fake/video' }) },
      media: { maxOutputTokens: 120, recacheBefore: null as string | null, video: { errorRetryMinutes: 60 } },
    },
    prompts: {
      'describe/picture': 'Describe.',
      'describe/video': 'Summarize.',
      'describe/rewatch': 'Answer {{question}}.',
    },
  };
  let memory = await openTestMemory({ now: () => clock.at, iface: () => 'synthetic' });
  let store = createStore({ dataDir: memory.dataDir, memoryDb: memory.memoryDb });
  const llm = fakeLlm(responses);
  const imageFetcher = fakeImageFetcher();
  const videoFetcher = fakeVideoFetcher();
  const describer = () => createDescriber({ hot, store, llm, imageFetcher, videoFetcher, now: () => clock.at });
  return {
    clock,
    hot,
    llm,
    imageFetcher,
    videoFetcher,
    describer,
    get store() {
      return store;
    },
    async reopen() {
      await store.flushSettled();
      const dataDir = memory.dataDir;
      await memory.close();
      memory = await openTestMemory({ dataDir, now: () => clock.at, iface: () => 'synthetic' });
      store = createStore({ dataDir, memoryDb: memory.memoryDb });
    },
    close: () => memory.close(),
  };
}

// Losing an active cache entry must not lose a description that already cost a model request.
test('an evicted description survives database reopen without another download or model request', async () => {
  const run = await fixture([{ text: 'a grey cat' }, { text: 'a red boat' }]);
  try {
    assert.equal(textOf(await run.describer().describe(placeOfRoot(run.store, 'g1'), picture('a1'))), 'a grey cat');
    const place = placeOfRoot(run.store, 'g1');
    for (let n = 1; n < MEDIA_CACHE_ENTRIES; n += 1)
      run.store.putMediaEntry(place, `web:${n}`, { text: 'ordinary cached page', ts: 1 });
    run.clock.at += 1000;
    await run.describer().describe(place, picture('a2'));
    await run.store.flushSettled();
    const cache = run.store.mediaEntries(place);
    assert.deepEqual([Object.keys(cache).length, Object.hasOwn(cache, 'a1')], [MEDIA_CACHE_ENTRIES, false]);
    await run.reopen();
    assert.equal(run.store.mediaEntry(placeOfRoot(run.store, 'g1'), 'a1'), undefined);
    assert.equal(textOf(await run.describer().describe(placeOfRoot(run.store, 'g1'), picture('a1'))), 'a grey cat');
    const llmCalls = run.llm.calls;
    assert.equal(llmCalls.length, 2);
    const imageFetcherCalls = run.imageFetcher.calls;
    assert.equal(imageFetcherCalls.length, 2);
    await run.store.flushSettled();
    assert.equal(Object.keys(run.store.mediaEntries(placeOfRoot(run.store, 'g1'))).length, MEDIA_CACHE_ENTRIES);
  } finally {
    await run.close();
  }
});

// Refreshing one question must not overwrite the video's independent summary.
test('an explicit video rewatch keeps its latest answer and the base summary across reopen', async () => {
  const run = await fixture([{ text: 'someone dances' }, { text: 'rouge' }, { text: 'bleu' }]);
  const question = 'Quelle couleur ?';
  const key = hashedKey('video:v1:q', 'quelle couleur ?');
  try {
    assert.equal(textOf(await run.describer().describeVideo(placeOfRoot(run.store, 'g1'), video)), 'someone dances');
    assert.equal(textOf(await run.describer().rewatchVideo(placeOfRoot(run.store, 'g1'), video, question)), 'rouge');
    run.clock.at += 59 * 60_000;
    assert.equal(
      textOf(await run.describer().rewatchVideo(placeOfRoot(run.store, 'g1'), video, '  quelle   COULEUR ? ')),
      'rouge'
    );
    const llmCalls = run.llm.calls;
    assert.equal(llmCalls.length, 2, 'the existing question TTL still makes this answer free');
    run.clock.at += 2 * 60_000;
    assert.equal(textOf(await run.describer().rewatchVideo(placeOfRoot(run.store, 'g1'), video, question)), 'bleu');
    assert.equal(llmCalls.length, 3, 'an explicit rewatch after the TTL asks again');
    const videoFetcherCalls = run.videoFetcher.calls;
    assert.equal(videoFetcherCalls.length, 3);
    await run.reopen();
    const summary = run.store.getMediaDescription(placeOfRoot(run.store, 'g1'), 'video:v1');
    assert.deepEqual([summary?.text, summary?.describedAt, summary?.model], ['someone dances', T, 'fake/video']);
    assert.equal(run.store.getMediaDescription(placeOfRoot(run.store, 'g1'), key)?.answer, 'bleu');
    assert.equal(textOf(await run.describer().describeVideo(placeOfRoot(run.store, 'g1'), video)), 'someone dances');
    assert.equal(llmCalls.length, 3, 'a base-summary lookup is independent of question refreshes');
  } finally {
    await run.close();
  }
});

// A failed refresh must retain the paid caption and its retry deadline through a process restart.
test('failed stale refresh retains its success and cooldown across reopen before a later successful retry', async () => {
  const run = await fixture([
    { text: 'an old caption' },
    new Error('synthetic model failure'),
    { text: 'a fresh caption' },
  ]);
  try {
    assert.equal(textOf(await run.describer().describe(placeOfRoot(run.store, 'g1'), picture('a1'))), 'an old caption');
    const hotConfig = run.hot.config;
    hotConfig.media.recacheBefore = new Date(T + 1).toISOString();
    run.clock.at += 2 * EXPORT_HOUR;
    const failedAt = run.clock.at;
    assert.equal(textOf(await run.describer().describe(placeOfRoot(run.store, 'g1'), picture('a1'))), 'an old caption');
    await run.reopen();
    const retained = run.store.getMediaDescription(placeOfRoot(run.store, 'g1'), 'a1');
    assert.deepEqual(
      [retained?.text, retained?.describedAt, retained?.model, retained?.refreshFailedAt],
      ['an old caption', T, 'fake/vision', failedAt]
    );
    run.clock.at += 30 * 60_000;
    assert.equal(textOf(await run.describer().describe(placeOfRoot(run.store, 'g1'), picture('a1'))), 'an old caption');
    const llmCalls = run.llm.calls;
    assert.equal(llmCalls.length, 2, 'the persisted failure stamp still suppresses retry within the hour');
    run.clock.at += 31 * 60_000;
    assert.equal(
      textOf(await run.describer().describe(placeOfRoot(run.store, 'g1'), picture('a1'))),
      'a fresh caption'
    );
    assert.equal(llmCalls.length, 3);
    await run.reopen();
    const fresh = run.store.getMediaDescription(placeOfRoot(run.store, 'g1'), 'a1');
    assert.deepEqual(
      [fresh?.text, fresh?.describedAt, fresh?.model],
      ['a fresh caption', failedAt + 61 * 60_000, 'fake/vision']
    );
  } finally {
    await run.close();
  }
});

// Tests for src/memory/describe.ts when a media role is off (its chain in `models.routes` is empty).
// A picture, sticker, link thumbnail or custom emoji needs the vision role; a GIF or a video needs the video role. An
// item whose role is off is not described: no download, no model request, no cache entry. The turn then tells the persona
// (tests/src/behavior/turn-ability-route.test.ts).

const describeLoose = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

const DESCRIBE_VIDEO_CFG = {
  provider: { order: ['pinned'], allow_fallbacks: false },
  maxOutputTokens: 400,
  maxRequestTokens: 60_000,
  timeoutMs: 90_000,
  toolTimeoutMs: 60_000,
  sites: ['youtube.com'],
  ytdlpPath: 'yt-dlp-test',
  ffmpegPath: 'ffmpeg-test',
  errorRetryMinutes: 60,
};

/**
 * A describer over fakes whose roles run on the models of `base`, an optional role left out on its default; the fakes
 * record every request and download.
 * A role's model is its chain's.
 */
function describeRig(base: Record<string, unknown>) {
  const hot = {
    config: {
      models: { routes: chainsOnDefaults(base) },
      media: { maxOutputTokens: 120, video: DESCRIBE_VIDEO_CFG },
      context: { vision: { fetchTimeoutMs: 10_000 } },
    },
    prompts: {
      'describe/picture': 'Describe this picture.',
      'describe/video': 'Watch this clip and say what happens.',
    },
  };
  const llm = fakeLlm({ text: 'a described thing' });
  const imageFetcher = fakeImageFetcher();
  const videoFetcher = fakeVideoFetcher();
  const store = createStore(memoryAt(tempDir('nep-describe-off-')));
  const describer = createDescriber({ hot, store, llm, imageFetcher, videoFetcher, state: fakeState() });
  return { describer, llm, imageFetcher, videoFetcher, store };
}

const describePicture = (itemId: string, kind = 'image', url = 'https://cdn.discordapp.com/x/pic.png') => ({
  itemId,
  kind,
  url,
});

const clip = {
  source: 'attachment',
  messageId: 'm1',
  itemId: 'v1',
  kind: 'video',
  url: 'https://cdn.discordapp.com/attachments/1/2/clip.mp4',
  name: 'clip.mp4',
  durationSec: 12,
  bytes: 1000,
};

const ON = { vision: 'x/vision', video: 'x/video' };

// Bug caught: a null vision model read as its default, so a picture is sent to a model the settings never chose.
test('describeMany: a picture with vision off is not downloaded, not sent, and not described', async () => {
  const off = describeRig({ ...ON, vision: null });
  const { descriptions } = await off.describer.describeMany('g1', [describePicture('a1')], { maxNew: 5 });
  assert.equal(descriptions.size, 0);
  const llmCalls = off.llm.calls;
  assert.equal(llmCalls.length, 0, 'no model request');
  const imageFetcherCalls = off.imageFetcher.calls;
  assert.equal(imageFetcherCalls.length, 0, 'no download');
});

// Bug caught: the off check blocking the picture path with vision on (the guard on the other side of the test above).
test('describeMany: the same picture with vision on is described, one request', async () => {
  const on = describeRig(ON);
  const { descriptions } = await on.describer.describeMany('g1', [describePicture('a1')], { maxNew: 5 });
  assert.equal(descriptions.get('a1'), 'a described thing');
  const llmCalls = on.llm.calls;
  assert.equal(llmCalls.length, 1);
});

// Bug caught: video off but a GIF still captioned through the vision model's one-frame path.
test('describeMany: a GIF with video off is not described even while vision is on', async () => {
  const off = describeRig({ ...ON, video: null });
  const gif = describePicture('g1', 'gif', 'https://cdn.discordapp.com/x/anim.gif');
  const { descriptions } = await off.describer.describeMany('g1', [gif], { maxNew: 5 });
  assert.equal(descriptions.size, 0);
  const llmCalls = off.llm.calls;
  assert.equal(llmCalls.length, 0, 'no model request on either role');
  const imageFetcherCalls = off.imageFetcher.calls;
  const videoFetcherCalls = off.videoFetcher.calls;
  assert.equal(imageFetcherCalls.length + videoFetcherCalls.length, 0, 'no download');
});

// Bug caught: the video role's off state also silencing pictures (a GIF is video, a picture is vision).
test('describeMany: a picture is still described while only video is off', async () => {
  const off = describeRig({ ...ON, video: null });
  const { descriptions } = await off.describer.describeMany('g1', [describePicture('a1')], { maxNew: 5 });
  assert.equal(descriptions.get('a1'), 'a described thing');
});

// Bug caught: the GIF check keyed on the wrong role, so a GIF with video on is left undescribed.
// A GIF is never described from one frame.
test('describeMany: a GIF with video on is described', async () => {
  const on = describeRig(ON);
  describeLoose(on.videoFetcher).fetchGif = () =>
    Promise.resolve({ ok: true, dataUrl: 'data:video/mp4;base64,AAAA', mimeType: 'video/mp4', seconds: 3, bytes: 3 });
  const gif = {
    ...describePicture(
      'g1',
      'gif',
      'https://images-ext-1.discordapp.net/external/t/https/media.tenor.com/x/AAAAe/still.png'
    ),
    source: 'embed',
    messageId: 'm1',
    name: 'Tenor',
    animationUrl: 'https://images-ext-1.discordapp.net/external/v/https/media.tenor.com/x/AAAPo/loop.mp4',
  };
  await on.describer.describeMany('g1', [gif], { maxNew: 5 });
  const llmCalls = on.llm.calls;
  assert.ok(llmCalls.length >= 1, 'a request went out');
});

// Bug caught: a clip sent to the video model that is switched off.
test('describeVideos: a video with video off is not fetched, not sent, and not watched', async () => {
  const off = describeRig({ ...ON, video: null });
  const { videos } = await off.describer.describeVideos('g1', [clip], { maxNew: 5 });
  assert.equal(videos.has('v1'), false);
  const llmCalls = off.llm.calls;
  assert.equal(llmCalls.length, 0);
  const videoFetcherCalls = off.videoFetcher.calls;
  assert.equal(videoFetcherCalls.length, 0);
});

// Bug caught: the guard of the test above blocking the video path with video on.
test('describeVideos: a video with video on is watched', async () => {
  const on = describeRig(ON);
  const { videos } = await on.describer.describeVideos('g1', [clip], { maxNew: 5 });
  assert.equal(describeLoose(videos.get('v1')).state, 'watched');
});

// yt-dlp takes the engine proxy for every site, read at the moment of each fetch, and goes direct while the
// engine is direct. `media.video.proxy` and `media.video.proxySites` are gone, so a layer that still sets them changes
// nothing. The describer and the YouTube check take `proxy`, the engine's proxy of the moment (src/net/proxy.ts,
// `ProxyMonitor.current`), in place of the stored video proxy. Fake fetchers and a fake model; nothing goes out.

const PROXY = 'socks5h://login:pass-word@proxy.example:1080';

const VIDEO = {
  provider: null,
  maxOutputTokens: 400,
  maxRequestTokens: 60_000,
  timeoutMs: 90_000,
  toolTimeoutMs: 60_000,
  sites: ['youtube.com', 'youtu.be', 'tiktok.com', 'vk.com'],
  ytdlpPath: 'yt-dlp-test',
  ffmpegPath: 'ffmpeg-test',
  errorRetryMinutes: 60,
  // Retired keys a private layer may still hold: neither may limit the engine proxy to a site list.
  proxy: '',
  proxySites: ['youtube.com'],
};

const hot = {
  config: {
    models: { routes: chainsOf({ vision: 'x/haiku', video: 'x/video-model' }) },
    media: { maxOutputTokens: 120, video: VIDEO },
    context: { vision: { fetchTimeoutMs: 10_000 } },
  },
  prompts: { 'describe/picture': 'Describe this picture.', 'describe/video': 'Watch this clip and say what happens.' },
};

let count = 0;
function dataDir(): string {
  count += 1;
  const dir = path.join(tempDir('nep-proxy-video-'), String(count));
  fs.mkdirSync(dir);
  return dir;
}

function link(url: string, site: string) {
  return {
    source: 'link',
    messageId: 'm1',
    itemId: `video:url:${String(count).padStart(16, '0')}`,
    kind: 'link',
    url,
    site,
    name: 'A title',
    durationSec: null,
  };
}

function describerWith(proxy: () => string | null) {
  const videoFetcher = fakeVideoFetcher({ probe: { ok: true, durationSec: 125, title: null } });
  const describer = createDescriber({
    hot,
    store: createStore(memoryAt(dataDir())),
    llm: fakeLlm({ text: 'someone dances' }),
    imageFetcher: fakeImageFetcher(),
    videoFetcher,
    state: fakeState(),
    proxy,
  });
  return { describer, videoFetcher };
}

const SITES: Array<[string, string]> = [
  ['https://www.youtube.com/watch?v=abc', 'youtube.com'],
  ['https://www.tiktok.com/@a/video/1', 'tiktok.com'],
  ['https://vk.com/video-1_2', 'vk.com'],
];

test('every video site goes through the engine proxy while it is in force, whatever the old site list says', async () => {
  // Catches: only YouTube goes through the proxy, as under `media.video.proxySites`, and TikTok shows the server's address.
  for (const [url, site] of SITES) {
    const { describer, videoFetcher } = describerWith(() => PROXY);
    await describer.describeVideo('g1', link(url, site));
    assert.deepEqual(
      videoFetcher.calls.map((call) => call.fn),
      ['probeSite', 'fetchSiteClip'],
      url
    );
    for (const call of videoFetcher.calls) assert.equal(call.options.proxy, PROXY, `${call.fn} ${url}`);
  }
});

test('with the engine direct, yt-dlp runs with no proxy', async () => {
  // Catches: the describer keeps a proxy it read at start, so downloads fail on the dead proxy after the switch.
  const { describer, videoFetcher } = describerWith(() => null);
  await describer.describeVideo('g1', link('https://www.youtube.com/watch?v=abc', 'youtube.com'));
  for (const call of videoFetcher.calls) assert.equal(call.options.proxy, null, call.fn);
});

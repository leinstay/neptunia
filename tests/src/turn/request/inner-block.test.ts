// Tests for src/turn/request/inner-block.ts: `<inner>`, the persona's own state that lasts between turns. Contract:
//   innerBlockOf({ myDay: Array<string>, calls: Array<string>, intentions: string | null, errands: string | null, feedback: string | null,
//     previousThink: { text; ageMs?: number } | null }, labels: Labels,
//     resolveRef: (text: string) => string): string
// Every stored text in it passes through `resolveRef` (src/turn/request/refs.ts), so a line's identity never reaches
// the model raw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { innerBlockOf } from '../../../../src/turn/request/inner-block.ts';
import { shippedLabels } from '../../../fixtures/shipped-labels.ts';
import { userText } from '../../../../src/behavior/prompt.ts';
import { withCapturedLogs } from '../../../fixtures/capture-logs.ts';
import { coreTurn, NOW, rawMessage, requestText } from '../../../fixtures/turn-harness.ts';

const EMPTY = { myDay: [], calls: [], intentions: null, errands: null, feedback: null, previousThink: null };
const resolveRef = (text: string): string => text.replaceAll('src:fake:m77:1', '#12');

test('an intention renders through resolveRef, with no identity left raw', () => {
  // Bug: an intention made in an earlier turn carries `src:` identities the persona cannot read.
  const text = innerBlockOf({ ...EMPTY, intentions: 'απάντησε στο src:fake:m77:1' }, shippedLabels, resolveRef);
  assert.ok(text.includes('απάντησε στο #12'));
  assert.doesNotMatch(text, /src:fake/);
});

test('the previous think renders through resolveRef too', () => {
  // Bug: only intentions are resolved, and the persona's unresolved thought quotes an identity.
  const previousThink = { text: 'περιμένω το src:fake:m77:1' };
  const text = innerBlockOf({ ...EMPTY, previousThink }, shippedLabels, resolveRef);
  assert.ok(text.includes('#12'));
  assert.doesNotMatch(text, /src:fake/);
});

test('a purpose in a line of <my_day> renders through resolveRef, with no identity left raw', () => {
  // Bug: `<my_day>` prints an intention's purpose as stored, so a heartbeat reads `src:` identities it cannot use.
  const myDay = ['Your day:', '[09:00] you set an intention: απάντησε στο src:fake:m77:1'];
  const text = innerBlockOf({ ...EMPTY, myDay }, shippedLabels, resolveRef);
  assert.ok(text.includes('απάντησε στο #12'), text);
  assert.doesNotMatch(text, /src:fake/);
});

test("nothing of the persona's own state renders no text", () => {
  // Bug: an empty `<inner>` with empty subtags reaches the request.
  assert.equal(innerBlockOf(EMPTY, shippedLabels, resolveRef).trim(), '');
});

const MIN_MS = 60_000;

/** The fixture's context with `chatLines` lines of chat and a 30-minute window for the previous think. */
const withChatLines = (chatLines: number) => ({
  context: {
    channelMessages: chatLines,
    neighborMessages: 5,
    neighborMaxAgeMinutes: 60,
    neighborMaxChannels: 8,
    maxMessageChars: 800,
    gapMarkerMinutes: 20,
    otherProfiles: 6,
    caps: { interlocutor: 2500, aboutChat: 2500, people: 4000, neighbors: 3000 },
    vision: {
      maxImages: 2,
      tokensPerImage: 400,
      imageSize: 512,
      recentImages: 0,
      recentImageMinutes: 0,
      maxBytes: 1_500_000,
      fetchTimeoutMs: 10_000,
    },
    pull: { scanMessages: 20, maxChannels: 1, sameAudience: true },
    previousThink: { minutes: 30 },
  },
});

const thinkBlock = (text: string) => /<previous_think>\n([\s\S]*?)\n<\/previous_think>/.exec(text)?.[1] ?? null;

/** The `#n` the request's `<chat>` gives the line that reads `words`, null when the chat does not show it. */
function chatNumberOf(text: string, words: string): number | null {
  const chat = /<chat>\n([\s\S]*?)\n<\/chat>/.exec(text)?.[1] ?? '';
  const line = chat.split('\n').find((one) => one.includes(words));
  const n = line ? /^#(\d+)/.exec(line)?.[1] : undefined;
  return n === undefined ? null : Number(n);
}

/**
 * Two turns in #general: the first answers `βρες κάτι` with a think that names that line by the `#n` its request gave
 * it, the persona's reply goes out, and Zoë and Alice write two more lines, the last of which starts the second turn.
 */
async function thinkAcrossTurns(chatLines: number) {
  const clock = { t: NOW };
  const earlier = ['ένα', 'δύο'].map((content, i) =>
    rawMessage({ id: `e${i}`, ts: NOW - 9000 + i * 1000, authorId: 'u2', authorName: 'Zoë', content })
  );
  const firstAnswer = (request: Array<{ content?: unknown }>) => {
    const n = chatNumberOf(userText(request[1]?.content), 'βρες κάτι');
    return `<think>Alice asked at #${String(n)}</think><msg>ναι</msg>`;
  };
  const run = await coreTurn({
    answers: [firstAnswer, '<skip/>'],
    earlier,
    config: withChatLines(chatLines),
    runner: { now: () => clock.t },
    onAnswer: (index, history) => {
      if (index !== 0) return;
      history.push(rawMessage({ id: 'm2', ts: NOW + MIN_MS, authorId: 'u2', authorName: 'Zoë', content: 'το βιβλίο' }));
      history.push(rawMessage({ id: 'm3', ts: NOW + 2 * MIN_MS, content: 'και τώρα;' }));
    },
  });
  clock.t = NOW + 3 * MIN_MS;
  await withCapturedLogs(() => run.again());
  return { first: requestText(run.llm, 0), second: requestText(run.llm, 1) };
}

test('a #n in the carried think is the number the same request gives that line in <chat>', async () => {
  // Bug: the store kept the persona's think with the numbers of the request it was written in, so after the reply and two more
  // lines the carried `#n` named another line of the new transcript.
  const { first, second } = await thinkAcrossTurns(4);
  const before = chatNumberOf(first, 'βρες κάτι');
  const now = chatNumberOf(second, 'βρες κάτι');
  assert.ok(before !== null && now !== null && before !== now, `the line moved: #${before} then #${now}`);
  const carried = thinkBlock(second) ?? '';
  assert.deepEqual(
    [...carried.matchAll(/#(\d+)/g)].map((match) => Number(match[1])),
    [now],
    carried
  );
});

test('a line the new <chat> no longer shows leaves no #n in the carried think', async () => {
  // Bug: the old number stayed in the think and named whichever line holds it in the new transcript.
  const { second } = await thinkAcrossTurns(2);
  assert.equal(chatNumberOf(second, 'βρες κάτι'), null, 'the line is out of the window');
  const carried = thinkBlock(second) ?? '';
  assert.ok(carried.includes('Alice asked at'), carried);
  assert.doesNotMatch(carried, /#\d/);
});

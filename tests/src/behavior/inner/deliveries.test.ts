// Tests for the deliveries of a wake (src/behavior/inner/deliveries.ts): a held post the drain sends after the turn
// completed. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendDeliveries, partnerOfDelivery } from '../../../../src/behavior/inner/deliveries.ts';
import { personaRecord } from '../../../../src/behavior/inner/persona-sources.ts';
import type { InnerContext, InnerTurnParams } from '../../../../src/behavior/inner/types.ts';
import { openMemoryDb } from '../../../../src/memory/db/open.ts';
import { dbOf } from '../../../../src/memory/db/types.ts';
import { applyWakeQueueWrite, deliveriesIn, deliveryOf, wakeOf } from '../../../../src/memory/db/wake-queue.ts';
import type { WakeQueueUpdate } from '../../../../src/memory/db/wake-queue.ts';
import { createAddressing } from '../../../../src/memory/store-addresses.ts';
import { createAdmin } from '../../../../src/admin.ts';
import { createInnerLife } from '../../../../src/behavior/inner.ts';
import { createEventDoor } from '../../../../src/interface/door.ts';
import { createIntentionService } from '../../../../src/intentions/service.ts';
import { createIntentionStores } from '../../../../src/intentions/store.ts';
import { notOk } from '../../../../src/interface/port.ts';
import { CODE } from '../../../../src/tools/codes.ts';
import { skillRegistry } from '../../../../src/tools/registry.ts';
import { openTestMemory } from '../../../fixtures/memory-db/service.ts';
import { tempDir } from '../../../fixtures/tmp.ts';
import { call, completionOf, toolAnswer } from '../../../fixtures/tool-answers.ts';
import { DISCORD, fakeStore, hotWith, personaGrants, rawMessage } from '../../../fixtures/turn-harness.ts';
import { useIface, world } from '../../../fixtures/turn-world.ts';
import type { Fake } from '../../../fixtures/turn-world.ts';
import { worldTurnRunner } from '../../../fixtures/world-runner.ts';
import '../../../../src/tools/operations/index.ts';

const AT = Date.parse('2026-11-03T10:00:00.000Z');
const NOW = AT + 3_600_000;
const CLI_DM = 'cli:dm:owner';

test("a wake's post into a cli DM is recorded under that DM, not the home interface's", async () => {
  // Bug: a wake runs outside any event, so a DM named by its partner alone took the home interface: the line of a cli DM
  // went to `discord:dm:<partner>`, with its vector, where a Discord reader of the same native id finds it.
  const handle = openMemoryDb(':memory:');
  try {
    const appended: Array<string> = [];
    const record = {
      iterate() {
        throw new Error('not read');
      },
      append(placeId: string) {
        appended.push(placeId);
      },
    };
    const memoryDb = { readHandle: () => null, namespace: () => 'discord' };
    const seam = { db: () => dbOf(handle), run: <T>(work: () => T): T => work() };
    const store = createAddressing({ memoryDb, seam }).methods();
    const db = dbOf(handle);
    db.prepare(
      "INSERT INTO wakes (id, kind, queued_at, payload, state) VALUES ('w1', 'heartbeat', 0, '{}', 'running')"
    ).run();
    const payload = {
      chat: { iface: 'cli', chatId: CLI_DM },
      content: { text: 'a synthetic post' },
      said: { text: 'a synthetic post', replyId: null, repliedAuthorId: null, accountIds: [] },
    };
    db.prepare(
      "INSERT INTO deliveries (key, wake_id, target, payload, state, queued_at) VALUES ('d1', 'w1', ?, ?, 'queued', ?)"
    ).run(CLI_DM, JSON.stringify(payload), NOW);
    const life = {
      log: { info() {}, warn() {}, error() {}, debug() {} },
      now: () => NOW,
      dataDir: '/nowhere',
      writes: Promise.resolve(),
      wakes: {
        backend: {
          read: () => handle,
          write: (update: Parameters<typeof applyWakeQueueWrite>[1]) =>
            Promise.resolve(applyWakeQueueWrite(handle, update)),
        },
        loaded: true,
      },
      states: new Map([['persona', { stopped: false }]]),
      port: {
        send: () => Promise.resolve({ status: 'ok', ref: { messageId: 'sent-1' }, parts: [], at: NOW }),
      },
      reads: {
        chatInfo: () => Promise.resolve({ chat: { rootId: null, partnerId: 'owner' } }),
      },
      record: personaRecord(record, store, () => []),
    };

    await sendDeliveries(life as unknown as InnerContext, ['d1']);

    assert.deepEqual(appended, [CLI_DM]);
  } finally {
    handle.close();
  }
});

const asking = (answer: unknown) => ({
  log: { warn() {} },
  reads: {
    chatInfo: () => {
      if (answer instanceof Error) throw answer;
      return Promise.resolve(answer);
    },
  },
});

const CHAT = { iface: 'fake', chatId: 'c' };

test("a delivery's partner comes from the chat the interface describes", async () => {
  // Bug: `privateAccountId: null` on every delivery files a DM's line away from its partner.
  const life = asking({ chat: { rootId: null, partnerId: 'n1' } });
  assert.equal(await partnerOfDelivery(life as never, CHAT), 'n1');
});

test("a root's chat has no partner, whatever it names", async () => {
  // Bug: a channel with a stray partner field files a group's line under one person's DM.
  const life = asking({ chat: { rootId: 'g1', partnerId: 'n1' } });
  assert.equal(await partnerOfDelivery(life as never, CHAT), null);
});

test('an interface that cannot describe the chat gives no partner and no throw', async () => {
  // Bug: a failed read after the send loses the said line of a message already sent.
  assert.equal(await partnerOfDelivery(asking(new Error('gone')) as never, CHAT), null);
});

useIface('fake');

const ROOT = 'g1';

const MINUTE = 60_000;

const HOUR = 60 * MINUTE;

const T = Date.parse('2026-10-31T12:00:00Z');

const LEASE_MS = MINUTE;

const SILENT = { info() {}, warn() {}, error() {}, debug() {} };

const INNER_TASK = 'Nobody wrote to you; read the wake block.';

const CLIENT = { user: { id: 'self-id', username: 'Bot' }, channels: { cache: new Map() } };

/** The answer of a model call that never comes back: the process dies inside it. */
const DIES = Object.freeze({ dies: true });

type Memory = Awaited<ReturnType<typeof openTestMemory>>;

type PauseFlags = { paused?: boolean; pausedAt?: string };

/** What one start of the core is given: the model's answers in turn (the last repeats), and how it dies. */
type Start = {
  publicationBoundary?: unknown;
  answers: ReadonlyArray<unknown>;
  /** The memory write that leaves a delivery queued never answers: the process dies right after that commit. */
  dieAtCommit?: boolean;
  /** The port the inner life sends through (the world's by default). */
  port?: Fake;
  /** Called with the inner life when a write first leaves a delivery queued, right after that commit. */
  atCommit?: (life: ReturnType<typeof createInnerLife>) => void;
};

/** The record of the persona's lines (src/memory/record.ts), as the turn runner and the inner life append to it. */
type Record_ = {
  lines: Array<unknown>;
  append(placeId: string, lines: ReadonlyArray<unknown>, options?: unknown): Promise<void>;
  iterate(): Array<unknown>;
};

/** A record that keeps every line appended to it, in order, and lists nothing back. */
function keptRecord(): Record_ {
  const lines: Array<unknown> = [];
  return {
    lines,
    append: (_placeId, appended) => {
      lines.push(...appended);
      return Promise.resolve();
    },
    iterate: () => [],
  };
}

/** The lines of `record` of `kind` in chat c1, each as `<kind>:<message id>`. */
function linesOf(record: Record_, kind: string): Array<string> {
  return record.lines
    .filter((line) => Reflect.get(Object(line), 'kind') === kind)
    .filter((line) => Reflect.get(Object(Reflect.get(Object(line), 'scope')), 'channel') === 'c1')
    .map((line) => `${kind}:${String(Reflect.get(Object(line), 'messageId'))}`);
}

/** The facts the wake of `params` showed the persona. */
function factsOf(params: InnerTurnParams | undefined): Array<unknown> {
  const wake = params?.inner.wake;
  return wake?.facts ?? [];
}

/** The texts of the sends that reached `port`, in order. */
function sendsOf(port: Fake): Array<unknown> {
  return port.calls.filter((one) => one.op === 'send').map((one): unknown => Reflect.get(Object(one.args[1]), 'text'));
}

/** The idempotency keys of the messages `port` holds in c1, in the order they were sent. */
function keysOf(port: Fake): Array<string | null> {
  return port.messagesIn('c1').map((message) => message.sentUnder?.idempotencyKey ?? null);
}

/** The persona's calls of a turn's result as `<skill>:<code>`, in the order they made them. */
function actionsOf(result: unknown): Array<string> {
  const inner: unknown = Reflect.get(Object(result), 'inner');
  const actions: unknown = Reflect.get(Object(inner), 'actions');
  if (!Array.isArray(actions)) return [];
  return actions.map((action: unknown) => {
    const skill: unknown = Reflect.get(Object(action), 'skill');
    const code: unknown = Reflect.get(Object(action), 'code');
    return `${String(skill)}:${typeof code === 'string' ? code : ''}`;
  });
}

/** The result status of the persona's call of `skill` in a turn's result, or null. */
function resultOf(result: unknown, skill: string): unknown {
  const inner: unknown = Reflect.get(Object(result), 'inner');
  const actions: unknown = Reflect.get(Object(inner), 'actions');
  if (!Array.isArray(actions)) return null;
  const found: unknown = actions.find((action: unknown) => Reflect.get(Object(action), 'skill') === skill);
  if (found === undefined) return null;
  const status: unknown = Reflect.get(Object(found), 'result');
  return status;
}

/** The service's read connection, which its JS source leaves untyped; refused when the database is not open. */
function readHandleOf(memory: Memory): { db: object } {
  const handle: unknown = memory.memoryDb.readHandle();
  const db: unknown = typeof handle === 'object' && handle !== null ? Reflect.get(handle, 'db') : null;
  if (typeof db !== 'object' || db === null) throw new Error('the memory database is not open');
  return { db };
}

/** A model that answers `answers` in turn, records each request and the sends `port` had when it came, and can die. */
function scriptedModel(answers: ReadonlyArray<unknown>, port: Fake, died: () => void) {
  const requests: Array<string> = [];
  const sendsAtRequest: Array<number> = [];
  return {
    requests,
    sendsAtRequest,
    complete: (messages: unknown, options?: unknown): Promise<unknown> => {
      const tools: unknown = Reflect.get(Object(options), 'tools');
      requests.push(JSON.stringify({ messages, tools }));
      sendsAtRequest.push(sendsOf(port).length);
      const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
      if (answer === DIES) {
        died();
        return new Promise<unknown>(() => {});
      }
      return Promise.resolve(completionOf(answer));
    },
  };
}

/**
 * The live config of the core: the inner life in `mode`, the heartbeat on only when asked (every hour, no jitter).
 * PR 7d: the switches are code and a heartbeat holds to intention changes.
 */
function hotOf(mode: 'live' | 'shadow', heartbeat: boolean) {
  const hot = hotWith({
    tools: { loop: { maxSteps: 3, timeBudgetMs: 20000, maxCallsPerStep: 4 } },
    access: personaGrants(['lore.list', 'message.create', 'message.edit', 'message.react.add', 'intention.set']),
    config: {
      wakes: {
        mode,
        tickSeconds: 60,
        review: { historyDays: 14 },
        caps: { perChain: 3 },
      },
      heartbeat: heartbeat ? { enabled: true, everyMinutes: 60, jitterMinutes: 0 } : { enabled: false },
    },
  });
  Object.assign(hot.config.context, { turnLeaseMs: LEASE_MS });
  Object.assign(hot.config, { intentions: { expiresDays: 14, maxOpen: 20 } });
  Object.assign(hot.prompts, { 'turn/inner': INNER_TASK });
  return hot;
}

/**
 * One core over a data directory, started with `first`: the memory database, a real turn runner and an inner life with
 * its door, over the world's channel c1. `restart(start)` opens a new database and builds a new runner and inner life over the same
 * directory, as a new process would; what ran in the old ones is left hanging. The clock, the intentions, the pause
 * flags and the interface outlive a restart.
 */
async function core(
  first: Start,
  {
    mode = 'live',
    heartbeat = false,
    record = null,
  }: { mode?: 'live' | 'shadow'; heartbeat?: boolean; record?: Record_ | null } = {}
) {
  // The heartbeat has no place: with reads that say no interface answers, it runs in its stand-in (drain.ts).
  const reads = heartbeat
    ? { chatInfo: world().reads.chatInfo.bind(world().reads), offers: () => false }
    : world().reads;
  world().channel({
    id: 'c1',
    name: 'chan-c1',
    placeId: ROOT,
    permissions: { send: true },
    historyMessages: [rawMessage({ id: 'm1', ts: T - HOUR, content: 'καλή σας μέρα' })],
  });
  const port = world().port;
  const clock = { t: T };
  const hot = hotOf(mode, heartbeat);
  const dataDir = tempDir('nep-inner-wake-sends-');
  const flags: PauseFlags = {};
  const service = createIntentionService({
    stores: createIntentionStores({ now: () => clock.t, log: SILENT }),
    hot,
    now: () => clock.t,
    log: SILENT,
  });
  const calls: Array<InnerTurnParams> = [];
  const results: Array<unknown> = [];

  /** A turn runner over the world, with a model that answers `answers`, reading the records of `memory`. */
  const runnerOf = (answers: ReadonlyArray<unknown>, died: () => void, memory: Memory | null = null) => {
    const llm = scriptedModel(answers, port, died);
    const store = fakeStore();
    const admin = createAdmin({
      discord: DISCORD,
      hot,
      store,
      client: CLIENT,
      isServedRoot: (id: unknown) => id === ROOT,
      port,
      reads: world().reads,
      intentions: service,
      now: () => clock.t,
    });
    const runner = worldTurnRunner({
      hot,
      store,
      llm,
      calibrator: { ratio: 1, apply: (value: number) => value, observe: () => {} },
      now: () => clock.t,
      skills: skillRegistry(),
      journal: null,
      ...(memory ? { journalDb: () => readHandleOf(memory).db } : {}),
      ...(record ? { record } : {}),
      runOp: admin.runSkillOp,
      runOwnOp: admin.runOwnSkillOp,
      runInitiativeOp: admin.runInitiativeSkillOp,
      intentions: service,
    });
    return { llm, runner };
  };

  const open = async (start: Start) => {
    let died: () => void = () => {};
    const dead = new Promise<'died'>((resolve) => (died = () => resolve('died')));
    const memory = await openTestMemory({
      dataDir,
      config: { context: { turnLeaseMs: LEASE_MS } },
      now: () => clock.t,
    });
    const { llm, runner } = runnerOf(start.answers, died, memory);
    // The sends the port had when a delivery was first recorded queued (null while none was).
    const committed: { sends: number | null } = { sends: null };
    let life: ReturnType<typeof createInnerLife> | null = null;
    const memoryDb = {
      readHandle: () => memory.memoryDb.readHandle(),
      writeOperational: (write: Parameters<typeof memory.memoryDb.writeOperational>[0]) =>
        memory.memoryDb.writeOperational(write),
      memoryWrite: async (update: WakeQueueUpdate): Promise<unknown> => {
        // The synthetic persisted completion models a restricted producer, including malformed stored metadata.
        const stored =
          update.op === 'finish-group' && Object.hasOwn(start, 'publicationBoundary')
            ? {
                ...update,
                done: update.done.map((item) => ({
                  ...item,
                  deliveries: item.deliveries.map((delivery) => ({
                    ...delivery,
                    payload: {
                      ...(delivery.payload && typeof delivery.payload === 'object' ? delivery.payload : {}),
                      publicationBoundary: start.publicationBoundary,
                    },
                  })),
                })),
              }
            : update;
        const answer: unknown = await memory.memoryDb.memoryWrite(stored);
        if (committed.sends === null && deliveriesIn(readHandleOf(memory), 'queued').length > 0) {
          committed.sends = sendsOf(port).length;
          if (life) start.atCommit?.(life);
          if (start.dieAtCommit === true) {
            died();
            return new Promise<unknown>(() => {});
          }
        }
        return answer;
      },
    };
    let busy = 0;
    const door = createEventDoor({ handlers: { 'inner.wake': (event: object) => life?.onWake(event) }, log: SILENT });
    life = createInnerLife({
      hot,
      dataDir,
      turns: {
        isAnyBusy: () => busy > 0,
        runTurn: async (params: InnerTurnParams) => {
          calls.push(params);
          busy += 1;
          try {
            const result: unknown = await runner.runTurn(params);
            results.push(result);
            return result;
          } finally {
            busy -= 1;
          }
        },
      },
      intentions: service,
      reads,
      // The inner life's record names no place (src/behavior/inner/persona-sources.ts).
      ...(record ? { record: { ...record, append: (lines: ReadonlyArray<unknown>) => record.append('', lines) } } : {}),
      iface: () => 'fake',
      chatName: (id: string) => `chan-${id}`,
      submit: (event: object) => door.submit(event),
      store: { state: { data: flags } },
      meter: { run: async (fn: () => unknown) => ({ result: await fn(), usd: 0, requests: 1, voice: 0 }) },
      memoryDb,
      port: start.port ?? port,
      rng: () => 0.5,
      now: () => clock.t,
      log: SILENT,
    });
    return { memory, life, llm, dead, committed };
  };

  let current = await open(first);
  return {
    clock,
    service,
    port,
    calls,
    results,
    runnerOf,
    get life() {
      return current.life;
    },
    get memory(): Memory {
      return current.memory;
    },
    get llm() {
      return current.llm;
    },
    /** Resolves once this start's process died (a model call or a write that never answers). */
    get dead() {
      return current.dead;
    },
    get committed() {
      return current.committed;
    },
    async restart(start: Start) {
      await current.memory.close();
      current = await open(start);
    },
    close: () => current.memory.close(),
  };
}

type Core = Awaited<ReturnType<typeof core>>;

/** A one-off intention of the persona in c1 due at `dueAt`, and the id of the wake it gives. */
function dueIntention(run: Core, dueAt: number): { id: string; wakeId: string } {
  const made = run.service.set({ purpose: 'ask how the trip went', dueAt, placeId: 'c1', scope: 'group' });
  if (!made.ok) throw new Error(`intention not set: ${made.code}`);
  return { id: made.intention.id, wakeId: `inner.wake:intention_due:${made.intention.id}:${dueAt}` };
}

test("a wake turn's message.create is held until the completion, then the port gets it once under its delivery's key", async () => {
  const run = await core({ answers: [toolAnswer('', [call('message.create', { text: 'καλημέρα' })]), '<skip/>'] });
  try {
    const { wakeId } = dueIntention(run, T - MINUTE);
    await run.life.tick();
    assert.deepEqual(run.llm.sendsAtRequest, [0, 0], 'nothing reached the port while the turn ran');
    assert.equal(run.committed.sends, 0, 'nothing reached the port before the completion recorded the delivery');
    assert.deepEqual(actionsOf(run.results[0]), ['message.create:held']);
    assert.equal(resultOf(run.results[0], 'message.create'), 'ok');
    assert.deepEqual(sendsOf(run.port), ['καλημέρα']);
    const [key] = keysOf(run.port);
    assert.ok(key, 'the send carries a key');
    const delivery = deliveryOf(readHandleOf(run.memory), key);
    assert.equal(delivery?.state, 'sent');
    assert.equal(delivery?.wakeId, wakeId);
    assert.equal(delivery?.target, 'c1');
    assert.equal(wakeOf(readHandleOf(run.memory), wakeId)?.state, 'handled');
    run.clock.t += MINUTE;
    await run.life.tick();
    assert.deepEqual(sendsOf(run.port), ['καλημέρα'], 'a sent delivery never leaves again');
  } finally {
    await run.close();
  }
});

for (const [name, answer, sent] of [
  ['leaves the work unfinished', ['<skip/>'], []],
  ['continues it with a new send', [toolAnswer('', [call('message.create', { text: 'ξανά' })]), '<skip/>'], ['ξανά']],
] as const) {
  test(`an interrupted send reaches the persona's next turn as a fact, wakes nothing, and the persona ${name}`, async () => {
    // Bug: the interruption stays in an operational log, or the stored work resends itself after the restart.
    const run = await core({ answers: ['<msg>καλησπέρα</msg>', '<skip/>'], dieAtCommit: true });
    try {
      dueIntention(run, T - MINUTE);
      const tick = run.life.tick().then(() => 'ended' as const);
      await Promise.race([run.dead, tick]);
      await run.restart({ answers: [...answer] });
      run.clock.t = T + 10 * MINUTE;
      await run.life.tick();
      assert.deepEqual(sendsOf(run.port), [], 'no wake and no send come from the record alone');
      assert.equal(run.calls.length, 1, 'recovery asks the model nothing');
      dueIntention(run, run.clock.t + MINUTE);
      run.clock.t += 2 * HOUR;
      await run.life.tick();
      assert.equal(run.calls.length, 2, "the persona's next turn runs");
      assert.match(JSON.stringify(run.calls.at(-1)?.inner), /interrupted/);
      assert.deepEqual(sendsOf(run.port), sent);
    } finally {
      await run.close();
    }
  });
}

test('a crash after completion abandons the held message across repeated starts', async () => {
  const run = await core({ answers: ['<msg>καλησπέρα</msg>', '<skip/>'], dieAtCommit: true });
  try {
    dueIntention(run, T - MINUTE);
    const tick = run.life.tick().then(() => 'ended' as const);
    assert.equal(await Promise.race([run.dead, tick]), 'died', 'the completion recorded the held send');
    assert.deepEqual(sendsOf(run.port), [], 'the process died before anything was sent');
    const [held] = deliveriesIn(readHandleOf(run.memory), 'queued');
    assert.ok(held, 'completion retained the exact payload and effect key');
    await run.restart({ answers: ['<skip/>'] });
    run.clock.t = T + 10 * MINUTE;
    await run.life.tick();
    // Restart retains the held action as evidence without authorizing its delivery.
    assert.deepEqual(sendsOf(run.port), []);
    const interrupted = deliveryOf(readHandleOf(run.memory), held.key);
    assert.equal(interrupted?.state, 'failed');
    assert.deepEqual(interrupted?.payload, held.payload);
    assert.equal(Reflect.get(Object(interrupted?.receipt), 'code'), 'interrupted');
    assert.equal(run.calls.length, 1, 'recovery creates no feedback turn');
    await run.restart({ answers: ['<skip/>'] });
    run.clock.t += MINUTE;
    await run.life.tick();
    assert.deepEqual(sendsOf(run.port), [], 'a second start leaves the abandoned action terminal');
    assert.equal(deliveryOf(readHandleOf(run.memory), held.key)?.state, 'failed');
    assert.equal(run.calls.length, 1);
  } finally {
    await run.close();
  }
});

test('a live send that lost its answer is reconciled at restart without another send', async () => {
  const world_ = world().port;
  let reached: () => void = () => {};
  const sent = new Promise<void>((resolve) => (reached = resolve));
  const reconcilable: Fake = { ...world_, capabilities: () => ({ ...world_.capabilities(), reconcile: true }) };
  const losing: Fake = {
    ...reconcilable,
    send: (chat, content, options) => {
      void world_.send(chat, content, options).then(reached);
      return new Promise(() => {});
    },
  };
  // A live completion may send. Recovery may only reconcile that already attempted send.
  const run = await core({ answers: ['<msg>καλησπέρα</msg>', '<skip/>'], port: losing });
  try {
    dueIntention(run, T - MINUTE);
    void run.life.tick();
    await sent;
    assert.deepEqual(sendsOf(run.port), ['καλησπέρα']);
    const [key] = keysOf(run.port);
    assert.ok(key);
    assert.equal(deliveryOf(readHandleOf(run.memory), key)?.state, 'sending');
    await run.restart({ answers: ['<skip/>'], port: reconcilable });
    run.clock.t = T + 10 * MINUTE;
    await run.life.tick();
    assert.deepEqual(sendsOf(run.port), ['καλησπέρα'], 'the lost answer is reconciled without replay');
    assert.equal(deliveryOf(readHandleOf(run.memory), key)?.state, 'sent', 'the reconcile found it posted');
    assert.equal(run.calls.length, 1, 'reconciliation creates no feedback turn');
  } finally {
    await run.close();
  }
});

test('a crash before completion retains the original turn without rerunning or sending', async () => {
  // A read beside the post leaves the persona something to read, so the turn asks the model again, and dies there.
  const run = await core({
    answers: [toolAnswer('', [call('message.create', { text: 'πρώτη' }), call('lore.list', {})]), DIES],
  });
  try {
    const { wakeId } = dueIntention(run, T - MINUTE);
    void run.life.tick();
    await run.dead;
    assert.deepEqual(sendsOf(run.port), [], 'the held send never left');
    assert.deepEqual(deliveriesIn(readHandleOf(run.memory), 'queued'), [], 'no completion, so no delivery');
    await run.restart({ answers: [toolAnswer('', [call('message.create', { text: 'δεύτερη' })]), '<skip/>'] });
    run.clock.t = T + 10 * MINUTE;
    await run.life.tick();
    const ids = run.calls.map((params) => params.journalTurn.turnId);
    // An unfinished turn is evidence, not permission to repeat its actions after restart.
    assert.equal(ids.length, 1, 'the cut-off wake never runs again');
    assert.deepEqual(sendsOf(run.port), []);
    const kept = wakeOf(readHandleOf(run.memory), wakeId);
    assert.equal(kept?.state, 'handled');
    assert.equal(kept?.outcome, 'interrupted');
    assert.equal(kept?.turnId, ids[0]);
  } finally {
    await run.close();
  }
});

test('a held post sent after the completion is recorded once as a said line of the persona in its chat', async () => {
  const record = keptRecord();
  const run = await core(
    { answers: [toolAnswer('', [call('message.create', { text: 'καλημέρα' })]), '<skip/>'] },
    { record }
  );
  try {
    dueIntention(run, T - MINUTE);
    await run.life.tick();
    const [posted] = run.port.messagesIn('c1');
    assert.ok(posted, 'the held post went out');
    assert.deepEqual(linesOf(record, 'said'), [`said:${posted.ref.messageId}`]);
    run.clock.t += MINUTE;
    await run.life.tick();
    assert.deepEqual(linesOf(record, 'said'), [`said:${posted.ref.messageId}`], 'recorded once');
  } finally {
    await run.close();
  }
});

test('a delivery the interface refuses ends failed, the next wake shows it as a failed call, and no start resends it', async () => {
  const run = await core({ answers: ['<msg>καλησπέρα</msg>', '<skip/>'] });
  try {
    const { wakeId } = dueIntention(run, T - MINUTE);
    run.port.failNext('send', notOk('failed', CODE.SEND_FAILED));
    await run.life.tick();
    assert.equal(sendsOf(run.port).length, 1, 'the interface was asked once');
    assert.deepEqual(run.port.messagesIn('c1'), [], 'and posted nothing');
    assert.deepEqual(
      deliveriesIn(readHandleOf(run.memory), 'failed').map((delivery) => delivery.wakeId),
      [wakeId],
      'the delivery ended failed'
    );
    run.clock.t += MINUTE;
    await run.life.tick();
    assert.equal(run.calls.length, 2, 'a next wake runs');
    const told = factsOf(run.calls[1]).map(
      (fact) => `${String(Reflect.get(Object(fact), 'kind'))}:${String(Reflect.get(Object(fact), 'code'))}`
    );
    assert.ok(told.includes(`callFailed:${CODE.SEND_FAILED}`), `the next wake shows the failure: ${told.join(', ')}`);
    await run.restart({ answers: ['<skip/>'] });
    run.clock.t += MINUTE;
    await run.life.tick();
    assert.equal(sendsOf(run.port).length, 1, 'no start resends a failed delivery');
  } finally {
    await run.close();
  }
});

test('the stop switch turned on after the completion keeps the deliveries queued and sends nothing', async () => {
  const run = await core({
    answers: ['<msg>καλησπέρα</msg>', '<skip/>'],
    atCommit: (life) => life.stop(),
  });
  try {
    dueIntention(run, T - MINUTE);
    await run.life.tick();
    assert.equal(run.committed.sends, 0, 'the completion recorded the held post before any send');
    assert.deepEqual(sendsOf(run.port), [], 'the drain asked the switch again before it sent');
    assert.deepEqual(
      deliveriesIn(readHandleOf(run.memory), 'queued').map((delivery) => delivery.state),
      ['queued']
    );
  } finally {
    await run.close();
  }
});

// A heartbeat holds to intention changes, so a post of the persona is refused heartbeat-only rather than proposed.
test("a heartbeat in shadow mode holds nothing and sends nothing: the persona's post is refused", async () => {
  const run = await core(
    {
      answers: [toolAnswer('', [call('message.create', { place: '#chan-c1', text: 'καλημέρα' })]), '<skip/>'],
    },
    { mode: 'shadow', heartbeat: true }
  );
  try {
    // The first tick draws the heartbeat an hour on; the tick past it runs the heartbeat's turn.
    await run.life.tick();
    run.clock.t = T + HOUR + MINUTE;
    await run.life.tick();
    assert.equal(run.calls.length, 1, 'the heartbeat ran');
    const call2 = run.calls[0];
    const wake = call2?.inner.wake;
    assert.equal(wake?.kind, 'heartbeat');
    assert.deepEqual(actionsOf(run.results[0]), ['message.create:heartbeat-only']);
    assert.deepEqual(sendsOf(run.port), []);
    assert.deepEqual(deliveriesIn(readHandleOf(run.memory), 'queued'), [], 'nothing was recorded to send');
  } finally {
    await run.close();
  }
});

for (const publicationBoundary of [
  { kind: 'internal-turn', origin: { iface: 'cli', chatId: 'c1' } },
  { kind: 'internal-turn', origin: { iface: '', chatId: 'c1' } },
]) {
  test(`a persisted ${publicationBoundary.origin.iface ? 'foreign' : 'malformed'} publication restriction prevents live hold release`, async () => {
    const run = await core({
      answers: [toolAnswer('', [call('message.create', { text: 'restricted held content' })]), '<skip/>'],
      publicationBoundary,
    });
    try {
      dueIntention(run, T - MINUTE);
      await run.life.tick();
      assert.deepEqual(sendsOf(run.port), []);
      const failed = deliveriesIn(readHandleOf(run.memory), 'failed');
      assert.equal(failed.length, 1);
      const payload: unknown = failed[0].payload;
      assert.ok(payload && typeof payload === 'object' && 'publicationBoundary' in payload);
      assert.deepEqual(payload.publicationBoundary, publicationBoundary);
    } finally {
      await run.close();
    }
  });
}

/** The text of the user message of a request `scriptedModel` recorded, its parts joined. */
function userTextOf(request: string | undefined): string {
  const messages: unknown = Reflect.get(Object(JSON.parse(request ?? '{}')), 'messages');
  const user: unknown = Array.isArray(messages)
    ? messages.find((message: unknown) => Reflect.get(Object(message), 'role') === 'user')
    : null;
  const content: unknown = Reflect.get(Object(user), 'content');
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content.map((part: unknown) => String(Reflect.get(Object(part), 'text'))).join('')
    : '';
}

/** The body of the block `<tag>` of `text`, '' without one. */
function blockIn(text: string, tag: string): string {
  return new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(text)?.[1] ?? '';
}

/**
 * A wake turn's reply to #1 that the interface refuses with `code`, then the feedback turn: the user text of the
 * feedback turn's request and the facts its wake showed.
 */
async function failedReplyTold(code: string): Promise<{ text: string; facts: Array<unknown> }> {
  const run = await core({ answers: ['<msg reply="#1">καλησπέρα σου, δες #1</msg>', '<skip/>'] });
  try {
    dueIntention(run, T - MINUTE);
    run.port.failNext('send', notOk('failed', code));
    await run.life.tick();
    run.clock.t += MINUTE;
    await run.life.tick();
    assert.equal(run.calls.length, 2, 'the feedback turn ran');
    const { requests } = run.llm;
    return { text: userTextOf(requests.at(-1)), facts: factsOf(run.calls[1]) };
  } finally {
    await run.close();
  }
}

test('a reply that did not go out is told with its place, its words, the line it answered and why', async () => {
  // Bug: the fact named the skill and the code alone, so the persona wrote the same reply again in new words.
  const { text, facts } = await failedReplyTold(CODE.REPLY_GONE);
  const told = facts.find((fact) => Reflect.get(Object(fact), 'kind') === 'callFailed');
  // The words and the reply keep the identity of the line, never the `#1` of the request that numbered it. This world
  // stores no place, so the request names the chat as unnamed; the place's name is reader.ts's (reader.test.ts).
  assert.deepEqual(
    ['code', 'chatId', 'iface', 'said', 'replyTo'].map((key): unknown => Reflect.get(Object(told), key)),
    [CODE.REPLY_GONE, 'c1', 'fake', 'καλησπέρα σου, δες src:fake:m1:1', 'src:fake:m1:1']
  );
  assert.match(
    blockIn(text, 'feedback'),
    /^\* send message\.create in .*failed: the replied message is gone; said "καλησπέρα σου, δες #1" replying to #1$/m
  );
});

test('a reply that did not go out reads as failed among the lines of the chat, never as done', async () => {
  // Bug: the held send's mark said done, so the feedback turn read the same send as done and as failed at once.
  const chat = blockIn((await failedReplyTold(CODE.REPLY_GONE)).text, 'chat');
  assert.match(chat, /\[called message\.create from #chan-c1: failed, the replied message is gone\]/);
  assert.doesNotMatch(chat, /message\.create[^\]]*: done\]/);
});

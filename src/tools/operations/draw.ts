// Operations: `draw.create`: one picture through the turn's drawing prompt.
// The handler bodies moved here from src/admin.ts unchanged; each `run` calls one of them with
// the operation's `ctx` as the command context.

import { depictedBy, drawPicture } from '../../media/draw.ts';
import { entryPort } from '../../behavior/diary-calls.ts';
import { imageFileName } from '../../behavior/mirror.ts';
import { ImageGenError, UnsupportedImageModelError } from '../../llm/images.ts';
import { roleModel } from '../../llm/roles.ts';
import { log } from '../../log.ts';
import { messageRefOf, postingChat } from './shared.ts';
import { defineOp, perEnv, invalid } from './registry.ts';
import { CODE } from '../codes.ts';
import { heldPort } from '../send-hold.ts';
import { idText, textOf } from '../types.ts';
import type { Obj, OpContext, Untyped } from '../types.ts';
import type { Adapter } from '../../protocol/adapter.ts';

/** The account ids of the members a picture shows besides the persona: `people` as the command or their call gave it. */
const accountsOf = (people: unknown): Array<string> =>
  Array.isArray(people) ? (people as Array<unknown>).map(idText).filter(Boolean) : [];

const handlers = perEnv((env) => {
  const { hot, images, dataDir, assertNotPaused, resolvedPlaceId } = env;
  const { reads } = env;
  const port = env.port as Adapter | null | undefined;

  /**
   * `draw.create`: one picture (src/media/draw.ts), the same prompt
   * a turn builds (prompts read now, the scene whole, `appearance.png` of the data folder as
   * reference for `self`; no local time). Answers `{ text, files }`:
   * one line with the model, seconds and cost, plus the picture. A rail or
   * generation failure throws with its reason and HTTP status; the prompt is
   * never logged. With `placeId` the picture is posted there as the persona, through their
   * interface (`env.port`), the channel being the one the command runs in or a text channel of
   * the served place where the bot may send files (src/tools/operations/shared.ts#postingChat, checked
   * before anything is generated); the answer is then the line alone, or a `failed` result when the post did not go
   * through (`data.unknown` when it may have: never generated again). A posted picture answers its `marks`: `self` and the
   * account ids of `people`, the members it shows besides the persona. A picture for the place of a diary mirror is kept
   * as a message of a diary entry (src/behavior/diary-calls.ts#entryPort).
   */
  async function cmdDraw(args: Obj, context: OpContext): Promise<unknown> {
    if (!images) return { status: 'failed', code: CODE.NOT_CONFIGURED, summary: 'image generation is not available' };
    assertNotPaused();
    const request = textOf(args.text).trim();
    if (!request) throw invalid('text is required');
    // A reply is a message to quote: it follows that message's channel, as message.create does.
    const reply = args.replyTo ? await messageRefOf(args.replyTo, reads) : null;
    const given = args.placeId ? idText(args.placeId) : null;
    if (given && reply?.placeId && given !== reply.placeId)
      throw invalid('the message is not in that channel', CODE.UNKNOWN_MESSAGE);
    const target = given ?? reply?.placeId ?? null;
    const postTo =
      target || reply
        ? await postingChat({
            reads,
            store: env.store,
            iface: port?.iface ?? '',
            chatId: target,
            context,
            need: 'attach',
            entry: env.diaryCalls !== null,
          })
        : null;
    if (postTo && (!port || typeof port.send !== 'function'))
      throw Object.assign(new Error("the persona's interface is not available"), { code: CODE.NOT_CONFIGURED });

    const model = roleModel(hot.config, 'drawing');
    if (!images.familyOf(model)) {
      return {
        status: 'failed',
        code: CODE.NOT_CONFIGURED,
        summary: `unsupported image model: ${model ?? '-'} (no supported family); nothing was generated`,
      };
    }

    const self = args.self === true;
    const placeId = resolvedPlaceId(context);
    const selfName = env.getSelfName(placeId);

    let picture: Untyped;
    try {
      ({ picture } = await drawPicture({
        images,
        hot,
        dataDir,
        input: { scene: request, selfName, self, withTime: false, accountId: null },
      }));
    } catch (err) {
      if (err instanceof ImageGenError) {
        const status = 'statusCode' in err && err.statusCode ? `, HTTP ${err.statusCode}` : '';
        throw new Error(`draw failed (${err.reason}${status}): ${err.message}`);
      }
      if (err instanceof UnsupportedImageModelError) throw new Error(`draw failed: ${err.message}`);
      throw err;
    }

    log.info('admin: drew', {
      model: picture.model,
      seconds: picture.seconds,
      cost: picture.cost,
      self,
      bytes: picture.buffer?.length ?? 0,
    });

    const cost = picture.cost == null ? 'cost unknown' : `cost ${picture.cost}`;
    const parts = [picture.model, `${picture.seconds}s`, cost];
    const file = { attachment: picture.buffer, name: imageFileName(picture.mediaType) };
    if (!postTo) return { text: parts.join(' · '), files: [file] };
    if (!port) throw new Error("the persona's interface is not available");
    const accounts = accountsOf(args.people);
    // A wake turn's post is held for its end (src/tools/send-hold.ts). A picture for a diary mirror's place is kept as
    // a message of a diary entry, with the scene as its words and its marks.
    const posting = entryPort(heldPort(port, context), { calls: env.diaryCalls, store: env.store }, context, {
      words: request,
      made: 'self',
      depicts: depictedBy(env.store, self, accounts),
    });
    const sent = await posting.send(
      { iface: port.iface, chatId: postTo },
      {
        attachments: [{ name: file.name, data: file.attachment, contentType: picture.mediaType }],
        ...(reply ? { replyTo: { iface: port.iface, chatId: postTo, messageId: reply.messageId } } : {}),
      }
    );
    // The marks of the persona's own picture: memory writes them on the posted item (src/turn/skill-calls.ts).
    if (sent?.status === 'ok')
      return {
        text: `${parts.join(' · ')} · posted in ${postTo}`,
        ref: sent.ref ?? null,
        at: sent.at,
        marks: { self, accounts },
      };
    const code = String(sent?.error?.code ?? sent?.status ?? CODE.ERROR);
    const unknown = sent?.status === 'unknown';
    return {
      status: 'failed',
      code,
      summary: `draw: ${unknown ? 'unclear whether the picture was posted' : 'the picture was not posted'} (${code})`,
      data: { unknown, portStatus: sent?.status ?? null },
    };
  }

  return { cmdDraw };
});

defineOp({
  name: 'draw.create',
  rights: { kind: 'write' },
  run: (args, ctx) => handlers(ctx.env).cmdDraw(args, ctx),
});

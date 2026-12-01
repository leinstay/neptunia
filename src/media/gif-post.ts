// The pieces of posting one of the persona's library GIFs that the media pick's post
// (src/turn/draw-gif.ts#postGif) and `message.create`'s `gif` option (src/tools/operations/message.ts) share: the fresh
// addresses of an attachment, the URL a GIF posts as, and the form the interface takes it in. The describer reads an
// attachment's fresh addresses through the same function (src/core.ts `freshAddress`). No wording here.

import type { Reads } from '../interface/reads.ts';
import { objOf } from '../tools/types.ts';

/** The addresses a re-read attachment carries: its url and, for a picture the interface sized, its preview address. */
export type FreshAttachment = { url: string; previewUrl: string | null };

/**
 * The fresh addresses of an attachment: its original message is read again (attachment URLs of a platform expire)
 * through the interface's `fetchMessages` and the attachment found by id, in the message itself or in a forwarded
 * message. Null when the entry has no message or anything fails (`onError` told the error).
 * @param input `channel`: the reference of the chat the turn is in, where an entry of no other chat is read.
 */
export async function freshAttachment({
  reads,
  channel,
  entry,
  onError = () => {},
}: {
  reads: Reads;
  channel: { iface: string; chatId: string };
  entry: { messageId?: string; placeId?: string; itemId?: string };
  onError?: (err: unknown) => void;
}): Promise<FreshAttachment | null> {
  if (!entry.messageId) return null;
  try {
    const ref = entry.placeId && entry.placeId !== channel.chatId ? { ...channel, chatId: entry.placeId } : channel;
    const found = await reads.fetchMessages(ref, [entry.messageId]);
    // A message the interface cannot give (the read failed, the message is gone) is a failed lookup.
    const fetched = found?.messages[0];
    if (!fetched || fetched.missing === true) throw new Error('message unavailable');
    const message = fetched.event?.message;
    const addressesIn: (attachments: unknown) => FreshAttachment | null = (attachments) => {
      const list = (Array.isArray(attachments) ? (attachments as Array<unknown>) : []).map((item) => objOf(item));
      const item = list.find((candidate) => candidate.id === entry.itemId);
      if (typeof item?.url !== 'string') return null;
      return { url: item.url, previewUrl: typeof item.previewUrl === 'string' ? item.previewUrl : null };
    };
    const own = addressesIn(message?.attachments);
    if (own) return own;
    const forwardedMessages: Array<{ attachments?: unknown }> = message?.forwarded ?? [];
    for (const forwarded of forwardedMessages) {
      const addresses = addressesIn(forwarded.attachments);
      if (addresses) return addresses;
    }
    return null;
  } catch (err) {
    onError(err);
    return null;
  }
}

/**
 * The URL a GIF posts as: the fresh one of an attachment when it was found, else the stored one.
 * @param entry A library entry (src/memory/gifs.ts), which always has its URL.
 */
export function gifPostUrl(entry: { url: string }, fresh: string | null): string {
  return fresh ?? entry.url;
}

/** A form an interface takes a GIF in: its cached file, or its native link. */
export type GifForm = 'file' | 'link';

/**
 * How a library GIF goes out on an interface that declares `forms`: every media the persona sends is a file by default, and an
 * interface may post the native link when it declares that form. A link GIF takes its link where it may, since it posts
 * again for good; an attached GIF takes its file, since its link expires, and its link only while no file is cached.
 * Null when the interface has no form for it. Pure.
 */
export function gifPostForm(entry: { kind: string; file?: string }, forms: ReadonlyArray<GifForm>): GifForm | null {
  const file = Boolean(entry.file) && forms.includes('file');
  const link = forms.includes('link');
  if (entry.kind === 'link' ? link : !file && link) return 'link';
  return file ? 'file' : null;
}

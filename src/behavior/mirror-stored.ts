// A diary entry as memory holds it, for a publication that goes out after the turn that wrote it: the messages as first
// sent (the publication's `delivery`, else the `diary` row's `send`, else the rendered text as one message) and its
// `media` rows with their files under the data directory, in their numbering: the pictures with their marks, the voice file
// and the files of the messages, and the messages its messages answer (the row's `send.replies`). A file that cannot be read makes the entry `missing`: the publisher posts nothing of it, since a
// partial post could not be completed later.

import { entryMedia } from '../memory/db/media-store.ts';
import fs from 'node:fs';
import path from 'node:path';
import { deliveryOf } from '../memory/db/publication-delivery.ts';
import { diaryMetadataOf, isPublicationBoundary } from '../tools/publication.ts';
import type { Db, Row } from '../memory/db/types.ts';
import type { DiaryEntry, EntryFile, EntryPicture, Publication } from './mirror.ts';

/** The code an error carries, or `fallback`. */
export function errorCode(err: unknown, fallback: string): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : fallback;
}

/** The JSON object of `text`, or an empty object. */
function objectOf(text: unknown): Row {
  try {
    const parsed: unknown = typeof text === 'string' ? JSON.parse(text) : null;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Row) : {};
  } catch {
    // An unreadable extra holds nothing of the entry.
    return {};
  }
}

/** The marks a picture's `media` row keeps of the persona's own drawing: `made` and the person ids of `depicts`. */
function marksOf(extra: Row): Pick<EntryPicture, 'made' | 'depicts'> {
  if (extra.made !== 'self') return {};
  const depicts = Array.isArray(extra.depicts) ? (extra.depicts as Array<string>) : [];
  return { made: 'self', ...(depicts.length > 0 ? { depicts } : {}) };
}

/** The length and the waveform an audio `media` row keeps of a voice message. */
function voiceOf(extra: Row): { durationSecs: number; waveform: string } {
  return {
    durationSecs: typeof extra.durationSec === 'number' ? extra.durationSec : 0,
    waveform: typeof extra.waveform === 'string' ? extra.waveform : '',
  };
}

/** What a stored entry comes to: the entry, whether a file of it is gone, and whether it has any content yet. */
export type StoredEntry = { entry: DiaryEntry; missing: boolean; hasContent: boolean };

/** The entry's `media` rows as its parts; `missing` when one has no readable file. */
function storedMedia(
  db: Db,
  id: string,
  dataDir: string | null,
  voiced: string
): { pictures: Array<EntryPicture>; files: Array<EntryFile>; voice: DiaryEntry['voice']; missing: boolean } {
  const media = entryMedia(db, id);
  const pictures: Array<EntryPicture> = [];
  const files: Array<EntryFile> = [];
  let voice: DiaryEntry['voice'] = null;
  let missing = false;
  for (const item of media) {
    const file = dataDir && typeof item.path === 'string' ? path.join(dataDir, item.path) : null;
    if (!file || !fs.existsSync(file)) {
      missing = true;
      continue;
    }
    const buffer = fs.readFileSync(file);
    const mime = String(item.mime);
    const extra = objectOf(item.extra);
    const own = extra.file as { message?: unknown; name?: unknown } | undefined;
    if (own && typeof own.message === 'number') {
      const name = typeof own.name === 'string' ? own.name : 'file';
      // A voice message among the files keeps its length and waveform; its text as voiced lives in memory alone.
      const spoken = extra.voice === true ? { voice: { ...voiceOf(extra), text: '' } } : marksOf(extra);
      files.push({ message: own.message, name, data: buffer, contentType: mime, ...spoken });
    } else if (mime.startsWith('audio/')) voice = { ogg: buffer, ...voiceOf(extra), text: voiced };
    else pictures.push({ buffer, mediaType: mime, ...marksOf(extra) });
  }
  return { pictures, files, voice, missing };
}

/** The entry of a publication as memory holds it (see the head of this file). */
export function storedEntry(db: Db, publication: Publication, dataDir: string | null): StoredEntry {
  const row = db.prepare('SELECT extra FROM diary WHERE id = ?').get(publication.row_id);
  const metadata = diaryMetadataOf(row?.extra);
  const send = metadata.send as { messages?: unknown; maxMessageBytes?: unknown; replies?: unknown } | undefined;
  const delivered = deliveryOf(publication);
  const given = Array.isArray(send?.messages) ? (send.messages as Array<string>) : null;
  const messages = delivered.messages ?? given ?? [publication.rendered ?? ''];
  // The entry's post keeps the text as voiced (src/behavior/diary-turn.ts#recordEntry); an entry with no voice has none.
  const spoken = (metadata.voice as { text?: unknown } | undefined)?.text;
  const { pictures, files, voice, missing } = storedMedia(
    db,
    publication.row_id,
    dataDir,
    typeof spoken === 'string' ? spoken : ''
  );
  return {
    entry: {
      id: publication.row_id,
      ...(isPublicationBoundary(metadata.publicationBoundary)
        ? { publicationBoundary: metadata.publicationBoundary }
        : {}),
      messages,
      ...(typeof send?.maxMessageBytes === 'number' ? { maxMessageBytes: send.maxMessageBytes } : {}),
      ...(pictures.length > 0 ? { pictures } : {}),
      ...(voice ? { voice } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(Array.isArray(send?.replies) ? { replies: send.replies as Array<string | null> } : {}),
    },
    missing,
    hasContent: delivered.messages !== undefined || given !== null || publication.rendered !== null,
  };
}

/** What a publication prepared by a scan renders: the messages as first sent, else the entry's text as one message. */
export function scannedMessages(extra: unknown, text: string | null): Array<string> {
  const send = diaryMetadataOf(extra).send as { messages?: unknown } | undefined;
  return Array.isArray(send?.messages) ? (send.messages as Array<string>) : [text ?? ''];
}

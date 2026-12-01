// How a library GIF goes out (src/media/gif-post.ts#gifPostForm): every media the persona sends is a file by default, and an
// interface may post the native link when it declares that form.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshAttachment, gifPostForm } from '../../../src/media/gif-post.ts';
import type { Reads } from '../../../src/interface/reads.ts';
import { wrongly } from '../../fixtures/loose-types.ts';

const LINKED = { kind: 'link', file: 'media/gifs/h1.gif' } as const;
const ATTACHED = { kind: 'attachment', file: 'media/gifs/h2.gif' } as const;

test('an interface that posts files gets the cached file', () => {
  assert.equal(gifPostForm(LINKED, ['file']), 'file');
  assert.equal(gifPostForm(ATTACHED, ['file']), 'file');
});

test('an interface that declares links gets the native link of a link GIF, whether or not a file is stored', () => {
  assert.equal(gifPostForm(LINKED, ['file', 'link']), 'link');
  assert.equal(gifPostForm({ kind: 'link' }, ['file', 'link']), 'link');
});

test('an attached GIF goes as its file when the file is cached, since its link expires', () => {
  assert.equal(gifPostForm(ATTACHED, ['file', 'link']), 'file');
});

test('an attached GIF with no file yet goes through its link on an interface that declares links', () => {
  assert.equal(gifPostForm({ kind: 'attachment' }, ['file', 'link']), 'link');
});

test('a GIF the interface has no form for cannot be posted', () => {
  assert.equal(gifPostForm({ kind: 'link' }, ['file']), null);
  assert.equal(gifPostForm(LINKED, []), null);
});

// A signed attachment address lapses, so the describer reads the message again before a download. The re-read gives the
// sized preview address with the url, or every picture is downloaded whole from the original.
test('a re-read attachment gives its fresh preview address with its fresh url', async () => {
  const attachment = {
    id: 'a1',
    url: 'https://cdn.example.invalid/attachments/1/a1/big.png?ex=fresh',
    previewUrl: 'https://media.example.invalid/attachments/1/a1/big.png?ex=fresh&format=webp&width=1024',
  };
  const reads = wrongly<Reads>({
    fetchMessages: () => Promise.resolve({ messages: [{ event: { message: { attachments: [attachment] } } }] }),
  });
  const fresh = await freshAttachment({
    reads,
    channel: { iface: 'discord', chatId: 'c1' },
    entry: { messageId: 'm1', itemId: 'a1' },
  });
  assert.deepEqual(fresh, { url: attachment.url, previewUrl: attachment.previewUrl });
});

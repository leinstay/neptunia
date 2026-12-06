// Tests for src/agent-runner/policy.ts: the scope default and the secret
// redaction (keys, tokens, assignments, SSH material, URL
// credentials). Pure; no I/O. Non-ASCII data is Greek/accented
// Latin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  scopeOf,
  isFiltered,
  redactSecrets,
  redactorFor,
  containsSecret,
  REDACTED,
} from '../../../src/agent-runner/policy.ts';

test('scopeOf: known scope kept, anything else is the narrowest', () => {
  assert.equal(scopeOf({ scope: 'core' }), 'core');
  assert.equal(scopeOf({ scope: 'dm' }), 'dm');
  assert.equal(scopeOf({}), 'group');
  assert.equal(scopeOf(undefined), 'group');
  assert.equal(scopeOf({ scope: 'nope' }), 'group');
  assert.equal(isFiltered('core'), false);
  assert.equal(isFiltered('group'), true);
});

test('redactSecrets: assignments, prefixes, dotted tokens, hex, URL creds, SSH, key block', () => {
  assert.match(redactSecrets('OPENROUTER_API_KEY=sk-or-v1-abcdef0123456789abcdef'), /OPENROUTER_API_KEY=\[redacted\]/);
  assert.match(redactSecrets('"password": "hunter2secretpass"'), /"password": \[redacted\]/);
  assert.match(redactSecrets('token xai-0123456789abcdefghij0123'), new RegExp(REDACTED.replace(/[[\]]/g, '\\$&')));
  assert.match(redactSecrets('aws AKIAIOSFODNN7EXAMPLE here'), /\[redacted\]/);
  assert.match(
    redactSecrets('jwt eyJhbGciOiJIUzI1NiwidHlwIjoiSldUI.aaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbb'),
    /\[redacted\]/
  );
  assert.match(redactSecrets('https://user:p4ssw0rd@example.org/x'), /https:\/\/\[redacted\]@example\.org/);
  assert.match(redactSecrets('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAexampleKEY me@host'), /ssh-ed25519 \[redacted\]/);
  assert.match(
    redactSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef\n-----END OPENSSH PRIVATE KEY-----'),
    /\[redacted\]/
  );
});

test('redactSecrets: ordinary text and paths survive', () => {
  const text = 'The café is on /srv/neptunia-dev/neptunia-core/src/index.js and θάλασσα.';
  assert.equal(redactSecrets(text), text);
});

test('redactSecrets: an assignment to a key or token name survives when its value is code, a word, a number or a path', () => {
  // Bug: every `key=` and `token:` counts as a secret, so a Python file that sorts with `key=` is dropped from an
  // errand's result and ordinary code in the agent's answer reads `[redacted]`.
  for (const line of [
    "events.sort(key=lambda e: (e[0], 0 if e[1] == 'off' else 1))",
    "track.append(MetaMessage('key_signature', key='Am', time=0))",
    ' * Author: github.com',
    'const token = tokens[index + 1];',
    'auth_url = "https://example.org/oauth2/token"',
    'key_file = "/etc/ssl/private/server2.pem"',
    'max_tokens: 4096000000',
    'password_label = "Enter the password of account 2"',
    'const authHeader = headersOf(request2);',
  ])
    assert.equal(redactSecrets(line), line);
});

test('redactSecrets: an assignment whose value mixes letters and digits is redacted, quoted or bare', () => {
  // Bug: the narrowed rule lets a copied `.env` line or a config password through.
  assert.equal(redactSecrets('DB_PASSWORD=hunter2hunter'), `DB_PASSWORD=${REDACTED}`);
  assert.equal(redactSecrets("api_token: 'q7Lm2pXw9z'"), `api_token: ${REDACTED}`);
});

test('containsSecret: true exactly when redactSecrets would change the text', () => {
  assert.equal(containsSecret(`OPENROUTER_API_KEY=sk-or-v1-${'ab12'.repeat(16)}`), true);
  assert.equal(containsSecret('The café is on /srv/neptunia-dev/neptunia-core/src/index.js and θάλασσα.'), false);
  assert.equal(containsSecret(''), false);
});

test('redactorFor: core passes text through, dm redacts', () => {
  assert.equal(redactorFor('core')('sk-or-v1-abcdef0123456789abcdef'), 'sk-or-v1-abcdef0123456789abcdef');
  assert.match(redactorFor('group')('sk-or-v1-abcdef0123456789abcdef'), /\[redacted\]/);
});

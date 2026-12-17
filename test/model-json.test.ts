import { deepEqual, throws } from 'node:assert';
import { test } from 'node:test';
import { parseModelJson } from '../src/model-json.js';

test('parses plain JSON and one complete JSON Markdown fence', () => {
  deepEqual(parseModelJson(' {"approved":true,"reason":"Focused."} '), {
    approved: true, reason: 'Focused.',
  });
  deepEqual(parseModelJson('```json\n{"ranked":[{"issueKey":"S1","reason":"Small."}]}\n```'), {
    ranked: [{ issueKey: 'S1', reason: 'Small.' }],
  });
  deepEqual(parseModelJson('```\n[1, 2]\n```'), [1, 2]);
});

test('rejects prose around a fence, multiple fences, and other non-JSON answers', () => {
  for (const answer of [
    'Here is the review:\n```json\n{"approved":true}\n```',
    '```json\n{"approved":true}\n```\nThat is my review.',
    '```json\n{"approved":true}\n```\n```json\n{"approved":false}\n```',
    '```json\n{broken}\n```',
    'not JSON',
    '',
  ]) {
    throws(() => parseModelJson(answer));
  }
});

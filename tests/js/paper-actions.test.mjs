/*
 * Paper action bar: the three exits and the DDG AI Chat prompt.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { actionsHtml, chatUrl } from '../../docs/assets/cave-paper-actions.mjs';
import { bareArxivId } from '../../docs/assets/sieve-ui.mjs';

test('chatUrl builds the exact DDG AI Chat prompt', () => {
  const url = chatUrl({ id: '2401.00001v2', title: 'A  paper\nTitle' });
  assert.ok(url.startsWith('https://duckduckgo.com/?ia=chat&q='));
  const q = new URL(url).searchParams.get('q');
  assert.ok(q.includes('https://arxiv.org/abs/2401.00001'));
  assert.ok(q.includes('A paper Title'));
  assert.ok(q.includes('The authors claim'));
  assert.ok(q.includes('The authors claim:'));
  assert.ok(q.includes('at most 8'));
  assert.ok(q.includes('Methods, setup and experiments belong here'));
  assert.ok(!q.includes('Phrase each as'));
  assert.ok(q.includes('Do you have any questions about this paper?'));
});

test('actionsHtml replaces Summarize with a new-tab Chat link', () => {
  const html = actionsHtml({ id: '2401.00001', title: 'T' }, {});
  assert.ok(html.includes('pa-chat'));
  assert.ok(html.includes('chat-icon'));
  assert.ok(html.includes('target="_blank"'));
  assert.ok(!html.includes('🤖'));
  assert.ok(!html.includes('pa-summarize'));
  assert.ok(!html.includes('Summarize'));
});

test('bareArxivId normalises a prefixed, versioned id', () => {
  assert.equal(bareArxivId('https://arxiv.org/abs/2401.00001v3'), '2401.00001');
  assert.equal(bareArxivId('arxiv:2401.00001v3'), '2401.00001');
});

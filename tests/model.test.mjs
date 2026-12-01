import test from 'node:test';
import assert from 'node:assert/strict';
import {generateAnalysis, validateAnalysis, verifyQuotes, DEFAULT_MODELS} from '../lib/model.mjs';

const good = {
  overallSummary: 'Synthetic summary',
  keyThemes: ['Synthetic theme'],
  emergingTrends: [],
  notableQuotes: [],
  dataConnections: 'Synthetic connections',
};

test('schema rejects valid JSON with wrong fields', () => {
  for (const x of [{}, [], {...good, emergingTrends: [{}]}, {...good, notableQuotes: [{}]}, {...good, keyThemes: [1]}]) {
    assert.throws(() => validateAnalysis(x));
  }
});

test('paid model blocked before any request', async () => {
  let called = false;
  await assert.rejects(
    generateAnalysis({key: 'test', prompt: 'fixture', model: 'paid-model', fetchImpl: async () => { called = true; }}),
  );
  assert.equal(called, false);
});

test('request is JSON-only, non-reasoning, and returns the validated structure', async () => {
  let body;
  const out = await generateAnalysis({
    key: 'test',
    prompt: 'fixture',
    model: 'fixture:free',
    fetchImpl: async (url, options) => {
      body = JSON.parse(options.body);
      return new Response(JSON.stringify({model: 'fixture:free', choices: [{message: {content: JSON.stringify(good)}}]}));
    },
  });
  assert.deepEqual(out.result, good);
  assert.equal(body.response_format.type, 'json_schema');
  assert.equal(body.max_tokens, 6000);
  assert.deepEqual(body.reasoning, {enabled: false});
});

test('a retired model rotates to the next free model instead of failing the call', async () => {
  const tried = [];
  const out = await generateAnalysis({
    key: 'test',
    prompt: 'fixture',
    fetchImpl: async (url, options) => {
      const model = JSON.parse(options.body).model;
      tried.push(model);
      if (tried.length === 1) return new Response('no longer available', {status: 404});
      return new Response(JSON.stringify({model, choices: [{message: {content: JSON.stringify(good)}}]}));
    },
  });
  assert.deepEqual(tried, DEFAULT_MODELS.slice(0, 2));
  assert.equal(out.result.overallSummary, 'Synthetic summary');
});

test('provider failure surfaces without the raw provider body or key', async () => {
  await assert.rejects(
    generateAnalysis({key: 'test-secret', prompt: 'fixture', model: 'fixture:free', fetchImpl: async () => new Response('private provider details', {status: 429})}),
    /HTTP 429/,
  );
});

test('truncated output is a failure, not a parse attempt', async () => {
  await assert.rejects(
    generateAnalysis({
      key: 'test',
      prompt: 'fixture',
      model: 'fixture:free',
      fetchImpl: async () => new Response(JSON.stringify({choices: [{finish_reason: 'length', message: {content: '{"overallSummary":'}}]})),
    }),
    /token limit/,
  );
});

test('quotes that are not in the source are dropped and counted', () => {
  const corpus = 'The system marked Hindus and Indians as invaders and demographic threats long before he picked up a rifle.';
  const analysis = {
    ...good,
    notableQuotes: [
      {quote: 'marked Hindus and Indians as invaders and demographic threats', context: 'Issue A'},
      {quote: 'a sentence the newsletter never contained anywhere', context: 'Issue B'},
      {quote: 'too short', context: 'Issue C'},
    ],
  };
  const {result, quotes} = verifyQuotes(analysis, corpus);
  assert.deepEqual(quotes, {total: 3, verified: 1, dropped: 2});
  assert.equal(result.notableQuotes.length, 1);
  assert.match(result.notableQuotes[0].quote, /Hindus and Indians/);
});

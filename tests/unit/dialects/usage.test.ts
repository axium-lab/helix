import { describe, it, expect } from 'vitest';
import {
  decodeGenerateUsage,
  decodeInteractionUsage,
  decodeChatUsage,
  decodeResponsesUsage,
  decodeMessagesUsage,
} from '../../../src/dialects/index.js';
import { loadFixture } from '../../helpers/fixtures.js';

/**
 * The usage mappers — provider vocabulary → `HelixUsage`, and nothing else.
 *
 * Shared between the dialects rather than split per dialect, like
 * `stream-encode.test.ts`, because the point of these four functions is that they
 * are the same translation under four sets of names, and the table that proves it
 * has to sit in one place.
 *
 * Imported through `src/dialects/index.js` on purpose: these are public API, and
 * a caller that proxies bytes verbatim reaches them through that barrel.
 */

const MAPPERS = [
  ['decodeGenerateUsage', decodeGenerateUsage],
  ['decodeInteractionUsage', decodeInteractionUsage],
  ['decodeChatUsage', decodeChatUsage],
  ['decodeResponsesUsage', decodeResponsesUsage],
  ['decodeMessagesUsage', decodeMessagesUsage],
] as const;

describe('usage mappers — absence is not zero', () => {
  /**
   * The distinction the return type exists for. A stream the client cut before
   * the frame carrying usage has no usage object at all, and logging it as
   * `{0,0,0}` would be indistinguishable from a call that spent nothing.
   */
  it.each(MAPPERS)('%s returns undefined when there is no object', (_n, map) => {
    for (const raw of [undefined, null, 42, 'usage', true]) {
      expect(map(raw)).toBeUndefined();
    }
  });

  /** An object that reports nothing is a different thing: it reports zeros. */
  it.each(MAPPERS)('%s reads {} as three zeros', (_n, map) => {
    expect(map({})).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
    });
  });

  it.each(MAPPERS)('%s omits the detail buckets entirely when the provider reports none', (_n, map) => {
    const out = map({});
    expect(out).not.toHaveProperty('input_tokens_details');
    expect(out).not.toHaveProperty('output_tokens_details');
  });
});

describe('usage mappers — gemini generateContent', () => {
  it('renames the three counts (asymmetry 8)', () => {
    const wire = loadFixture('gemini', 'simple.response.json');

    expect(decodeGenerateUsage(wire.usageMetadata)).toEqual({
      input_tokens: wire.usageMetadata.promptTokenCount,
      output_tokens: wire.usageMetadata.candidatesTokenCount,
      total_tokens: wire.usageMetadata.totalTokenCount,
    });
  });

  it('defaults a missing count to 0 rather than dropping it', () => {
    // The refusal fixture has no `candidatesTokenCount` at all: nothing was
    // generated, so Gemini omits the field instead of sending a zero.
    const wire = loadFixture('gemini', 'refusal.response.json');

    expect(decodeGenerateUsage(wire.usageMetadata)).toEqual({
      input_tokens: 17,
      output_tokens: 0,
      total_tokens: 17,
    });
  });

  it('flattens the cached and thought counts into the detail buckets', () => {
    expect(
      decodeGenerateUsage({
        promptTokenCount: 10,
        candidatesTokenCount: 4,
        totalTokenCount: 14,
        cachedContentTokenCount: 6,
        thoughtsTokenCount: 3,
      }),
    ).toEqual({
      input_tokens: 10,
      output_tokens: 4,
      total_tokens: 14,
      input_tokens_details: { cached_tokens: 6 },
      output_tokens_details: { reasoning_tokens: 3 },
    });
  });

  it('keeps toolUsePromptTokenCount, which the total counts as a separate addend', () => {
    // Hand-written rather than a fixture: none of the captured generateContent
    // payloads used a tool. Google documents `totalTokenCount` as the sum of
    // prompt, candidates, tool-use and thoughts, which is 5 + 4 + 7 + 0 here —
    // so without this field `input_tokens + output_tokens` cannot reach it.
    expect(
      decodeGenerateUsage({
        promptTokenCount: 5,
        candidatesTokenCount: 4,
        totalTokenCount: 16,
        toolUsePromptTokenCount: 7,
      }),
    ).toEqual({
      input_tokens: 5,
      output_tokens: 4,
      total_tokens: 16,
      input_tokens_details: { tool_use_tokens: 7 },
    });
  });

  it('leaves the per-modality arrays out, by choice', () => {
    const wire = loadFixture('gemini', 'simple.response.json');
    // The fixture carries promptTokensDetails and candidatesTokensDetails.
    expect(wire.usageMetadata.promptTokensDetails).toBeDefined();

    expect(decodeGenerateUsage(wire.usageMetadata)).not.toHaveProperty(
      'input_tokens_details',
    );
  });
});

describe('usage mappers — gemini interactions', () => {
  it('reads the total_* names onto the same IR fields', () => {
    const wire = loadFixture('gemini', 'interactions-tool-roundtrip.response.json');

    expect(decodeInteractionUsage(wire.usage)).toEqual({
      input_tokens: wire.usage.total_input_tokens,
      output_tokens: wire.usage.total_output_tokens,
      total_tokens: wire.usage.total_tokens,
      input_tokens_details: {
        cached_tokens: wire.usage.total_cached_tokens,
        tool_use_tokens: wire.usage.total_tool_use_tokens,
      },
      output_tokens_details: {
        reasoning_tokens: wire.usage.total_thought_tokens,
      },
    });
  });

  it('keeps a reported zero, which is not the same as no report', () => {
    const wire = loadFixture('gemini', 'interactions-simple.response.json');

    expect(decodeInteractionUsage(wire.usage)?.input_tokens_details).toEqual({
      cached_tokens: 0,
      tool_use_tokens: 0,
    });
  });

  it('reads the usage an interaction event carries under total_usage', () => {
    // What `step.stop` and the event metadata hand over: the running total, in
    // exactly the same vocabulary as the stored interaction's `usage`.
    expect(
      decodeInteractionUsage({ total_input_tokens: 3, total_tokens: 4 }),
    ).toEqual({
      input_tokens: 3,
      output_tokens: 0,
      total_tokens: 4,
    });
  });
});

describe('usage mappers — openai', () => {
  it('renames chat prompt/completion onto input/output', () => {
    const wire = loadFixture('openai', 'simple.response.json');

    expect(decodeChatUsage(wire.usage)).toEqual({
      input_tokens: wire.usage.prompt_tokens,
      output_tokens: wire.usage.completion_tokens,
      total_tokens: wire.usage.total_tokens,
    });
  });

  it('lifts the nested chat detail objects into the IR buckets', () => {
    expect(
      decodeChatUsage({
        prompt_tokens: 9,
        completion_tokens: 8,
        total_tokens: 17,
        prompt_tokens_details: { cached_tokens: 4, audio_tokens: 1 },
        completion_tokens_details: {
          reasoning_tokens: 2,
          accepted_prediction_tokens: 5,
        },
      }),
    ).toEqual({
      input_tokens: 9,
      output_tokens: 8,
      total_tokens: 17,
      // Only the two counts the IR models survive; the rest stay in `metadata.raw`.
      input_tokens_details: { cached_tokens: 4 },
      output_tokens_details: { reasoning_tokens: 2 },
    });
  });

  it('survives a detail field that is not an object', () => {
    expect(
      decodeChatUsage({ prompt_tokens: 1, prompt_tokens_details: 5 }),
    ).toEqual({ input_tokens: 1, output_tokens: 0, total_tokens: 0 });
  });

  it('passes the responses names through unchanged', () => {
    const wire = loadFixture('openai', 'responses-simple.response.json');

    expect(decodeResponsesUsage(wire.usage)).toEqual({
      input_tokens: wire.usage.input_tokens,
      output_tokens: wire.usage.output_tokens,
      total_tokens: wire.usage.total_tokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    });
  });
});

describe('usage mappers — four vocabularies, one shape', () => {
  /**
   * The point of the whole file: the same spend, reported four ways by the
   * providers, lands on the same three IR fields. This is what lets a proxy log
   * one currency no matter which door the request came through.
   */
  it.each([
    ['gemini.generate', decodeGenerateUsage,
      { promptTokenCount: 2, candidatesTokenCount: 4, totalTokenCount: 6 }],
    ['gemini.interactions', decodeInteractionUsage,
      { total_input_tokens: 2, total_output_tokens: 4, total_tokens: 6 }],
    ['openai.chat', decodeChatUsage,
      { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 }],
    ['openai.responses', decodeResponsesUsage,
      { input_tokens: 2, output_tokens: 4, total_tokens: 6 }],
  ] as const)('%s', (_surface, map, raw) => {
    expect(map(raw)).toEqual({
      input_tokens: 2,
      output_tokens: 4,
      total_tokens: 6,
    });
  });
});

describe('usage mappers — anthropic', () => {
  it('reads the captured message usage', () => {
    const wire = loadFixture('anthropic', 'simple.response.json');

    expect(decodeMessagesUsage(wire.usage)).toEqual({
      input_tokens: 9,
      output_tokens: 7,
      total_tokens: 16,
    });
  });

  it('adds the cache counts into input_tokens, since the wire reports only the uncached slice', () => {
    // Documented: total input = input_tokens + cache_creation + cache_read. The
    // IR's input_tokens is that total, as it is on the other providers, and the
    // cache reads become the cached slice of it.
    expect(
      decodeMessagesUsage({
        input_tokens: 50,
        cache_creation_input_tokens: 2000,
        cache_read_input_tokens: 3000,
        output_tokens: 10,
        output_tokens_details: { thinking_tokens: 4 },
      }),
    ).toEqual({
      input_tokens: 5050,
      output_tokens: 10,
      total_tokens: 5060,
      input_tokens_details: { cached_tokens: 3000 },
      output_tokens_details: { reasoning_tokens: 4 },
    });
  });

  it('reads a message_delta usage, where the fields are nullable', () => {
    expect(
      decodeMessagesUsage({
        input_tokens: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        output_tokens: 89,
      }),
    ).toEqual({ input_tokens: 0, output_tokens: 89, total_tokens: 89 });
  });
});

import { describe, it, expect } from 'vitest';
import { loadFixture } from '../../helpers/fixtures.js';
import { HelixObject } from '../../../src/core/index.js';
import type {
  HelixResponse,
  OutputToolCall,
  OutputRefusal,
} from '../../../src/core/index.js';

/**
 * Expressiveness of the response IR.
 *
 * Same purpose as `request-ir.test.ts`: no dialect exists yet, so these check
 * that the shapes in the fixtures have somewhere to live — in particular the
 * three cases where OpenAI and Gemini disagree about how to report the same
 * outcome.
 */

const base = {
  object: HelixObject.Response,
  completed_at: null,
  error: null,
  metadata: { provider: 'gemini', raw: {} },
} satisfies Partial<HelixResponse>;

describe('response IR — tool call (asymmetry 3)', () => {
  const openaiWire = loadFixture('openai', 'tool-roundtrip.response.json');
  const geminiWire = loadFixture('gemini', 'tool-roundtrip.response.json');

  it('confirms the fixtures really do disagree about finish reason', () => {
    // This is the trap: the same event, reported two ways.
    expect(openaiWire.choices[0].finish_reason).toBe('tool_calls');
    expect(geminiWire.candidates[0].finishReason).toBe('STOP');
  });

  it('derives tool_use from the parts, not from the provider field', () => {
    const ir: HelixResponse = {
      ...base,
      id: 'resp_1',
      created_at: null,
      status: 'completed',
      // Correct for BOTH fixtures above, including the one saying "STOP".
      finish_reason: 'tool_use',
      model: 'gemini-3.6-flash',
      output: [
        {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              id: 'call_9RkT2mQ1',
              name: 'get_weather',
              arguments: { city: 'Paris', unit: 'celsius' },
              raw_arguments: '{"city":"Paris","unit":"celsius"}',
            },
          ],
        },
      ],
      output_text: '',
      usage: { input_tokens: 78, output_tokens: 19, total_tokens: 97 },
    };

    const call = ir.output[0]?.content[0] as OutputToolCall;
    expect(call.type).toBe('tool_call');
    expect(ir.finish_reason).toBe('tool_use');
    // A tool call produces no text, so output_text is empty rather than absent.
    expect(ir.output_text).toBe('');
  });

  it('keeps the output tool call shape identical to the input one', () => {
    // Why it matters: replaying a tool call as context for the next turn should
    // be a move, not a conversion.
    const call: OutputToolCall = {
      type: 'tool_call',
      id: 'call_9RkT2mQ1',
      name: 'get_weather',
      arguments: { city: 'Paris' },
    };
    const asInput: import('../../../src/core/index.js').InputToolCall = call;
    expect(asInput.id).toBe(call.id);
  });
});

describe('response IR — refusal (asymmetry 4)', () => {
  const openaiWire = loadFixture('openai', 'refusal.response.json');
  const geminiWire = loadFixture('gemini', 'refusal.response.json');

  it('confirms Gemini returns no content at all', () => {
    // OpenAI gives refusal text...
    expect(openaiWire.choices[0].message.refusal).toBeTruthy();
    expect(openaiWire.choices[0].finish_reason).toBe('stop');
    // ...Gemini gives a candidate with no `content` key whatsoever.
    expect(geminiWire.candidates[0].content).toBeUndefined();
    expect(geminiWire.candidates[0].finishReason).toBe('SAFETY');
  });

  it('represents a textless refusal with an empty output', () => {
    const ir: HelixResponse = {
      ...base,
      id: 'resp_2',
      created_at: null,
      // The refusal fact lives here, not in a part — which is the only way
      // Gemini's version is representable at all.
      status: 'incomplete',
      finish_reason: 'content_filter',
      model: 'gemini-3.6-flash',
      output: [],
      output_text: '',
      usage: { input_tokens: 17, output_tokens: 0, total_tokens: 17 },
    };

    expect(ir.output).toHaveLength(0);
    expect(ir.finish_reason).toBe('content_filter');
  });

  it('carries the refusal text when the provider supplies it', () => {
    const part: OutputRefusal = {
      type: 'refusal',
      refusal: openaiWire.choices[0].message.refusal as string,
    };
    expect(part.refusal).toContain("can't help");
  });
});

describe('response IR — usage (asymmetry 8)', () => {
  const openaiWire = loadFixture('openai', 'simple.response.json');
  const geminiWire = loadFixture('gemini', 'simple.response.json');
  const geminiRefusal = loadFixture('gemini', 'refusal.response.json');

  it('normalises three different field names', () => {
    expect(openaiWire.usage.prompt_tokens).toBeTypeOf('number');
    expect(geminiWire.usageMetadata.promptTokenCount).toBeTypeOf('number');

    const fromOpenAI = {
      input_tokens: openaiWire.usage.prompt_tokens as number,
      output_tokens: openaiWire.usage.completion_tokens as number,
      total_tokens: openaiWire.usage.total_tokens as number,
    };
    const fromGemini = {
      input_tokens: geminiWire.usageMetadata.promptTokenCount as number,
      output_tokens: geminiWire.usageMetadata.candidatesTokenCount as number,
      total_tokens: geminiWire.usageMetadata.totalTokenCount as number,
    };
    expect(fromOpenAI.total_tokens).toBeGreaterThan(0);
    expect(fromGemini.total_tokens).toBeGreaterThan(0);
  });

  it('defaults missing counts to 0 rather than making them optional', () => {
    // Providers omit fields instead of sending zeros: nothing was generated in a
    // safety block, so Gemini sends no candidatesTokenCount.
    expect(geminiRefusal.usageMetadata.candidatesTokenCount).toBeUndefined();

    const usage = {
      input_tokens: geminiRefusal.usageMetadata.promptTokenCount as number,
      output_tokens: (geminiRefusal.usageMetadata.candidatesTokenCount ??
        0) as number,
      total_tokens: geminiRefusal.usageMetadata.totalTokenCount as number,
    };
    expect(usage.output_tokens).toBe(0);
  });
});

describe('response IR — truncation', () => {
  it('maps two different names onto one reason', () => {
    const openaiWire = loadFixture('openai', 'truncated.response.json');
    const geminiWire = loadFixture('gemini', 'truncated.response.json');

    expect(openaiWire.choices[0].finish_reason).toBe('length');
    expect(geminiWire.candidates[0].finishReason).toBe('MAX_TOKENS');

    const reason: HelixResponse['finish_reason'] = 'max_tokens';
    expect(reason).toBe('max_tokens');
  });

  it('has no timestamp from Gemini, which is why created_at is nullable', () => {
    const openaiWire = loadFixture('openai', 'simple.response.json');
    const geminiWire = loadFixture('gemini', 'simple.response.json');

    expect(openaiWire.created).toBeTypeOf('number');
    expect(geminiWire.created).toBeUndefined();
    expect(geminiWire.createTime).toBeUndefined();
  });
});

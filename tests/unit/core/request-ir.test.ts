import { describe, it, expect } from 'vitest';
import { loadFixture } from '../../helpers/fixtures.js';
import type {
  HelixRequest,
  InputToolCall,
  InputToolResult,
} from '../../../src/core/index.js';

/**
 * Expressiveness of the request IR.
 *
 * These tests do not exercise any dialect — none exists yet. They check the only
 * thing that matters at this stage: that everything the fixtures contain has
 * somewhere to live in `HelixRequest`, and that the fields resolving the
 * OpenAI/Gemini asymmetries can hold both providers' needs *at the same time*.
 *
 * If the IR is wrong, it is cheaper to find out here than after two dialects are
 * written against it.
 */

describe('request IR — tool roundtrip', () => {
  // The same conversation, as each provider puts it on the wire.
  const openaiWire = loadFixture('openai', 'tool-roundtrip.request.json');
  const geminiWire = loadFixture('gemini', 'tool-roundtrip.request.json');

  /**
   * The IR both fixtures must be able to become. Written by hand here; this is
   * what `decodeRequest` will have to produce in phase 4b/5b.
   */
  const ir: HelixRequest = {
    model: 'gpt-4o-mini',
    input: [
      {
        role: 'user',
        content: [{ type: 'input_text', text: "What's the weather in Paris?" }],
      },
      {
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
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_call_id: 'call_9RkT2mQ1',
            name: 'get_weather',
            content: { temp: 18, conditions: 'cloudy' },
          },
        ],
      },
    ],
    tools: [
      {
        type: 'function',
        name: 'get_weather',
        description: 'Get the current weather for a city.',
        parameters: {
          type: 'object',
          properties: {
            city: { type: 'string', description: 'City name' },
            unit: { type: 'string', enum: ['celsius', 'fahrenheit'] },
          },
          required: ['city'],
        },
      },
    ],
    tool_choice: 'auto',
    parallel_tool_calls: true,
  };

  const toolCall = ir.input[1]?.content[0] as InputToolCall;
  const toolResult = ir.input[2]?.content[0] as InputToolResult;

  it('carries both the id OpenAI needs and the name Gemini needs (asymmetry 1)', () => {
    // OpenAI correlates a tool result by id...
    expect(toolResult.tool_call_id).toBe(
      openaiWire.messages[2].tool_call_id as string,
    );
    // ...Gemini has no ids at all and correlates by function name.
    expect(toolResult.name).toBe(
      geminiWire.contents[2].parts[0].functionResponse.name as string,
    );
    // Both present at once is what makes the round-trip lossless in either
    // direction. Dropping either field breaks one provider.
    expect(toolResult.tool_call_id).toBeTruthy();
    expect(toolResult.name).toBeTruthy();
  });

  it('keeps arguments in both forms (asymmetry 2)', () => {
    // Gemini sends an object and needs one back.
    expect(toolCall.arguments).toEqual(
      geminiWire.contents[1].parts[0].functionCall.args,
    );
    // OpenAI sends a string. Keeping it verbatim is what makes an
    // OpenAI -> OpenAI round-trip byte-exact: reserialising the parsed object
    // would not preserve key order.
    expect(toolCall.raw_arguments).toBe(
      openaiWire.messages[1].tool_calls[0].function.arguments as string,
    );
    expect(JSON.parse(toolCall.raw_arguments!)).toEqual(toolCall.arguments);
  });

  it('normalises the assistant role away from Gemini\'s "model" (asymmetry 5)', () => {
    expect(geminiWire.contents[1].role).toBe('model');
    expect(ir.input[1]?.role).toBe('assistant');
  });

  it('flattens Gemini\'s grouped functionDeclarations into a flat tool list', () => {
    // Gemini nests declarations one level deeper than the others.
    expect(geminiWire.tools[0].functionDeclarations).toHaveLength(1);
    expect(ir.tools).toHaveLength(1);
    expect(ir.tools?.[0]?.name).toBe(
      geminiWire.tools[0].functionDeclarations[0].name as string,
    );
    // OpenAI wraps each tool in a `function` object; the IR hoists it.
    expect(ir.tools?.[0]?.name).toBe(
      openaiWire.tools[0].function.name as string,
    );
  });
});

describe('request IR — simple request', () => {
  const openaiWire = loadFixture('openai', 'simple.request.json');
  const geminiWire = loadFixture('gemini', 'simple.request.json');

  const ir: HelixRequest = {
    model: 'gpt-4o-mini',
    instructions: 'Be concise.',
    input: [
      {
        role: 'user',
        content: [{ type: 'input_text', text: 'Say hello in 3 words.' }],
      },
    ],
    temperature: 0.5,
    max_output_tokens: 100,
  };

  it('lifts a leading system message into instructions (asymmetry 6)', () => {
    // OpenAI puts it in the message list...
    expect(openaiWire.messages[0].role).toBe('system');
    expect(ir.instructions).toBe(openaiWire.messages[0].content as string);
    // ...Gemini puts it in a field of its own, beside `contents`.
    expect(ir.instructions).toBe(
      geminiWire.systemInstruction.parts[0].text as string,
    );
    // And it is no longer a message, so encoding to Gemini does not duplicate it.
    expect(ir.input).toHaveLength(1);
    expect(ir.input.every((m) => m.role !== 'system')).toBe(true);
  });

  it('holds the model even though Gemini carries it in the URI (asymmetry 7)', () => {
    // Not in Gemini's body at all — it lives in the path, which is why
    // encodeRequest has to return a whole WireRequest.
    expect(geminiWire.model).toBeUndefined();
    expect(openaiWire.model).toBe('gpt-4o-mini');
    expect(ir.model).toBeTruthy();
  });

  it('normalises generation params that differ in nesting and name', () => {
    expect(ir.temperature).toBe(openaiWire.temperature as number);
    expect(ir.temperature).toBe(geminiWire.generationConfig.temperature);
    // `max_tokens` on OpenAI, `generationConfig.maxOutputTokens` on Gemini.
    expect(ir.max_output_tokens).toBe(openaiWire.max_tokens as number);
    expect(ir.max_output_tokens).toBe(
      geminiWire.generationConfig.maxOutputTokens,
    );
  });
});

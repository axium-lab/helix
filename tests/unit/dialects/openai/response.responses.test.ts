import { describe, it, expect } from 'vitest';
import {
  decodeResponsesResponse,
  encodeResponsesResponse,
} from '../../../../src/dialects/openai/response.responses.js';
import { decodeChatResponse } from '../../../../src/dialects/openai/response.chat.js';
import type { OutputToolCall } from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

const wrap = (body: unknown, status = 200) => ({ status, body });

describe('openai responses response — decode', () => {
  const wire = loadFixture('openai', 'responses-simple.response.json');

  it('maps the fields that already share the IR names', () => {
    const ir = decodeResponsesResponse(wrap(wire));

    expect(ir.id).toBe(wire.id);
    expect(ir.created_at).toBe(wire.created_at);
    expect(ir.status).toBe('completed');
    expect(ir.model).toBe('gpt-4o-mini');
    expect(ir.output_text).toBe('Echo: Say hello in 3 words.');
  });

  it('needs no usage renaming (asymmetry 8 does not apply here)', () => {
    const ir = decodeResponsesResponse(wrap(wire));

    expect(ir.usage.input_tokens).toBe(wire.usage.input_tokens);
    expect(ir.usage.output_tokens).toBe(wire.usage.output_tokens);
    expect(ir.usage.input_tokens_details).toEqual({ cached_tokens: 0 });
    expect(ir.usage.output_tokens_details).toEqual({ reasoning_tokens: 0 });
  });

  it('uses the real message id instead of deriving one', () => {
    // Unlike chat/completions, this surface sends message ids.
    const ir = decodeResponsesResponse(wrap(wire));
    expect(ir.output[0]?.id).toBe(wire.output[0].id);
    expect(ir.output[0]?.id).toMatch(/^msg_/);
  });
});

describe('openai responses response — the missing finish_reason', () => {
  it('confirms the surface sends none at all', () => {
    const wire = loadFixture('openai', 'responses-simple.response.json');
    expect(wire.finish_reason).toBeUndefined();
    expect(wire.output[0].finish_reason).toBeUndefined();
    // All it says is `status`.
    expect(wire.status).toBe('completed');
  });

  it('reconstructs end_turn from a bare completed status', () => {
    const wire = loadFixture('openai', 'responses-simple.response.json');
    expect(decodeResponsesResponse(wrap(wire)).finish_reason).toBe('end_turn');
  });

  it('reconstructs max_tokens from incomplete_details', () => {
    const ir = decodeResponsesResponse(
      wrap({
        id: 'resp_1',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        model: 'm',
        output: [
          {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'The sea has always been' }],
          },
        ],
      }),
    );
    expect(ir.finish_reason).toBe('max_tokens');
    expect(ir.status).toBe('incomplete');
  });

  it('reconstructs tool_use from the output shape alone', () => {
    // `status: completed` is all the wire says. The tool call is the only evidence.
    const ir = decodeResponsesResponse(
      wrap({
        id: 'resp_2',
        status: 'completed',
        model: 'm',
        output: [
          {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_9RkT2mQ1',
            name: 'get_weather',
            arguments: '{"city":"Paris"}',
          },
        ],
      }),
    );
    expect(ir.finish_reason).toBe('tool_use');

    const call = ir.output[0]?.content[0] as OutputToolCall;
    expect(call.id).toBe('call_9RkT2mQ1');
    expect(call.arguments).toEqual({ city: 'Paris' });
  });

  it('reconstructs refusal from the output shape alone', () => {
    const ir = decodeResponsesResponse(
      wrap({
        id: 'resp_3',
        status: 'completed',
        model: 'm',
        output: [
          {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'refusal', refusal: "I can't help with that." }],
          },
        ],
      }),
    );
    expect(ir.finish_reason).toBe('refusal');
  });

  it('folds reasoning items into the assistant turn', () => {
    const ir = decodeResponsesResponse(
      wrap({
        id: 'resp_4',
        status: 'completed',
        model: 'm',
        output: [
          {
            type: 'reasoning',
            id: 'rs_1',
            summary: [{ type: 'summary_text', text: 'Thinking about it.' }],
            encrypted_content: 'opaque-blob',
          },
        ],
      }),
    );
    expect(ir.output[0]?.content[0]).toEqual({
      type: 'reasoning',
      text: 'Thinking about it.',
      signature: 'opaque-blob',
    });
  });
});

describe('openai responses response — same IR as chat/completions', () => {
  it('produces equivalent IR from the two surfaces', () => {
    // The pivot test, on the response side this time: two wire shapes, one
    // intermediate form. Only the ids differ, since chat derives them.
    const fromResponses = decodeResponsesResponse(
      wrap(loadFixture('openai', 'responses-simple.response.json')),
    );
    const fromChat = decodeChatResponse(
      wrap(loadFixture('openai', 'simple.response.json')),
    );

    expect(fromResponses.output_text).toBe(fromChat.output_text);
    expect(fromResponses.finish_reason).toBe(fromChat.finish_reason);
    expect(fromResponses.status).toBe(fromChat.status);
    expect(fromResponses.output[0]?.content).toEqual(fromChat.output[0]?.content);
  });

  it('lands differently named usage fields on the same IR field', () => {
    const chatWire = loadFixture('openai', 'simple.response.json');
    const respWire = loadFixture('openai', 'responses-simple.response.json');

    // The wire names differ...
    expect(chatWire.usage.prompt_tokens).toBeTypeOf('number');
    expect(chatWire.usage.input_tokens).toBeUndefined();
    expect(respWire.usage.input_tokens).toBeTypeOf('number');
    expect(respWire.usage.prompt_tokens).toBeUndefined();

    // ...and both arrive at `input_tokens` in the IR, each carrying its own
    // value. The counts themselves are not comparable: llm-mock tokenises the
    // two request formats differently, so it reports 9 and 6 for the same
    // conversation.
    expect(decodeChatResponse(wrap(chatWire)).usage.input_tokens).toBe(
      chatWire.usage.prompt_tokens,
    );
    expect(decodeResponsesResponse(wrap(respWire)).usage.input_tokens).toBe(
      respWire.usage.input_tokens,
    );
  });
});

describe('openai responses response — round trip', () => {
  it('preserves the fields the IR models', () => {
    const wire = loadFixture('openai', 'responses-simple.response.json');
    const encoded = encodeResponsesResponse(decodeResponsesResponse(wrap(wire)));
    const body = encoded.body as Record<string, any>;

    expect(body.id).toBe(wire.id);
    expect(body.object).toBe('response');
    expect(body.created_at).toBe(wire.created_at);
    expect(body.status).toBe(wire.status);
    expect(body.model).toBe(wire.model);
    expect(body.output_text).toBe('Echo: Say hello in 3 words.');
    expect(body.output[0].content).toEqual(wire.output[0].content);
    expect(body.usage.input_tokens).toBe(wire.usage.input_tokens);
  });

  it('splits tool calls back into sibling items', () => {
    const wire = {
      id: 'resp_5',
      status: 'completed',
      model: 'm',
      output: [
        {
          type: 'function_call',
          id: 'fc_x',
          call_id: 'call_1',
          name: 'f',
          arguments: '{"a":1}',
        },
      ],
    };
    const body = encodeResponsesResponse(decodeResponsesResponse(wrap(wire)))
      .body as Record<string, any>;

    expect(body.output).toHaveLength(1);
    expect(body.output[0]).toMatchObject({
      type: 'function_call',
      call_id: 'call_1',
      name: 'f',
      arguments: '{"a":1}',
    });
  });

  it('puts the finish reason back into incomplete_details', () => {
    const ir = decodeResponsesResponse(
      wrap({
        id: 'r',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        model: 'm',
        output: [],
      }),
    );
    const body = encodeResponsesResponse(ir).body as Record<string, any>;
    expect(body.incomplete_details).toEqual({ reason: 'max_output_tokens' });
  });

  it('cannot express tool_use or refusal in incomplete_details', () => {
    // Documents the loss: both are plain `completed` on this surface, which is
    // precisely why decode has to inspect the output instead.
    const ir = decodeResponsesResponse(
      wrap({
        id: 'r',
        status: 'completed',
        model: 'm',
        output: [
          {
            type: 'function_call',
            id: 'fc',
            call_id: 'c1',
            name: 'f',
            arguments: '{}',
          },
        ],
      }),
    );
    expect(ir.finish_reason).toBe('tool_use');

    const body = encodeResponsesResponse(ir).body as Record<string, any>;
    expect(body.incomplete_details).toBeNull();
    expect(body.status).toBe('completed');
    // Nothing is lost in practice: the tool call is still there to be re-derived.
    expect(body.output[0].type).toBe('function_call');
  });
});

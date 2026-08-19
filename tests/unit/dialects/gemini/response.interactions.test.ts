import { describe, it, expect } from 'vitest';
import {
  decodeInteractionsResponse,
  encodeInteractionsResponse,
} from '../../../../src/dialects/gemini/response.interactions.js';
import { loadFixture } from '../../../helpers/fixtures.js';
import type { WireResponse } from '../../../../src/core/index.js';

const ok = (body: unknown): WireResponse => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body,
});

const SIMPLE = 'interactions-simple.response.json';
const TOOLS = 'interactions-tool-roundtrip.response.json';

describe('interactions response — decode', () => {
  it('reads text out of the steps, not out of output_text', () => {
    // `output_text` is added client-side by the SDK and absent from a REST body,
    // so trusting it would work in tests and fail in production.
    const body = loadFixture('gemini', SIMPLE);
    expect(body.output_text).toBeUndefined();

    const res = decodeInteractionsResponse(ok(body), 'gemini-3.6-flash');
    expect(res.output_text).toBe('Echo: Say hello in 3 words.');
  });

  it('carries the id and both timestamps, which generateContent lacks', () => {
    const res = decodeInteractionsResponse(
      ok(loadFixture('gemini', SIMPLE)),
      'gemini-3.6-flash',
    );

    expect(res.id).toBe('v1_b8333ebe133b3d069f6a');
    // ISO 8601 on the wire, unix seconds in the IR.
    expect(res.created_at).toBe(Date.parse('2023-12-25T02:16:33Z') / 1000);
    expect(res.completed_at).toBe(res.created_at);
  });

  it('leaves completed_at null while the interaction is still running', () => {
    const res = decodeInteractionsResponse(
      ok({ id: 'x', status: 'in_progress', created: '2026-08-10T09:00:00Z' }),
      'm',
    );
    expect(res.completed_at).toBeNull();
    expect(res.status).toBe('in_progress');
    expect(res.finish_reason).toBeNull();
  });

  it('names the model from the payload, falling back to the request', () => {
    expect(
      decodeInteractionsResponse(ok({ id: 'x', status: 'completed' }), 'asked-for')
        .model,
    ).toBe('asked-for');
  });

  it('maps the usage totals (asymmetry 8, different field names)', () => {
    const res = decodeInteractionsResponse(
      ok(loadFixture('gemini', TOOLS)),
      'm',
    );

    expect(res.usage).toEqual({
      input_tokens: 78,
      output_tokens: 19,
      total_tokens: 97,
      input_tokens_details: { cached_tokens: 0, tool_use_tokens: 24 },
      output_tokens_details: { reasoning_tokens: 12 },
    });
  });

  it('defaults the counts to 0 when usage is absent', () => {
    const res = decodeInteractionsResponse(ok({ id: 'x', status: 'failed' }), 'm');
    expect(res.usage).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
    });
  });

  it('keeps the per-modality breakdown reachable through metadata.raw', () => {
    const body = loadFixture('gemini', SIMPLE);
    const res = decodeInteractionsResponse(ok(body), 'm');
    expect(res.metadata.raw).toBe(body);
    expect(res.metadata.provider).toBe('gemini');
  });
});

describe('interactions response — statuses', () => {
  it('reads a tool call from the steps, not from the status (asymmetry 3)', () => {
    // The status does say `requires_action` here, but the IR contract is that no
    // provider field is authoritative — the steps are.
    const res = decodeInteractionsResponse(ok(loadFixture('gemini', TOOLS)), 'm');

    expect(res.finish_reason).toBe('tool_use');
    // `requires_action` is not an IR status; the pending call is the information.
    expect(res.status).toBe('completed');
  });

  it('derives tool_use even when the status is plain completed', () => {
    const res = decodeInteractionsResponse(
      ok({
        id: 'x',
        status: 'completed',
        steps: [
          { type: 'function_call', id: 'c1', name: 'f', arguments: {} },
        ],
      }),
      'm',
    );
    expect(res.finish_reason).toBe('tool_use');
  });

  it('collapses cancelled into failed, as the IR documents', () => {
    const res = decodeInteractionsResponse(
      ok({ id: 'x', status: 'cancelled' }),
      'm',
    );
    expect(res.status).toBe('failed');
    expect(res.finish_reason).toBe('error');
  });

  it('maps incomplete to max_tokens', () => {
    const res = decodeInteractionsResponse(
      ok({
        id: 'x',
        status: 'incomplete',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'cut' }] }],
      }),
      'm',
    );
    expect(res.status).toBe('incomplete');
    expect(res.finish_reason).toBe('max_tokens');
    expect(res.output[0]?.status).toBe('incomplete');
  });
});

describe('interactions response — steps', () => {
  it('reads a thought step with its signature as a first-class field', () => {
    // Not generateContent's `text` part flagged `thought: true` with a sibling
    // `thoughtSignature`.
    const res = decodeInteractionsResponse(ok(loadFixture('gemini', TOOLS)), 'm');
    const reasoning = res.output[0]?.content.find((p) => p.type === 'reasoning');

    expect(reasoning).toEqual({
      type: 'reasoning',
      text: 'The user is asking for current weather.',
      signature: 'thought_sig_abcd1234',
    });
  });

  it('carries a real tool call id, so nothing is synthesised', () => {
    const res = decodeInteractionsResponse(ok(loadFixture('gemini', TOOLS)), 'm');
    const call = res.output[0]?.content.find((p) => p.type === 'tool_call');

    expect(call).toMatchObject({
      id: 'call_98231',
      name: 'get_weather',
      arguments: { city: 'Paris', unit: 'celsius' },
    });
  });

  it('produces no output item when there are no steps at all', () => {
    const res = decodeInteractionsResponse(ok({ id: 'x', status: 'failed' }), 'm');
    expect(res.output).toEqual([]);
    expect(res.output_text).toBe('');
  });

  it('ignores result steps, which are echoes rather than this turn output', () => {
    const res = decodeInteractionsResponse(
      ok({
        id: 'x',
        status: 'completed',
        steps: [
          { type: 'function_result', call_id: 'c1', result: { ok: true } },
          { type: 'model_output', content: [{ type: 'text', text: 'Done.' }] },
        ],
      }),
      'm',
    );
    expect(res.output[0]?.content).toEqual([
      { type: 'output_text', text: 'Done.' },
    ]);
  });
});

describe('interactions response — encode', () => {
  it('round-trips the simple fixture through the IR', () => {
    const body = loadFixture('gemini', SIMPLE);
    const res = decodeInteractionsResponse(ok(body), 'm');
    const wire = encodeInteractionsResponse(res);

    expect(wire.status).toBe(200);
    expect(wire.body).toMatchObject({
      id: body.id,
      object: 'interaction',
      status: 'completed',
      model: 'gemini-3.6-flash',
      created: body.created,
      steps: body.steps,
    });
  });

  it('reconstructs requires_action from the pending tool call', () => {
    // The status was folded into finish_reason on the way in; this reads it back.
    const res = decodeInteractionsResponse(ok(loadFixture('gemini', TOOLS)), 'm');
    const wire = encodeInteractionsResponse(res);

    expect((wire.body as Record<string, unknown>).status).toBe('requires_action');
  });

  it('splits text and a tool call into separate steps, text first', () => {
    const res = decodeInteractionsResponse(
      ok({
        id: 'x',
        status: 'completed',
        steps: [
          { type: 'model_output', content: [{ type: 'text', text: 'Checking.' }] },
          { type: 'function_call', id: 'c1', name: 'f', arguments: { a: 1 } },
        ],
      }),
      'm',
    );

    expect((encodeInteractionsResponse(res).body as Record<string, unknown>).steps)
      .toEqual([
        { type: 'model_output', content: [{ type: 'text', text: 'Checking.' }] },
        { type: 'function_call', id: 'c1', name: 'f', arguments: { a: 1 } },
      ]);
  });

  it('writes usage back under the interactions field names', () => {
    const res = decodeInteractionsResponse(ok(loadFixture('gemini', TOOLS)), 'm');
    const usage = (encodeInteractionsResponse(res).body as Record<string, unknown>)
      .usage;

    expect(usage).toEqual({
      total_input_tokens: 78,
      total_output_tokens: 19,
      total_tokens: 97,
      total_cached_tokens: 0,
      total_tool_use_tokens: 24,
      total_thought_tokens: 12,
    });
  });

  it('writes timestamps back as second-precision ISO 8601', () => {
    const res = decodeInteractionsResponse(ok(loadFixture('gemini', SIMPLE)), 'm');
    const body = encodeInteractionsResponse(res) as { body: Record<string, unknown> };

    expect(body.body.created).toBe('2023-12-25T02:16:33Z');
    expect(body.body.updated).toBe('2023-12-25T02:16:33Z');
  });

  it('survives a full steps round trip including the thought', () => {
    const body = loadFixture('gemini', TOOLS);
    const res = decodeInteractionsResponse(ok(body), 'm');
    const wire = encodeInteractionsResponse(res) as {
      body: Record<string, unknown>;
    };

    expect(wire.body.steps).toEqual(body.steps);
  });
});

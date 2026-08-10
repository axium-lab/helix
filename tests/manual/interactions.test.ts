import { describe, it, expect } from 'vitest';
import type {
  HelixRequest,
  HelixResponse,
  HelixTool,
  InputContentPart,
  OutputToolCall,
} from '@axium-lab/helix';
import {
  GEMINI_MODEL,
  NO_GEMINI_KEY,
  TIMEOUT_MS,
  geminiInteractionsProbe,
} from './shared.js';

/**
 * The Interactions API against the live endpoint.
 *
 *   npm run test:manual -- interactions
 *
 * The mock tier already proves the wiring; what only Google can answer is whether
 * the *semantics* match — above all the tool round trip, which is the exchange
 * that fails on `generateContent` (see `por-arreglar.md` defect 1).
 */

const ASK: Omit<HelixRequest, 'model'> = {
  instructions: 'Be concise.',
  input: [
    {
      role: 'user',
      content: [{ type: 'input_text', text: 'Say hello in exactly 3 words.' }],
    },
  ],
  max_output_tokens: 256,
};

const WEATHER_TOOL: HelixTool = {
  type: 'function',
  name: 'get_weather',
  description: 'Current weather for a city.',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string', description: 'City name.' } },
    required: ['city'],
  },
};

const TOOL_ASK: Omit<HelixRequest, 'model'> = {
  instructions: 'Use the available tools when they apply. Be concise.',
  input: [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: "What's the weather in Valencia, Spain?" },
      ],
    },
  ],
  tools: [WEATHER_TOOL],
  max_output_tokens: 512,
};

const TOOL_RESULT = { city: 'Valencia', tempC: 29, sky: 'sunny' };

function toolCallsIn(res: HelixResponse): OutputToolCall[] {
  return res.output
    .flatMap((item) => item.content)
    .filter((part): part is OutputToolCall => part.type === 'tool_call');
}

/**
 * An assistant turn, ready to go back in as input.
 *
 * **Not a straight copy.** `tool_call` and `reasoning` are the same shape on both
 * sides and move across untouched — but text is `output_text` coming out and
 * `input_text` going in, so it has to be converted. A caller replaying a turn has
 * to do exactly this, which is why it is spelled out here rather than hidden in a
 * cast.
 */
function replayTurn(res: HelixResponse): InputContentPart[] {
  return res.output
    .flatMap((item) => item.content)
    .map((part): InputContentPart | null => {
      if (part.type === 'output_text') {
        return { type: 'input_text', text: part.text };
      }
      if (part.type === 'tool_call' || part.type === 'reasoning') return part;
      // A refusal has no input form; nothing to replay.
      return null;
    })
    .filter((part): part is InputContentPart => part !== null);
}

describe.skipIf(NO_GEMINI_KEY)('gemini — interactions', () => {
  it(
    'answers a plain request',
    async () => {
      const { helix } = geminiInteractionsProbe();
      const res = await helix.responses.create({ ...ASK, model: GEMINI_MODEL });

      expect(res.status).toBe('completed');
      expect(res.finish_reason).toBe('end_turn');
      expect(res.output_text.trim()).not.toBe('');
      // Both absent on generateContent, always present here.
      expect(res.id).not.toBe('');
      expect(res.created_at).toBeTypeOf('number');

      console.log(`[interactions] id=${res.id} text=${res.output_text.trim()}`);
    },
    TIMEOUT_MS,
  );

  it(
    'reports the sampling controls it cannot express',
    async () => {
      // Verifies against the live API what the OpenAPI document and the SDK types
      // both say: generation_config has no temperature.
      const { helix, warnings } = geminiInteractionsProbe();
      const res = await helix.responses.create({
        ...ASK,
        model: GEMINI_MODEL,
        temperature: 0.2,
      });

      expect(res.status).toBe('completed');
      expect(warnings.map((w) => w.param)).toContain('temperature');
    },
    TIMEOUT_MS,
  );

  it(
    'maps reasoning.effort onto thinking_level',
    async () => {
      const { helix, warnings } = geminiInteractionsProbe();
      const res = await helix.responses.create({
        ...ASK,
        model: GEMINI_MODEL,
        reasoning: { effort: 'low' },
      });

      expect(res.status).toBe('completed');
      // A direct mapping here, unlike generateContent which only speaks budgets.
      expect(warnings.map((w) => w.param)).not.toContain('reasoning.effort');
      console.log(
        `[interactions] thought tokens=${res.usage.output_tokens_details?.reasoning_tokens ?? 0}`,
      );
    },
    TIMEOUT_MS,
  );

  it(
    'streams',
    async () => {
      const { helix } = geminiInteractionsProbe();
      const types: string[] = [];
      let text = '';

      for await (const event of helix.responses.stream({
        ...ASK,
        model: GEMINI_MODEL,
      })) {
        types.push(event.type);
        if (event.type === 'content.delta' && event.delta.type === 'text') {
          text += event.delta.text;
        }
      }

      expect(types[0]).toBe('response.start');
      expect(types.at(-1)).toBe('response.done');
      expect(text.trim()).not.toBe('');
      console.log(`[interactions] streamed ${types.length} events: ${text.trim()}`);
    },
    TIMEOUT_MS,
  );

  /**
   * The reason this file exists.
   *
   * The exchange that fails on `generateContent` (`por-arreglar.md` defect 1).
   * Interactions has the **same underlying requirement** — the reasoning signature
   * must come back with the call — but it is expressible here: the signature is a
   * field of a `thought` step, which the IR carries as an `InputReasoning` part.
   *
   * Measured against the live API on 2026-08-10:
   *
   * - replaying `function_call` + `function_result` alone → `400 Request contains
   *   an invalid argument`
   * - the same request with the preceding thought → `200`
   *
   * So **the whole assistant turn goes back, not just the call.** That is what the
   * `...assistantParts` spread below is doing, and it is the one thing a caller has
   * to get right.
   */
  it(
    'completes a tool round trip',
    async () => {
      const { helix } = geminiInteractionsProbe();

      const first = await helix.responses.create({
        ...TOOL_ASK,
        model: GEMINI_MODEL,
      });
      const call = toolCallsIn(first)[0];
      if (call === undefined) {
        throw new Error(
          `the model answered without calling the tool: ${first.output_text}`,
        );
      }

      // Derived from the steps, never from the status.
      expect(first.finish_reason).toBe('tool_use');
      expect(call.name).toBe('get_weather');
      // A real id from the provider — nothing synthesised, unlike generateContent.
      expect(call.id).not.toBe('');

      // The reasoning that came with it, carrying the signature the backend
      // validates.
      const assistantParts = replayTurn(first);
      const reasoning = assistantParts.find((p) => p.type === 'reasoning');
      expect(reasoning?.type).toBe('reasoning');
      expect(reasoning && 'signature' in reasoning && reasoning.signature).toBeTypeOf(
        'string',
      );

      const second = await helix.responses.create({
        ...TOOL_ASK,
        model: GEMINI_MODEL,
        input: [
          ...TOOL_ASK.input,
          // The whole turn, in order — dropping the reasoning is the 400.
          { role: 'assistant', content: assistantParts },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_call_id: call.id,
                name: call.name,
                content: TOOL_RESULT,
              },
            ],
          },
        ],
      });

      expect(second.finish_reason).toBe('end_turn');
      expect(second.output_text).toMatch(/29|sunny|soleado/i);

      console.log(
        `[interactions] round trip ok — call id=${call.id}, answer=${second.output_text.trim()}`,
      );
    },
    TIMEOUT_MS,
  );

  it(
    'fails the round trip when the reasoning is left out',
    async () => {
      // Pinned deliberately: this is the difference between a working exchange and
      // a 400, and it is the single most likely thing for a caller to get wrong.
      // If this ever stops throwing, Google relaxed the requirement and the
      // guidance above can be softened.
      const { helix } = geminiInteractionsProbe();

      const first = await helix.responses.create({
        ...TOOL_ASK,
        model: GEMINI_MODEL,
      });
      const call = toolCallsIn(first)[0];
      if (call === undefined) throw new Error('no tool call to replay');

      await expect(
        helix.responses.create({
          ...TOOL_ASK,
          model: GEMINI_MODEL,
          input: [
            ...TOOL_ASK.input,
            // The call alone, with its reasoning discarded.
            { role: 'assistant', content: [call] },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_call_id: call.id,
                  name: call.name,
                  content: TOOL_RESULT,
                },
              ],
            },
          ],
        }),
      ).rejects.toThrow(/invalid argument/i);
    },
    TIMEOUT_MS,
  );

  describe('lifecycle', () => {
    it(
      'stores, fetches and deletes a response',
      async () => {
        const { helix } = geminiInteractionsProbe();

        const created = await helix.responses.create({
          ...ASK,
          model: GEMINI_MODEL,
          store: true,
        });
        expect(created.id).not.toBe('');

        const fetched = await helix.responses.get(created.id);
        expect(fetched.id).toBe(created.id);
        expect(fetched.output_text).toBe(created.output_text);

        const deleted = await helix.responses.delete(created.id);
        expect(deleted).toEqual({ id: created.id, deleted: true });

        console.log(`[interactions] stored and deleted ${created.id}`);
      },
      TIMEOUT_MS,
    );

    it(
      'continues from a previous response instead of resending the history',
      async () => {
        // `store: true` first, or there is nothing to continue from.
        const { helix } = geminiInteractionsProbe();

        const first = await helix.responses.create({
          model: GEMINI_MODEL,
          input: [
            {
              role: 'user',
              content: [
                { type: 'input_text', text: 'My favourite colour is teal.' },
              ],
            },
          ],
          store: true,
          max_output_tokens: 256,
        });

        const second = await helix.responses.create({
          model: GEMINI_MODEL,
          input: [
            {
              role: 'user',
              content: [
                { type: 'input_text', text: 'What is my favourite colour?' },
              ],
            },
          ],
          previous_response_id: first.id,
          max_output_tokens: 256,
        });

        expect(second.output_text).toMatch(/teal/i);
        console.log(`[interactions] continued: ${second.output_text.trim()}`);
      },
      TIMEOUT_MS,
    );
  });
});

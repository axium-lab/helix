import { describe, it } from 'vitest';
import { Helix, OpenAITransport, GeminiTransport } from '@axium-lab/helix';
import type { HelixRequest } from '@axium-lab/helix';
import { OPENAI_MODEL, GEMINI_MODEL } from './shared.js';

/**
 * What actually goes on the wire.
 *
 * No network and no key: `fetchImpl` intercepts the request the transport was
 * about to send, prints it, and aborts. This is the ground truth for "is my IR
 * translated, or forwarded as-is?".
 */

const STRUCTURED: Omit<HelixRequest, 'model'> = {
  instructions: 'Reply only with the JSON object the schema describes.',
  input: [
    {
      role: 'user',
      content: [{ type: 'input_text', text: 'Facts about Valencia, Spain.' }],
    },
  ],
  text: {
    format: {
      type: 'json_schema',
      name: 'city_facts',
      schema: {
        type: 'object',
        properties: {
          city: { type: 'string' },
          country: { type: 'string' },
          population_millions: { type: 'number' },
        },
        required: ['city', 'country', 'population_millions'],
        additionalProperties: false,
      },
      strict: true,
    },
  },
  max_output_tokens: 512,
};

interface Seen {
  url?: string;
  // `| undefined` explicitly, because `exactOptionalPropertyTypes` distinguishes
  // "absent" from "present and undefined", and `init?.method` is the latter.
  method?: string | undefined;
  body?: unknown;
}

function capturingFetch(seen: Seen): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    seen.url = String(input);
    seen.method = init?.method;
    seen.body =
      typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    throw new Error('captured — no request was sent');
  }) as unknown as typeof fetch;
}

describe('what goes on the wire', () => {
  it('shows the body each provider receives', async () => {
    for (const [name, helix, model] of [
      [
        'OPENAI',
        (seen: Seen) =>
          new Helix({
            transport: new OpenAITransport({
              apiKey: 'x',
              fetchImpl: capturingFetch(seen),
            }),
          }),
        OPENAI_MODEL,
      ],
      [
        'GEMINI',
        (seen: Seen) =>
          new Helix({
            transport: new GeminiTransport({
              apiKey: 'x',
              fetchImpl: capturingFetch(seen),
            }),
          }),
        GEMINI_MODEL,
      ],
    ] as const) {
      const seen: Seen = {};
      try {
        await helix(seen).responses.create({ ...STRUCTURED, model });
      } catch {
        /* expected: the capturing fetch always throws */
      }

      console.log(`\n═══════════ ${name} ═══════════`);
      console.log(`${seen.method} ${seen.url}`);
      console.log(JSON.stringify(seen.body, null, 2));
    }
  });
});

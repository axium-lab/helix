import {
  HelixResponse,
  ResponsesCreateParams,
} from '../../../../core/index.js';
import { Helix } from '../../../../createHelix.js';
import {
  GeminiClient,
  geminiFetch,
} from '../gemini.fetch.js';
import { mapGeminiError } from '../gemini.errors.js';
import type { GeminiGenerateContentResponse } from './gemini.responses.types.js';
import type { HelixConfigClean } from '../../../../core/types/config.js';

import {
  toGeminiBody,
  toHelixResponse,
} from './gemini.responses.mapper.js';

async function createResponse(
  client: GeminiClient,
  config: HelixConfigClean,
  params: ResponsesCreateParams,
): Promise<HelixResponse> {
  try {
    const body = await toGeminiBody(client, params);

    const raw = await geminiFetch<GeminiGenerateContentResponse>(
      client,
      'POST',
      `/models/${encodeURIComponent(params.model)}:generateContent`,
      body,
    );

    return toHelixResponse(raw, config);
  } catch (err) {
    throw mapGeminiError(err);
  }
}

export function responsesHandler(
  client: GeminiClient,
  config: HelixConfigClean,
): Helix['responses'] {
  return {
    create: (params) => createResponse(client, config, params),
  };
}

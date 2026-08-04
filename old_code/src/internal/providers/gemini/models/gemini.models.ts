import type { Helix } from '../../../../createHelix.js';
import type { ModelInfo } from '../../../../core/types/models.js';
import { HelixObject } from '../../../../core/types/helix-object.js';
import { mapGeminiError } from '../gemini.errors.js';
import {
  geminiFetch,
  type GeminiClient,
} from '../gemini.fetch.js';
import type { GeminiModelsResponse } from './gemini.models.types.js';

async function listModels(client: GeminiClient): Promise<ModelInfo[]> {
  try {
    const page = await geminiFetch<GeminiModelsResponse>(
      client,
      'GET',
      `/models`,
    );

    return (page.models ?? []).map((m) => ({
      id: m.name.replace(/^models\//, ''),
      object: HelixObject.Model,
      created: 0,
      display_name: m.displayName,
      owned_by: 'gemini',
    }));
  } catch (err) {
    throw mapGeminiError(err);
  }
}

export function modelsHandler(client: GeminiClient): Helix['models'] {
  return {
    list: () => listModels(client),
  };
}

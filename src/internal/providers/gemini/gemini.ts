import type { HelixConfig } from '../../../core/types/config.js';
import type { Helix } from '../../../createHelix.js';
import { modelsHandler } from './models/gemini.models.js';
import type { GeminiClient } from './gemini.fetch.js';
import { responsesHandler } from './responses/gemini.responses.js';
import { filesHandler } from './files/gemini.files.js';
import { sanitizeProviderConfig } from '../_shared/config.helpers.js';

type GeminiConfig = Extract<HelixConfig, { provider: 'gemini' }>;

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export function createGeminiAdapter(config: GeminiConfig): Helix {
  const client: GeminiClient = {
    apiKey: config.apiKey,
    baseUrl: (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
  };

    const configClean = sanitizeProviderConfig(config);
  

  return {
    responses: responsesHandler(client, configClean),
    files: filesHandler(client),
    models: modelsHandler(client),
    test: {
      connection: () =>
        modelsHandler(client)
          .list()
          .then(() => true)
          .catch(() => false),
    },
  };
}

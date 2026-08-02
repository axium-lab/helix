export type HelixProviderKind =
  | 'openai'
  | 'azure'
  | 'gemini'
  | 'gemini-enterprise';

// Service Account credentials for Google Cloud (Gemini Enterprise).
export interface GeminiEnterpriseServiceAccountCredentials {
  client_email: string;
  private_key: string;
  type?: string;
  project_id?: string;
  private_key_id?: string;
  client_id?: string;
  universe_domain?: string;
}

type HelixConfigBase =
  | { provider: 'openai'; baseUrl?: string }
  | { provider: 'azure'; baseUrl: string; apiVersion: string }
  | { provider: 'gemini'; baseUrl?: string }
  | {
      provider: 'gemini-enterprise';
      projectId: string;
      location: string;
      credentials: GeminiEnterpriseServiceAccountCredentials;
      bucketUri?: string;
    };

export type HelixConfig = HelixConfigBase & { apiKey?: string };

export type HelixConfigClean = HelixConfigBase;

export type HelixProviderKind =
  | 'openai'
  | 'azure'
  | 'gemini'
  | 'google-enterprise';

// Service Account credentials for Google Cloud (Google Enterprise).
export interface GoogleEnterpriseServiceAccountCredentials {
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
      provider: 'google-enterprise';
      projectId: string;
      location: string;
      credentials: GoogleEnterpriseServiceAccountCredentials;
      bucketUri?: string;
    };

export type HelixConfig = HelixConfigBase & { apiKey?: string };

export type HelixConfigClean = HelixConfigBase;

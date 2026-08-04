import type { Helix } from '../../../../createHelix.js';
import type {
  FileObject,
  FilesCreateParams,
} from '../../../../core/types/responses/file.response.js';

import {
  normalizeFileName,
  toHelixFileObject,
} from './gemini.files.mapper.js';
import type {
  GeminiFile,
  GeminiListFilesResponse,
} from './gemini.files.types.js';
import { geminiUpload } from './gemini.files.upload.js';
import {
  GeminiClient,
  geminiFetch,
} from '../gemini.fetch.js';
import { mapGeminiError } from '../gemini.errors.js';

async function createFile(
  client: GeminiClient,
  params: FilesCreateParams,
): Promise<FileObject> {
  // Gemini no soporta `purpose` ni `expires_after` (retención fija de 48 hs).
  // Los ignoramos silenciosamente — son hints opcionales del contrato Helix.
  const displayName = params.filename ?? (params.file as File).name;
  const mimeType = params.file.type || 'application/octet-stream';

  try {
    const uploaded = await geminiUpload(client, {
      file: params.file,
      displayName,
      mimeType,
      bytes: params.file.size,
    });

    return toHelixFileObject(uploaded);
  } catch (err) {
    throw mapGeminiError(err);
  }
}

export async function fetchGeminiFile(
  client: GeminiClient,
  id: string,
): Promise<GeminiFile> {
  return geminiFetch<GeminiFile>(
    client,
    'GET',
    `/${normalizeFileName(id)}`,
  );
}

async function getFile(
  client: GeminiClient,
  id: string,
): Promise<FileObject> {
  try {
    const raw = await fetchGeminiFile(client, id);
    return toHelixFileObject(raw);
  } catch (err) {
    throw mapGeminiError(err);
  }
}

async function listFiles(client: GeminiClient): Promise<FileObject[]> {
  try {
    const raw = await geminiFetch<GeminiListFilesResponse>(
      client,
      'GET',
      '/files',
    );
    return (raw.files ?? []).map(toHelixFileObject);
  } catch (err) {
    throw mapGeminiError(err);
  }
}

async function deleteFile(
  client: GeminiClient,
  id: string,
): Promise<{ id: string; deleted: true }> {
  try {
    await geminiFetch<void>(
      client,
      'DELETE',
      `/${normalizeFileName(id)}`,
    );
    return { id, deleted: true as const };
  } catch (err) {
    throw mapGeminiError(err);
  }
}

export function filesHandler(client: GeminiClient): Helix['files'] {
  return {
    create: (params) => createFile(client, params),
    get: (id) => getFile(client, id),
    list: () => listFiles(client),
    delete: (id) => deleteFile(client, id),
  };
}

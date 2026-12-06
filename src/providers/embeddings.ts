import { AppError } from '../shared/errors.js';

/** Local-only text embeddings used to shortlist jobs before any paid LLM call. Nothing here leaves the machine. */
export type Embedder = (texts: string[]) => Promise<number[][]>;
export interface EmbeddingConfig { backend: 'transformers' | 'ollama'; ollamaUrl: string; ollamaModel: string }

export const TRANSFORMERS_MODEL = 'Xenova/all-MiniLM-L6-v2';
const BATCH = 16;

type Extractor = (texts: string[], options: { pooling: 'mean'; normalize: boolean }) => Promise<{ tolist(): number[][] }>;
let extractor: Promise<Extractor> | undefined;

function transformersEmbedder(): Embedder {
  return async texts => {
    // Imported lazily so the server starts (and tests run) without loading onnxruntime or downloading a model.
    extractor ??= import('@huggingface/transformers')
      .then(m => m.pipeline('feature-extraction', TRANSFORMERS_MODEL) as unknown as Promise<Extractor>)
      .catch(error => { extractor = undefined; throw error; });
    const run = await extractor, out: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) out.push(...(await run(texts.slice(i, i + BATCH), { pooling: 'mean', normalize: true })).tolist());
    return out;
  };
}

function ollamaEmbedder(config: EmbeddingConfig): Embedder {
  const endpoint = new URL('/api/embed', config.ollamaUrl);
  return async texts => {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH);
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: config.ollamaModel, input: batch }),
      }).catch(() => { throw new AppError(502, 'Ollama is not reachable. Start Ollama or switch the local embedding backend.'); });
      if (!response.ok) throw new AppError(502, `Ollama embedding failed (${response.status}). Check that the model "${config.ollamaModel}" is pulled.`);
      const body = await response.json() as { embeddings?: unknown };
      const vectors = body.embeddings;
      if (!Array.isArray(vectors) || vectors.length !== batch.length || !vectors.every(v => Array.isArray(v) && v.length > 0 && v.every(n => typeof n === 'number'))) {
        throw new AppError(502, 'Ollama returned an unexpected embedding response.');
      }
      out.push(...vectors as number[][]);
    }
    return out;
  };
}

export function embedderFor(config: EmbeddingConfig): Embedder {
  return config.backend === 'ollama' ? ollamaEmbedder(config) : transformersEmbedder();
}

/** Identifies the vector space so cached vectors are never compared across different models. */
export function embeddingSpace(config: EmbeddingConfig): string {
  return config.backend === 'ollama' ? `ollama:${config.ollamaModel}` : `transformers:${TRANSFORMERS_MODEL}`;
}

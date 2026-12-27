export type EmbeddingBackend = "none" | "onnx-cpu" | "onnx-cuda" | "onnx-directml" | "custom";

export interface EmbeddingProvider {
  readonly backend: EmbeddingBackend;
  readonly dimensions: number;
  embed(text: string): Promise<Float32Array | null>;
}

/**
 * Default zero-AI provider: returns null so Cortex degrades seamlessly to SQLite FTS5 BM25 + graph.
 */
export class NullEmbeddingProvider implements EmbeddingProvider {
  readonly backend: EmbeddingBackend = "none";
  readonly dimensions = 0;

  async embed(_text: string): Promise<Float32Array | null> {
    return null;
  }
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

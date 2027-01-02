import { GatewayError } from './providers.ts';

/** Reads an upstream body up to `limit` bytes as UTF-8; `first` runs on every chunk (timers, TTFB). */
export async function readBounded(response: Response, limit: number, first?: () => void): Promise<string> {
  if (!response.body) throw new GatewayError(502, 'empty_upstream_body', 'Upstream returned an empty body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      first?.();
      size += value.length;
      if (size > limit) throw new GatewayError(502, 'upstream_body_too_large', 'Upstream JSON exceeds the non-streaming limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
}

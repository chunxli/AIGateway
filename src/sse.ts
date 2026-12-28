export interface SseEvent { event: string; data: string }

/** Observes a stream without rewriting the bytes forwarded to the client. */
export class SseParser {
  private decoder = new TextDecoder('utf-8', { fatal: true });
  private line = '';
  private data: string[] = [];
  private event = '';
  private cr = false;
  private size = 0;
  private emit: (event: SseEvent) => void;
  private maxEvent: number;
  constructor(emit: (event: SseEvent) => void, maxEvent = 2 * 1024 * 1024) { this.emit = emit; this.maxEvent = maxEvent; }

  push(chunk: Uint8Array): void { this.text(this.decoder.decode(chunk, { stream: true })); }
  finish(): void {
    this.text(this.decoder.decode());
    if (this.line || this.data.length) throw new Error('Incomplete SSE event');
  }
  private text(text: string): void {
    for (const char of text) {
      if (this.cr) { this.cr = false; if (char === '\n') continue; }
      if (char === '\r' || char === '\n') {
        this.consumeLine();
        this.cr = char === '\r';
      } else {
        this.line += char;
        if (++this.size > this.maxEvent) throw new Error('SSE event too large');
      }
    }
  }
  private consumeLine(): void {
    const line = this.line;
    this.line = '';
    if (!line) {
      if (this.data.length) this.emit({ event: this.event || 'message', data: this.data.join('\n') });
      this.event = '';
      this.data = [];
      this.size = 0;
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
    if (field === 'event') this.event = value;
  }
}

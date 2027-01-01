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
    let i = 0;
    if (this.cr && text.length) { this.cr = false; if (text[0] === '\n') i = 1; }
    // Next line break positions, each found once per chunk position (no rescanning per line).
    let r = text.indexOf('\r', i), n = text.indexOf('\n', i);
    while (i < text.length) {
      if (r >= 0 && r < i) r = text.indexOf('\r', i);
      if (n >= 0 && n < i) n = text.indexOf('\n', i);
      const end = r < 0 ? n : n < 0 ? r : Math.min(r, n);
      const piece = text.slice(i, end < 0 ? text.length : end);
      this.size += piece.length;
      if (this.size > this.maxEvent) throw new Error('SSE event too large');
      this.line += piece;
      if (end < 0) return;
      this.consumeLine();
      if (text[end] === '\r') {
        if (end + 1 === text.length) { this.cr = true; return; }
        i = text[end + 1] === '\n' ? end + 2 : end + 1;
      } else i = end + 1;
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

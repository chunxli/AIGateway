/**
 * Minimal SSE reader for the Playground: splits decoded text into events (CR, LF or CRLF line ends,
 * across chunk boundaries) and hands each event's joined `data:` payload to `onData`.
 */
export class SseDataReader {
  private line = '';
  private data: string[] = [];
  private skipLf = false;
  private readonly onData: (payload: string) => void;
  constructor(onData: (payload: string) => void) { this.onData = onData; }
  push(text: string): void {
    for (const char of text) {
      if (this.skipLf) { this.skipLf = false; if (char === '\n') continue; }
      if (char === '\r' || char === '\n') { this.endLine(); this.skipLf = char === '\r'; }
      else this.line += char;
    }
  }
  /** A stream may end without the blank line after its last event; that event still counts. */
  finish(): void { if (this.line) this.endLine(); this.dispatch(); }
  private endLine(): void {
    if (!this.line) { this.dispatch(); return; }
    if (this.line.startsWith('data:')) this.data.push(this.line.slice(5).replace(/^ /, ''));
    this.line = '';
  }
  private dispatch(): void {
    const payload = this.data.join('\n');
    this.data = [];
    if (payload && payload !== '[DONE]') this.onData(payload);
  }
}

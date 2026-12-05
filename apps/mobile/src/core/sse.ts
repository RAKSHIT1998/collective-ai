// Incremental Server-Sent Events parser (WHATWG event-stream format).
export interface SSEEvent {
  id?: string;
  event: string;
  data: string;
}

export class SSEParser {
  private buf = '';
  private data: string[] = [];
  private event = '';
  private id: string | undefined;

  constructor(private readonly onEvent: (e: SSEEvent) => void) {}

  /** Feed a decoded text chunk; may contain partial lines. */
  push(chunk: string): void {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.search(/\r\n|\n|\r/)) >= 0) {
      // A trailing CR may be the first half of a CRLF split across chunks.
      if (this.buf[idx] === '\r' && idx === this.buf.length - 1) break;
      const line = this.buf.slice(0, idx);
      const sepLen = this.buf.startsWith('\r\n', idx) ? 2 : 1;
      this.buf = this.buf.slice(idx + sepLen);
      this.line(line);
    }
  }

  private line(line: string): void {
    if (line === '') {
      if (this.data.length > 0) {
        this.onEvent({ id: this.id, event: this.event || 'message', data: this.data.join('\n') });
      }
      this.data = [];
      this.event = '';
      return;
    }
    if (line.startsWith(':')) return; // comment / keepalive
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
    else if (field === 'event') this.event = value;
    else if (field === 'id') this.id = value;
  }
}

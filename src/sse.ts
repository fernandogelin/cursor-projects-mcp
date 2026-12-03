/** Server-sent events parsing, enough for the Cloud Agents stream. */

export interface SseEvent {
  id?: string;
  event: string;
  data: string;
}

/** Incremental parser: feed text chunks, get complete events back. */
export class SseParser {
  #buffer = '';
  #id: string | undefined;
  #event = '';
  #data: string[] = [];

  push(chunk: string): SseEvent[] {
    this.#buffer += chunk;
    const out: SseEvent[] = [];
    let idx: number;
    while ((idx = this.#buffer.search(/\r\n|\r|\n/)) >= 0) {
      const line = this.#buffer.slice(0, idx);
      const nl = this.#buffer[idx] === '\r' && this.#buffer[idx + 1] === '\n' ? 2 : 1;
      // A lone trailing \r might be the first half of \r\n; wait for more input.
      if (this.#buffer[idx] === '\r' && nl === 1 && idx === this.#buffer.length - 1) break;
      this.#buffer = this.#buffer.slice(idx + nl);
      const ev = this.#line(line);
      if (ev) out.push(ev);
    }
    return out;
  }

  #line(line: string): SseEvent | undefined {
    if (line === '') {
      if (this.#data.length === 0 && !this.#event) return undefined;
      const ev: SseEvent = { event: this.#event || 'message', data: this.#data.join('\n') };
      if (this.#id !== undefined) ev.id = this.#id;
      this.#event = '';
      this.#data = [];
      this.#id = undefined;
      return ev;
    }
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.#event = value;
    else if (field === 'data') this.#data.push(value);
    else if (field === 'id' && !value.includes('\0')) this.#id = value;
    return undefined;
  }
}

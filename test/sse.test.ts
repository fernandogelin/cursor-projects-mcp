import { describe, expect, it } from 'vitest';
import { SseParser } from '../src/sse.js';

describe('SseParser', () => {
  it('parses events split across chunks', () => {
    const p = new SseParser();
    expect(p.push('event: status\ndata: {"status":"RUN')).toEqual([]);
    expect(p.push('NING"}\n\nid: e1\nevent: assistant\ndata: {"text":"hi"}\n\n')).toEqual([
      { event: 'status', data: '{"status":"RUNNING"}' },
      { id: 'e1', event: 'assistant', data: '{"text":"hi"}' },
    ]);
  });

  it('handles CRLF, comments and multi-line data', () => {
    const p = new SseParser();
    expect(p.push(': keepalive\r\nevent: assistant\r\ndata: line1\r\ndata: line2\r\n\r\n')).toEqual([
      { event: 'assistant', data: 'line1\nline2' },
    ]);
  });

  it('defaults the event name to message', () => {
    expect(new SseParser().push('data: x\n\n')).toEqual([{ event: 'message', data: 'x' }]);
  });
});

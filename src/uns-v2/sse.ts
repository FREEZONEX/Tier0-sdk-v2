/**
 * Minimal `text/event-stream` parser (WHATWG server-sent events). Unlike
 * EventSource it also dispatches a named event without data lines, and
 * reports comment lines, so a keep-alive in either form is visible.
 */

export interface ServerSentEvent {
  /** `message` when the server names no event. */
  event: string;
  data: string;
  /** Last `id:` seen on the stream so far, as EventSource keeps it. */
  id?: string;
}

/** A line longer than this is not an event stream (e.g. a proxy page without newlines). */
export const SSE_MAX_LINE_BYTES = 1 << 20;

export class ServerSentEventsError extends Error {}

/**
 * Yields each dispatched event and each comment line, plus `{ id }` for a frame
 * that only moves the position; `retry:` is ignored. Throws
 * ServerSentEventsError on an oversized line.
 */
export async function* parseServerSentEvents(
  stream: ReadableStream<Uint8Array>,
  { signal, maxEventCharacters }: { signal?: AbortSignal; maxEventCharacters?: number } = {},
): AsyncGenerator<ServerSentEvent | { comment: string } | { id: string }> {
  const reader = stream.getReader();
  const cancel = () => reader.cancel().catch(() => undefined);
  const abort = () => { void cancel(); };
  signal?.addEventListener('abort', abort, { once: true });
  const decoder = new TextDecoder();
  const lineLimit = maxEventCharacters ?? SSE_MAX_LINE_BYTES;
  let buffer = '';
  let event = '';
  let data: string[] = [];
  let dataSize = 0;
  let id: string | undefined;
  let moved = false;
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (signal?.aborted) return;
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      // A trailing "\r" may be the first half of "\r\n": keep it for the next chunk.
      const lines = buffer.split(/\r\n|\n|\r(?!$)/);
      buffer = done ? '' : (lines.pop() ?? '');
      // UTF-16 length bounds the UTF-8 size from below; good enough to stop runaway input.
      if (buffer.length > lineLimit) throw new ServerSentEventsError('Server-sent event line too long.');
      for (const line of lines) {
        if (signal?.aborted) return;
        if (maxEventCharacters !== undefined && line.length > lineLimit) {
          throw new ServerSentEventsError('Server-sent event line too long.');
        }
        if (line === '') {
          if (data.length > 0 || event) yield { event: event || 'message', data: data.join('\n'), ...(id === undefined ? {} : { id }) };
          else if (moved && id !== undefined) yield { id };
          moved = false;
          event = '';
          data = [];
          dataSize = 0;
          continue;
        }
        if (line.startsWith(':')) {
          yield { comment: line.slice(1).trimStart() };
          continue;
        }
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const raw = colon < 0 ? '' : line.slice(colon + 1);
        const text = raw.startsWith(' ') ? raw.slice(1) : raw;
        if (field === 'event') event = text;
        else if (field === 'data') {
          if (maxEventCharacters !== undefined) {
            dataSize += text.length + (data.length ? 1 : 0);
            if (dataSize > maxEventCharacters) throw new ServerSentEventsError('Server-sent event data too long.');
          }
          data.push(text);
        } else if (field === 'id' && !text.includes('\u0000')) {
          id = text;
          moved = true;
        }
      }
      if (done) return;
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    await cancel();
    reader.releaseLock();
  }
}

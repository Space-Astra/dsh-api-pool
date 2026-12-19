/**
 * Minimal SSE reader over an async iterable of byte chunks. Yields
 * `{ event, data }` for each dispatched event; multiple data lines join with '\n'.
 */
export async function* readSse(stream) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const parseBlock = (block) => {
    let event = '';
    const data = [];
    for (const rawLine of block.split(/\r\n|\n|\r/u)) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      const colon = rawLine.indexOf(':');
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
      let value = colon === -1 ? '' : rawLine.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    return data.length > 0 ? { event, data: data.join('\n') } : undefined;
  };
  for await (const chunk of stream) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let match;
    while ((match = /\r\n\r\n|\n\n|\r\r/u.exec(buffer))) {
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const parsed = parseBlock(block);
      if (parsed) yield parsed;
    }
  }
  buffer += decoder.decode();
  const tail = parseBlock(buffer);
  if (tail) yield tail;
}

export function sseFrame(data, event) {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`;
}

/** Splits a byte-chunked NDJSON stream into parsed objects. Pure so it can be unit-tested. */
export function createLineParser<T>(onLine: (value: T) => void) {
  let buffer = '';
  const flush = (line: string) => {
    const trimmed = line.trim();
    if (trimmed) onLine(JSON.parse(trimmed) as T);
  };
  return {
    push(text: string) {
      buffer += text;
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        flush(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
      }
    },
    end() {
      flush(buffer);
      buffer = '';
    },
  };
}

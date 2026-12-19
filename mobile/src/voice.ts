/** Strip markdown so text-to-speech doesn't read symbols aloud. */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>]+/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/°C/g, ' derajat Celsius')
    .replace(/\s?µS\/cm/g, ' mikrosiemens per sentimeter')
    .replace(/\s?%RH/g, ' persen kelembapan')
    .replace(/(\d)\s?ppm/g, '$1 ppm')
    .replace(/\s+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** Split long text on sentence/line boundaries so each chunk fits the platform TTS limit. */
export function chunkForSpeech(text: string, max = 3000): string[] {
  const parts = text.split(/(?<=[.!?\n])\s+/);
  const chunks: string[] = [];
  let cur = '';
  for (const p of parts) {
    if (p.length > max) {
      if (cur) chunks.push(cur);
      for (let i = 0; i < p.length; i += max) chunks.push(p.slice(i, i + max));
      cur = '';
    } else if ((cur + ' ' + p).trim().length > max) {
      chunks.push(cur);
      cur = p;
    } else {
      cur = (cur ? cur + ' ' : '') + p;
    }
  }
  if (cur.trim()) chunks.push(cur);
  return chunks.filter((c) => c.trim().length > 0);
}

/**
 * For speaking a streaming answer: returns the complete sentences at the start of `buffer` and the unfinished rest.
 * A boundary is . ! ? : or a newline followed by whitespace, so decimals like "7.15" are never split.
 * With `final`, everything is ready.
 */
export function takeSpeakable(buffer: string, final = false): { ready: string; rest: string } {
  if (final) return { ready: buffer, rest: '' };
  const re = /[.!?:](?=\s)|\n/g;
  let cut = -1;
  for (let m = re.exec(buffer); m; m = re.exec(buffer)) cut = m.index + 1;
  // Wait for a reasonably sized piece so the voice doesn't stutter on short headings.
  if (cut < 0 || cut < 40) return { ready: '', rest: buffer };
  return { ready: buffer.slice(0, cut), rest: buffer.slice(cut) };
}

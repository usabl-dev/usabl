import type { Readable } from 'node:stream';

export async function readStdin(input: Readable = process.stdin): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of input.setEncoding('utf8')) {
    chunks.push(chunk);
  }
  return chunks.join('');
}

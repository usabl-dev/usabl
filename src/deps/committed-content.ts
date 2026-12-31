/**
 * The forms a checkout can give a committed file on disk: other line endings, and the content a git LFS
 * pointer names. Each one follows from the committed bytes alone.
 */

const CRLF = Buffer.from([0x0d, 0x0a]);

/** The bytes with each CRLF as LF. */
export function crlfToLf(bytes: Buffer): Buffer {
  let at = bytes.indexOf(CRLF);
  if (at < 0) {
    return bytes;
  }
  const out = Buffer.allocUnsafe(bytes.length);
  let length = 0;
  let from = 0;
  while (at >= 0) {
    length += bytes.copy(out, length, from, at);
    from = at + 1;
    at = bytes.indexOf(CRLF, from);
  }
  length += bytes.copy(out, length, from);
  return out.subarray(0, length);
}

// An LFS pointer, exactly: the version line, the sha256 of the content, its size, and nothing else.
const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (0|[1-9][0-9]*)\n$/u;

/** The content an LFS pointer names, or null when the committed text is not a pointer. */
export function lfsPointer(committed: string): { sha256: string; size: string } | null {
  const [, sha256, size] = LFS_POINTER.exec(committed) ?? [];
  return sha256 === undefined || size === undefined ? null : { sha256, size };
}

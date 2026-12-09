import { KeychainError } from "./errors.js";

/**
 * `security -i` reads one line per command and truncates lines above ~4 KB (an item written with 3,000 bytes
 * came back truncated). cca's own items are therefore split into pieces that fit on that line: the main item
 * and the parts `<service>-part-1`, `-part-2`... Pieces respect character boundaries.
 */
export const MAX_CHUNK_BYTES = 1800;
export const PART_SUFFIX = "-part-";
export const MAX_PARTS = 64;
export const MAX_SECRET_BYTES = MAX_CHUNK_BYTES * MAX_PARTS;

export function partName(service: string, index: number): string {
  return index === 0 ? service : `${service}${PART_SUFFIX}${index}`;
}

export function splitSecret(secret: string): string[] {
  if (Buffer.byteLength(secret, "utf8") > MAX_SECRET_BYTES) {
    throw new KeychainError("secret larger than the vault supports");
  }
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const character of secret) {
    const size = Buffer.byteLength(character, "utf8");
    if (currentBytes + size > MAX_CHUNK_BYTES) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    current += character;
    currentBytes += size;
  }
  chunks.push(current);
  return chunks;
}

export function joinChunks(chunks: readonly string[]): string {
  return chunks.join("");
}

import { KeychainError } from "./errors.js";

/**
 * O `security -i` lê uma linha por comando e corta linhas acima de ~4 KB (observado em 08/12/2026: um item
 * gravado com 3 000 bytes voltou truncado). Os itens do próprio cca são partidos em pedaços que cabem nessa linha:
 * o principal e as partes `<serviço>-part-1`, `-part-2`... Os pedaços respeitam fronteira de caractere.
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
    throw new KeychainError("segredo maior que o suportado pelo cofre");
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

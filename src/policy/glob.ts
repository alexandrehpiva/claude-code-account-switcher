/**
 * Glob de caminho sem regex: `*` e `?` dentro de um segmento, `**` casa zero ou mais segmentos.
 * Compara sem diferenciar maiúsculas (macOS) e trata `pasta/**` como a própria pasta e tudo abaixo dela.
 */
export function matchesPathGlob(glob: string, path: string): boolean {
  const patternSegments = splitSegments(glob.toLowerCase());
  const pathSegments = splitSegments(path.toLowerCase());
  return matchSegments(patternSegments, 0, pathSegments, 0);
}

function splitSegments(value: string): string[] {
  return value.split("/").filter((segment) => segment !== "");
}

function matchSegments(pattern: readonly string[], p: number, path: readonly string[], s: number): boolean {
  if (p === pattern.length) return s === path.length;
  const current = pattern[p];
  if (current === "**") {
    for (let skip = s; skip <= path.length; skip += 1) {
      if (matchSegments(pattern, p + 1, path, skip)) return true;
    }
    return false;
  }
  const segment = path[s];
  if (current === undefined || segment === undefined) return false;
  return matchWildcard(current, segment) && matchSegments(pattern, p + 1, path, s + 1);
}

/** `*` = qualquer sequência (inclusive vazia), `?` = um caractere. Retrocesso iterativo, sem regex. */
function matchWildcard(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starIndex = -1;
  let resumeText = 0;
  while (t < text.length) {
    const patternChar = pattern[p];
    if (patternChar === "*") {
      starIndex = p;
      resumeText = t;
      p += 1;
    } else if (patternChar !== undefined && (patternChar === "?" || patternChar === text[t])) {
      p += 1;
      t += 1;
    } else if (starIndex >= 0) {
      p = starIndex + 1;
      resumeText += 1;
      t = resumeText;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p += 1;
  return p === pattern.length;
}

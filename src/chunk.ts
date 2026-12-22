export const DEFAULT_CHUNK_CHARS = 2000;

export interface TextChunk {
  index: number;
  text: string;
}

const HEADING_PATTERN = /^#{1,6} /;
const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})/;
// Cuts prefer the last of these in the second half of a window, so a JSON
// one-liner is cut between elements. A line end always wins over the others,
// so a log or a listing is paged line by line.
const SPLIT_SEPARATORS = [",", "}", "]", ")", ";", " ", "\t", "\n"];

export function chunkText(text: string, maxChars: number = DEFAULT_CHUNK_CHARS): TextChunk[] {
  if (typeof text !== "string" || text.trim() === "") {
    return [];
  }
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : DEFAULT_CHUNK_CHARS;
  const parts: string[] = [];
  for (const section of splitSections(text)) {
    parts.push(...splitOversized(section, limit));
  }
  return parts.map((part, index) => ({ index, text: part }));
}

/**
 * Cut `text` into pieces of at most `maxChars` UTF-16 code units without
 * losing a character: `pieces.join("") === text`. A cut never sits between
 * the two halves of a surrogate pair, and prefers a separator in the second
 * half of the window so tokens are broken as little as possible.
 */
export function hardSplit(text: string, maxChars: number): string[] {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_CHUNK_CHARS;
  if (text === "") {
    return [];
  }
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = start + limit >= text.length ? text.length : preferredCut(text, start, start + limit, limit);
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

function preferredCut(text: string, start: number, end: number, limit: number): number {
  const lowest = start + Math.max(1, Math.floor(limit / 2));
  // Search inside the window only. A backward search from `end` over the whole
  // prefix finds nothing in separator-free text and makes the split quadratic.
  const window = text.slice(lowest, end);
  let lineEnd = -1;
  let separatorAt = -1;
  for (const separator of SPLIT_SEPARATORS) {
    const at = window.lastIndexOf(separator);
    if (separator === "\n") {
      lineEnd = at;
    } else if (at > separatorAt) {
      separatorAt = at;
    }
  }
  const chosen = lineEnd !== -1 ? lineEnd : separatorAt;
  let cut = chosen === -1 ? end : lowest + chosen + 1;
  if (isHighSurrogate(text.charCodeAt(cut - 1))) {
    cut -= 1;
  }
  return cut > start ? cut : Math.min(start + 2, end);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

interface FenceState {
  marker: string;
}

interface Line {
  text: string;
  fenced: boolean;
}

function isCloser(fence: FenceState, line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.marker.length) {
    return false;
  }
  for (const char of trimmed) {
    if (char !== fence.marker[0]) {
      return false;
    }
  }
  return true;
}

// Pair fences first so an unterminated opener stays plain text and cannot
// swallow every later heading, and a heading-looking line inside an open fence
// is never mistaken for a closer.
function markFencedLines(rawLines: string[]): Line[] {
  const lines: Line[] = rawLines.map((text) => ({ text, fenced: false }));
  let i = 0;
  while (i < lines.length) {
    const match = FENCE_OPEN_PATTERN.exec(lines[i].text);
    if (!match) {
      i += 1;
      continue;
    }
    const fence: FenceState = { marker: match[1] };
    let closer = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (isCloser(fence, lines[j].text)) {
        closer = j;
        break;
      }
    }
    if (closer === -1) {
      i += 1;
      continue;
    }
    for (let k = i; k <= closer; k += 1) {
      lines[k].fenced = true;
    }
    i = closer + 1;
  }
  return lines;
}

function splitSections(text: string): string[] {
  const sections: string[] = [];
  let current: Line[] = [];

  for (const line of markFencedLines(text.split(/\r?\n/))) {
    if (!line.fenced && HEADING_PATTERN.test(line.text) && hasContent(current)) {
      sections.push(joinBlock(current.map((entry) => entry.text)));
      current = [line];
      continue;
    }
    current.push(line);
  }
  if (hasContent(current)) {
    sections.push(joinBlock(current.map((entry) => entry.text)));
  }
  return sections.filter((section) => section.trim() !== "");
}

function splitOversized(section: string, maxChars: number): string[] {
  if (section.length <= maxChars) {
    return [section];
  }
  const blocks = splitBlocks(section);
  // A block with no blank lines (a JSON array, a long log) is cut into pieces
  // of its own, so every chunk can be paged through with pi_ctx_get.
  const pieces = blocks.flatMap((block) => hardSplit(block, maxChars));
  const parts: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (current === "") {
      current = piece;
      continue;
    }
    if (current.length + piece.length + 2 <= maxChars) {
      current = `${current}\n\n${piece}`;
      continue;
    }
    parts.push(current);
    current = piece;
  }
  if (current !== "") {
    parts.push(current);
  }
  return parts;
}

function splitBlocks(section: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];

  const flush = (): void => {
    if (current.some((text) => text.trim() !== "")) {
      blocks.push(joinBlock(current));
    }
    current = [];
  };

  for (const line of markFencedLines(section.split(/\r?\n/))) {
    if (!line.fenced && line.text.trim() === "") {
      flush();
      continue;
    }
    current.push(line.text);
  }
  flush();
  return blocks;
}

function hasContent(lines: Line[]): boolean {
  return lines.some((line) => line.text.trim() !== "");
}

function joinBlock(lines: string[]): string {
  return lines.join("\n").replace(/^\n+/, "").trimEnd();
}

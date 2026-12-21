export const DEFAULT_CHUNK_CHARS = 2000;

export interface TextChunk {
  index: number;
  text: string;
}

const HEADING_PATTERN = /^#{1,6} /;
const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})/;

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
  if (blocks.length <= 1) {
    return [section];
  }
  const parts: string[] = [];
  let current = "";
  for (const block of blocks) {
    if (current === "") {
      current = block;
      continue;
    }
    if (current.length + block.length + 2 <= maxChars) {
      current = `${current}\n\n${block}`;
      continue;
    }
    parts.push(current);
    current = block;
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

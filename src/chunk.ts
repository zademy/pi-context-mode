export const DEFAULT_CHUNK_CHARS = 2000;

export interface TextChunk {
  index: number;
  text: string;
}

const HEADING_PATTERN = /^#{1,6} /;
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;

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

function openOrCloseFence(fence: FenceState | null, line: string): FenceState | null {
  const match = FENCE_PATTERN.exec(line);
  if (!match) {
    return fence;
  }
  const marker = match[1];
  if (fence === null) {
    return { marker };
  }
  if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length) {
    return null;
  }
  return fence;
}

function splitSections(text: string): string[] {
  const sections: string[] = [];
  let current: string[] = [];
  let fence: FenceState | null = null;

  for (const line of text.split(/\r?\n/)) {
    const nextFence = openOrCloseFence(fence, line);
    if (fence === null && nextFence === null && HEADING_PATTERN.test(line) && hasContent(current)) {
      sections.push(joinBlock(current));
      current = [line];
      continue;
    }
    current.push(line);
    fence = nextFence;
  }
  if (hasContent(current)) {
    sections.push(joinBlock(current));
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
  let fence: FenceState | null = null;

  const flush = (): void => {
    if (hasContent(current)) {
      blocks.push(joinBlock(current));
    }
    current = [];
  };

  for (const line of section.split(/\r?\n/)) {
    const nextFence = openOrCloseFence(fence, line);
    if (fence === null && line.trim() === "") {
      flush();
      continue;
    }
    current.push(line);
    fence = nextFence;
  }
  flush();
  return blocks;
}

function hasContent(lines: string[]): boolean {
  return lines.some((line) => line.trim() !== "");
}

function joinBlock(lines: string[]): string {
  return lines.join("\n").replace(/^\n+/, "").trimEnd();
}

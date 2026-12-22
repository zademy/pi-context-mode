import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";

export const COEXIST_SUFFIX = "[coexist]";
export const COEXIST_SECTION_KEY = "other-ext";
export const COEXIST_SECTION_MARKER = "OTHER_EXT_SECTION_ALIVE";

interface TextBlockLike {
  type?: string;
  text?: string;
}

interface ToolResultEventLike {
  content?: TextBlockLike[];
}

interface BeforeAgentStartEventLike {
  systemPromptOptions?: {
    sections?: Record<string, string>;
  };
}

/**
 * Dummy extension used by scripts/live-check.sh to prove pi-context-mode
 * coexists with another extension: it appends `[coexist]` to every text
 * tool result and adds its own system prompt section.
 */
export default function coexistExtension(pi: ExtensionAPI): void {
  pi.on("tool_result", async (event) => {
    const content = (event as unknown as ToolResultEventLike).content;
    if (!Array.isArray(content)) {
      return undefined;
    }
    let changed = false;
    const patched = content.map((block) => {
      if (!block || block.type !== "text" || typeof block.text !== "string") {
        return block;
      }
      changed = true;
      return { ...block, text: `${block.text} ${COEXIST_SUFFIX}` };
    });
    return changed ? { content: patched as ToolResultEvent["content"] } : undefined;
  });

  pi.on("before_agent_start", async (event) => {
    const options = (event as unknown as BeforeAgentStartEventLike).systemPromptOptions;
    if (!options) {
      return undefined;
    }
    if (!options.sections || typeof options.sections !== "object") {
      options.sections = {};
    }
    options.sections[COEXIST_SECTION_KEY] = `coexist section marker ${COEXIST_SECTION_MARKER}`;
    return undefined;
  });
}

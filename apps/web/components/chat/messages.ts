// From the AI SDK's messages to what the shared chat views draw. An AI SDK
// message is a list of parts (text, tool calls); the shared MessageRow takes
// one ChatMessage with Markdown and the tool steps that are still running.
// Finished tool calls are not part of ChatMessage: their tables and figures
// are this app's own views (tool-views.tsx), drawn beside the row.

import { getToolName, isToolUIPart, type UIMessage } from "ai";
import type { ChatMessage, ChatToolStep } from "@optipeople/ui/chat";
import type { ToolResult } from "@/lib/tools/types";

/** What a message carries beside its parts: when it was written (epoch ms). */
export interface MessageMeta {
  createdAt?: number;
}

/** A tool call that has ended: with a result to draw, or failed. */
export type ToolOutcome =
  | { id: string; name: string; state: "done"; result: ToolResult | undefined }
  | { id: string; name: string; state: "failed" };

export interface ChatRow {
  message: ChatMessage;
  /** Ended tool calls of the message, in the order the model made them. */
  outcomes: ToolOutcome[];
}

export interface RowOptions {
  /** The text of a running step, by tool name. */
  toolLabel: (name: string) => string;
  /** When each running tool call was first seen, by tool call id (epoch ms). */
  startedAt: Readonly<Record<string, number>>;
  /** Start time for a running call that is not in `startedAt`. */
  fallbackStart: number;
}

export function toChatRow(message: UIMessage, options: RowOptions): ChatRow {
  const texts: string[] = [];
  const toolSteps: ChatToolStep[] = [];
  const outcomes: ToolOutcome[] = [];

  for (const part of message.parts) {
    if (part.type === "text") {
      if (part.text.trim()) texts.push(part.text);
      continue;
    }
    if (!isToolUIPart(part)) continue;
    const name = getToolName(part);
    const id = part.toolCallId;
    if (part.state === "output-available") {
      outcomes.push({ id, name, state: "done", result: part.output as ToolResult | undefined });
    } else if (part.state === "output-error" || part.state === "output-denied") {
      outcomes.push({ id, name, state: "failed" });
    } else {
      toolSteps.push({
        id,
        name,
        label: `${options.toolLabel(name)}…`,
        startedAt: options.startedAt[id] ?? options.fallbackStart,
      });
    }
  }

  const role = message.role === "user" ? "user" : "assistant";
  // Set by the server for stored and streamed messages, and by the chat for
  // a question on its way (MessageMeta).
  const createdAt = (message.metadata as MessageMeta | undefined)?.createdAt;
  return {
    message: {
      id: message.id,
      role,
      createdAt: typeof createdAt === "number" ? createdAt : undefined,
      // The user's text is shown as written. The answer is Markdown, so its
      // text parts (before and after a tool call) become separate paragraphs.
      content: role === "user" ? texts.join("") : texts.join("\n\n"),
      toolSteps,
    },
    outcomes,
  };
}

/**
 * Changes whenever the conversation grows, also for each piece of a streamed
 * answer. ChatLayout follows the bottom when it does.
 */
export function growthKey(rows: ChatRow[]): string {
  const last = rows[rows.length - 1];
  if (!last) return "0";
  return `${rows.length}:${last.message.content.length}:${last.message.toolSteps?.length ?? 0}:${last.outcomes.length}`;
}

/** The portal page a tool result points to, as a link under its views. */
export interface ToolLink {
  href: string;
  label: string;
}

// The page's name by its path, longest first. A path not named here gets "Åbn side".
const PAGE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["/indstillinger/batchregler", "Åbn Batchregler"],
  ["/indstillinger/tider", "Åbn Normaltider"],
  ["/indstillinger", "Åbn Indstillinger"],
  ["/ugeplan", "Åbn i Ugeplan"],
  ["/ordrer", "Åbn Ordrer"],
  ["/stationer", "Åbn Stationer"],
  ["/buffer", "Åbn Buffer"],
  ["/periode", "Åbn Periode"],
  ["/kapacitet", "Åbn Kapacitet"],
  ["/ledelse", "Åbn Ledelse"],
];

/**
 * The link for a tool result's `href`, or null when there is none. Only paths
 * on this site ("/…"): anything else, also "//host" and "/\host", is dropped.
 */
export function toolLink(href: unknown): ToolLink | null {
  if (typeof href !== "string" || !href.startsWith("/") || href.startsWith("//") || href.startsWith("/\\")) {
    return null;
  }
  const path = href.split(/[?#]/, 1)[0] ?? "/";
  if (path === "/") return { href, label: "Åbn Overblik" };
  const order = /^\/ordre\/([^/]+)$/.exec(path);
  if (order) return { href, label: `Åbn ordre ${decoded(order[1])}` };
  const station = /^\/stationer\/([^/]+)$/.exec(path);
  if (station) return { href, label: `Åbn station ${decoded(station[1])}` };
  const named = PAGE_LABELS.find(([p]) => path === p || path.startsWith(`${p}/`));
  return { href, label: named?.[1] ?? "Åbn side" };
}

function decoded(segment: string | undefined): string {
  try {
    return decodeURIComponent(segment ?? "");
  } catch {
    return segment ?? "";
  }
}

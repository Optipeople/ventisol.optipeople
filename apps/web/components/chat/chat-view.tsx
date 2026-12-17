"use client";

// One conversation, drawn with the shared chat views of @optipeople/ui/chat:
// ChatLayout (sidebar, scrolling column, pinned footer), MessageRow,
// SuggestionChips and ChatComposer. This file keeps what is the app's own:
// sending and streaming with the AI SDK, and mapping its messages to the
// shared ChatMessage (messages.ts). History lives on the server: the client
// sends only its new message with the conversation id
// (app/api/chat/handler.ts).
//
// The same view is the chat page and, with `dock`, the small chat on every
// other page (chat-dock.tsx): no sidebar, tighter text, and each question
// carries the page it was asked from.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { buttonClasses, CircleInfoIcon, cn } from "@optipeople/ui";
import { Notice } from "@optipeople/ui/blocks";
import {
  ChatComposer,
  ChatLayout,
  MessageRow,
  OutageCard,
  speakableText,
  SuggestionChips,
  WorkingRow,
  type ChatLayoutHandle,
} from "@optipeople/ui/chat";
import { useChatSidebar } from "./chat-shell";
import { growthKey, toChatRow, type ChatRow, type MessageMeta } from "./messages";
import { suggestions } from "@/lib/tools/suggestions";
import { ToolFailedLine, ToolResultCard, toolLabel } from "./tool-views";

/** The longest question the server takes (MAX_TEXT in app/api/chat/handler.ts). */
const MAX_QUESTION = 4000;

/** Closer to the bottom than this counts as parked there: the view follows new text. */
const PINNED_PX = 40;
/** Room left above an answer's first line when following stops at it. */
const ANSWER_TOP_GAP_PX = 16;

const newId = () => crypto.randomUUID();

/** The server's own message when it refused (429, 503), else a general one. */
function errorText(error: Error): string {
  try {
    const parsed = JSON.parse(error.message) as { error?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
  } catch {
    // Not JSON: a network or stream error.
  }
  return "Svaret kunne ikke hentes. Prøv igen om lidt.";
}

/** The page a question is asked from, for the server (PageContext in app/api/chat/handler.ts). */
function currentPage(): { path: string; title: string } {
  return {
    path: `${window.location.pathname}${window.location.search}`.slice(0, 300),
    // The root layout's title template puts the app's name first.
    title: document.title.replace(/^Ventisol:\s*/, "").slice(0, 200),
  };
}

/** Shown in an empty conversation, above the starter questions. */
function Intro({ dock }: { dock: boolean }) {
  return (
    <div className="flex flex-col gap-3 sm:gap-4">
      <p
        className={cn(
          "msg-in max-w-2xl text-[18px] leading-[1.5] tracking-[-0.005em] text-[var(--color-foreground)]",
          !dock && "sm:text-[22px] sm:leading-[1.55]"
        )}
      >
        {dock
          ? "Spørg om det du ser på siden, eller om ordrer, stationer, ventetid og nøgletal."
          : "Spørg om ordrer, stationer, ventetid og nøgletal i produktionen."}
      </p>
      <p
        role="note"
        className={cn(
          "msg-in flex max-w-2xl items-start gap-2.5 text-[16px] leading-[1.5] text-[var(--color-foreground)]/80",
          !dock && "sm:text-[17px]"
        )}
      >
        <CircleInfoIcon size={18} className="mt-1 shrink-0 text-[var(--color-foreground)]/70" />
        <span>
          <span className="font-semibold text-[var(--color-foreground)]">Jeg kan tage fejl.</span> Svarene bygger kun på
          portalens egne data. Tjek tallene i portalen, før du handler på dem.
        </span>
      </p>
    </div>
  );
}

/**
 * One answer: the tables and figures of its finished tool calls, then the
 * shared row with the text (or the running steps while there is no text).
 */
function AnswerRow({
  row,
  streaming,
  onAsk,
  onRegenerate,
}: {
  row: ChatRow;
  streaming: boolean;
  onAsk: ((question: string) => void) | undefined;
  /** Set on the last answer: asks its question again. */
  onRegenerate: (() => void) | undefined;
}) {
  const hasRow = streaming || row.message.content !== "";
  if (!hasRow && row.outcomes.length === 0) return null;
  return (
    <div data-answer className="flex flex-col gap-4">
      {row.outcomes.map((o) =>
        o.state === "done" ? (
          <ToolResultCard key={o.id} name={o.name} result={o.result} />
        ) : (
          <ToolFailedLine key={o.id} name={o.name} />
        )
      )}
      {hasRow && (
        <MessageRow message={row.message} isStreaming={streaming} onAsk={onAsk} onRegenerate={onRegenerate} />
      )}
    </div>
  );
}

export function ChatView({
  conversationId,
  initialMessages,
  configured,
  isNew,
  exampleOrderNo,
  sidebar,
  dock = false,
  onAsked,
  onReady,
}: {
  conversationId: string;
  initialMessages: UIMessage[];
  /** False: no Anthropic API key on the server. The page says so and the field is off. */
  configured: boolean;
  /** The conversation does not exist yet: the URL gets its id after the first question. */
  isNew: boolean;
  /** An order in progress for the first suggestion; null: none. */
  exampleOrderNo: number | null;
  /** The conversation list, left of the chat. */
  sidebar?: ReactNode;
  /** The small chat on every page: it sends the page along, and leaves the URL and the page alone. */
  dock?: boolean;
  /** A question was sent. */
  onAsked?: () => void;
  /** The view is on the page, with its question field. */
  onReady?: (field: HTMLTextAreaElement | null) => void;
}) {
  const router = useRouter();
  const [input, setInput] = useState("");
  const layout = useRef<ChatLayoutHandle>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // The AI SDK's parts carry no times, so the timer of a running tool step
  // counts from when its call arrived here. Until the call has arrived in
  // full, it counts from when the question was sent.
  const [startedAt, setStartedAt] = useState<Record<string, number>>({});
  const [sentAt, setSentAt] = useState(() => Date.now());

  const { messages, sendMessage, regenerate, status, stop, error, clearError } = useChat({
    id: conversationId,
    messages: initialMessages,
    generateId: newId,
    transport: new DefaultChatTransport({
      api: "/api/chat",
      // A new answer to the last question ("Prøv igen" and the regenerate
      // button): the question is sent again with its id, and the server
      // drops what followed it.
      prepareSendMessagesRequest: ({ id, messages: all, trigger }) => ({
        body: {
          id,
          message: all[all.length - 1],
          ...(trigger === "regenerate-message" ? { regenerate: true } : dock ? { page: currentPage() } : {}),
        },
      }),
    }),
    onToolCall: ({ toolCall }) => {
      const at = Date.now();
      setStartedAt((known) => (toolCall.toolCallId in known ? known : { ...known, [toolCall.toolCallId]: at }));
    },
    // The list on the left shows the new conversation and its title. The
    // dock has no list, and the page under it is not the chat's to reload.
    onFinish: () => {
      if (!dock) router.refresh();
    },
  });

  const ready = useRef(onReady);
  useEffect(() => {
    ready.current?.(field.current);
  }, []);

  const busy = status === "submitted" || status === "streaming";
  const rows = useMemo(
    () => messages.map((m) => toChatRow(m, { toolLabel, startedAt, fallbackStart: sentAt })),
    [messages, startedAt, sentAt]
  );
  const last = rows[rows.length - 1];
  const lastIsAnswer = last?.message.role === "assistant";

  // Scrolling. ChatLayout's own following (scrollKey) is not used: it counts
  // 120px from the bottom as "at the bottom" and only learns where the reader
  // is when they scroll, so the finished answer pulled a reader back down to
  // its end. Here the view follows new text only while the reader is parked
  // at the bottom, and stops for good once the new answer's first line
  // reaches the top, so the answer is read from its start. Scrolling up stops
  // it; scrolling back to the bottom or asking again starts it.
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  /** Stop at the start of the new answer. Off when the reader went back down to follow on. */
  const stopAtAnswer = useRef(false);
  useEffect(() => {
    const scroller = content.current?.closest<HTMLElement>(".scroll-area");
    if (!scroller) return;
    const onScroll = () => {
      const pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= PINNED_PX;
      if (pinned && !following.current) stopAtAnswer.current = false;
      following.current = pinned;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, []);

  const growth = growthKey(rows);
  useLayoutEffect(() => {
    const scroller = content.current?.closest<HTMLElement>(".scroll-area");
    if (!scroller || !following.current) return;
    let target = scroller.scrollHeight - scroller.clientHeight;
    const answers = content.current?.querySelectorAll<HTMLElement>("[data-answer]");
    const answer = answers?.[answers.length - 1];
    if (stopAtAnswer.current && lastIsAnswer && answer) {
      const answerTop =
        scroller.scrollTop +
        answer.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top -
        ANSWER_TOP_GAP_PX;
      if (target >= answerTop) {
        target = answerTop;
        following.current = false;
      }
    }
    // Only ever down: following never takes the reader back up.
    if (target > scroller.scrollTop + 1) scroller.scrollTop = target;
  }, [growth, status, error, lastIsAnswer]);

  /** A new question: show it, and follow its answer until the answer's start reaches the top. */
  function followNewAnswer() {
    following.current = true;
    stopAtAnswer.current = true;
    layout.current?.scrollToBottom("auto");
  }

  // The composer is locked while an answer streams, which drops the focus.
  // Give it back when the answer is done, unless the user went elsewhere.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy && (!document.activeElement || document.activeElement === document.body)) {
      field.current?.focus();
    }
    wasBusy.current = busy;
  }, [busy]);

  function ask(text: string) {
    const question = text.trim();
    if (!question || busy || !configured) return;
    clearError();
    setInput("");
    followNewAnswer();
    if (!dock && isNew && messages.length === 0) {
      window.history.replaceState(null, "", `/chat?samtale=${conversationId}`);
    }
    const now = Date.now();
    setSentAt(now);
    onAsked?.();
    void sendMessage({ text: question, metadata: { createdAt: now } satisfies MessageMeta });
  }

  // A suggestion is not sent: it goes into the field to be edited first. The
  // order number in it is selected, so typing replaces it; with none, the
  // cursor goes to the end. The selection waits for the field to hold the text.
  const pendingSelection = useRef<[number, number] | null>(null);
  function suggest(text: string) {
    const value = text.slice(0, MAX_QUESTION);
    const number = /\d+/.exec(value);
    pendingSelection.current = number ? [number.index, number.index + number[0].length] : [value.length, value.length];
    setInput(value);
  }
  useEffect(() => {
    const selection = pendingSelection.current;
    const el = field.current;
    if (!selection || !el) return;
    pendingSelection.current = null;
    el.focus();
    el.setSelectionRange(selection[0], selection[1]);
  }, [input]);

  /** Asks the last question again: after an error, or for another answer. */
  function askAgain() {
    if (busy || !configured) return;
    clearError();
    followNewAnswer();
    setSentAt(Date.now());
    onAsked?.();
    void regenerate();
  }

  const { open: sidebarOpen } = useChatSidebar();
  const footer = (
    <>
      {!configured && (
        <Notice tone="warning" className="mb-4">
          AI er ikke konfigureret på denne server, så chatten kan ikke svare. Sæt ANTHROPIC_API_KEY på serveren. Tidligere
          samtaler kan stadig læses.
        </Notice>
      )}
      {rows.length === 0 && (
        <SuggestionChips
          questions={dock ? suggestions(exampleOrderNo).slice(0, 3) : suggestions(exampleOrderNo)}
          onAsk={suggest}
          disabled={!configured}
          className={cn(dock && "sm:mb-6")}
        />
      )}
      {/* The sidebar has "Ny samtale" too: this one shows only while that one is folded away.
          The dock has its own in its header. */}
      {rows.length > 0 && !dock && (
        <div className={cn("msg-in mb-4 flex flex-wrap items-end gap-2 sm:mb-5", sidebarOpen !== false && "sm:hidden")}>
          <Link
            href="/chat"
            className={buttonClasses({
              variant: "secondary",
              size: "sm",
              className: "tap-target ml-auto leading-[16px] sm:text-[14px]",
            })}
          >
            Ny samtale
          </Link>
        </div>
      )}
      <ChatComposer
        value={input}
        onChange={(value) => setInput(value.slice(0, MAX_QUESTION))}
        onSubmit={() => ask(input)}
        onStop={() => void stop()}
        streaming={busy}
        disabled={!configured}
        placeholder={configured ? undefined : "AI er ikke konfigureret"}
        textareaRef={field}
      />
    </>
  );

  return (
    <ChatLayout
      ref={layout}
      sidebar={sidebar}
      footer={footer}
      showJumpToLatest={rows.length > 0}
      // The root layout already draws the stripe under every page.
      brandStripe={false}
    >
      <div ref={content}>
        {rows.length === 0 ? (
          <Intro dock={dock} />
        ) : (
          <div className="flex flex-col gap-6 sm:gap-8">
            {rows.map((row, i) => {
              if (row.message.role === "user") return <MessageRow key={row.message.id} message={row.message} />;
              const isLast = i === rows.length - 1;
              return (
                <AnswerRow
                  key={row.message.id}
                  row={row}
                  streaming={busy && isLast}
                  onAsk={!busy && isLast ? ask : undefined}
                  onRegenerate={!busy && isLast && !error && configured ? askAgain : undefined}
                />
              );
            })}
            {/* Sent, and nothing has come back yet. */}
            {status === "submitted" && !lastIsAnswer && <WorkingRow />}
            {error && (
              <OutageCard
                info={{ kind: "error", title: "Noget gik galt" }}
                message={errorText(error)}
                onRetry={configured ? askAgain : undefined}
              />
            )}
          </div>
        )}
        {/* A streamed answer is silent to a screen reader: read it out when it is done. */}
        <div aria-live="polite" className="sr-only">
          {!busy && !error && last && lastIsAnswer ? speakableText(last.message.content) : ""}
        </div>
      </div>
    </ChatLayout>
  );
}

// apps/web/src/chat.tsx — an assignment's chat (week 10): the history, oldest first
import type { Message } from "@office/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { messagesQuery } from "./queries";

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function Chat({ meId, routeId }: { meId: string; routeId: string }) {
  const { data: messages = [] } = useQuery(messagesQuery(routeId));
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="font-semibold text-xl">Chat</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3">
        <MessageList meId={meId} messages={messages} />
      </CardContent>
    </Card>
  );
}

function MessageList({
  meId,
  messages,
}: {
  meId: string;
  messages: Message[];
}) {
  const list = useRef<HTMLOListElement>(null);
  // the newest message in view: scroll to the bottom whenever one arrives
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on each new message on purpose
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [messages.length]);
  if (messages.length === 0) {
    return <p className="text-muted-foreground">No messages yet.</p>;
  }
  return (
    <ol className="grid max-h-96 gap-2 overflow-y-auto" ref={list}>
      {messages.map((m) => (
        <li
          className={
            m.authorId === meId
              ? "max-w-[80%] justify-self-end rounded-md bg-primary px-3 py-2 text-primary-foreground"
              : "max-w-[80%] justify-self-start rounded-md bg-muted px-3 py-2"
          }
          key={m.id}
        >
          <p className="text-xs opacity-80">
            {m.authorName} · {time(m.createdAt)}
          </p>
          <p className="whitespace-pre-wrap break-words">{m.body}</p>
        </li>
      ))}
    </ol>
  );
}

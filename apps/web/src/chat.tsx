// apps/web/src/chat.tsx — an assignment's chat (week 10): the history, then a WebSocket for the rest
import type { ChatOut, Message } from "@office/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { API } from "./api";
import { messagesQuery } from "./queries";

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// http://localhost:3000 → ws://localhost:3000 (https → wss): the browser sends the cookie and
// the page's Origin with the upgrade, and the server checks both
const WS = API.replace(/^http/, "ws");
const socketUrl = (routeId: string) => `${WS}/api/routes/${routeId}/chat`;

// one socket while the chat is on screen; each saved message goes into the history's cache entry
function useChatSocket(routeId: string) {
  const queryClient = useQueryClient();
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const { queryKey } = messagesQuery(routeId);
    const ws = new WebSocket(socketUrl(routeId));
    ws.onopen = () => setSocket(ws);
    ws.onclose = () => setSocket(null);
    ws.onmessage = (event) => {
      const out = JSON.parse(event.data) as ChatOut;
      if (out.type === "error") {
        setError(out.detail);
        return;
      }
      // by id: a message the history already has is not added twice
      queryClient.setQueryData(queryKey, (old: Message[] = []) =>
        old.some((m) => m.id === out.message.id) ? old : [...old, out.message]
      );
    };
    return () => ws.close();
  }, [routeId, queryClient]);
  const send = (body: string) => {
    setError(null);
    socket?.send(JSON.stringify({ body, type: "message" }));
  };
  return { error, open: socket !== null, send };
}

export function Chat({ meId, routeId }: { meId: string; routeId: string }) {
  const { data: messages = [] } = useQuery(messagesQuery(routeId));
  const chat = useChatSocket(routeId);
  const [draft, setDraft] = useState("");
  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (draft.trim()) {
      chat.send(draft);
      setDraft("");
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="font-semibold text-xl">Chat</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3">
        <MessageList meId={meId} messages={messages} />
        <form className="flex gap-2" onSubmit={handleSubmit}>
          <Input
            aria-label="Message"
            maxLength={2000}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={chat.open ? "Write a message" : "Connecting…"}
            value={draft}
          />
          <Button disabled={!chat.open} type="submit">
            Send
          </Button>
        </form>
        {chat.error ? (
          <p className="text-destructive text-sm">{chat.error}</p>
        ) : null}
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

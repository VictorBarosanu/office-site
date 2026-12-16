// apps/web/src/chat.tsx — an assignment's chat (week 10): the history, then a WebSocket for the rest:
// who is online and typing, and a reconnect that fetches what it missed
import {
  type ChatOut,
  type ChatUser,
  type Message,
  mergeMessages,
} from "@office/shared";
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

// 1 s, 2 s, 4 s … up to 30 s, and a random part of that ("full jitter"): after a server
// restart, the browsers do not all come back in the same second
const backoff = (attempt: number) =>
  Math.random() * Math.min(30_000, 1000 * 2 ** attempt);

// one socket while the chat is on screen, opened again with backoff whenever it closes
function useChatSocket(routeId: string, meId: string) {
  const queryClient = useQueryClient();
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [online, setOnline] = useState<ChatUser[]>([]);
  const [typing, setTyping] = useState<ChatUser | null>(null);
  const lastTyping = useRef(0);
  useEffect(() => {
    const { queryKey } = messagesQuery(routeId);
    let ws: WebSocket;
    let attempt = 0;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let typingEnds: ReturnType<typeof setTimeout> | undefined;
    const handle = (out: ChatOut) => {
      if (out.type === "error") {
        setError(out.detail);
      } else if (out.type === "online") {
        setOnline(out.users);
      } else if (out.type === "typing" && out.user.id !== meId) {
        // "is typing" for 3 s after the last sign of it
        setTyping(out.user);
        clearTimeout(typingEnds);
        typingEnds = setTimeout(() => setTyping(null), 3000);
      } else if (out.type === "message") {
        queryClient.setQueryData(queryKey, (old: Message[] = []) =>
          mergeMessages(old, [out.message])
        );
        setTyping((who) => (who?.id === out.message.authorId ? null : who));
      }
    };
    const connect = () => {
      ws = new WebSocket(socketUrl(routeId));
      ws.onopen = () => {
        attempt = 0;
        setSocket(ws);
        // in the room first, so nothing new slips by; then what was said while away
        queryClient.invalidateQueries({ queryKey });
      };
      ws.onclose = () => {
        // closed by the cleanup: a newer socket may be open already, leave its state alone
        if (stopped) {
          return;
        }
        setSocket(null);
        setOnline([]);
        retry = setTimeout(connect, backoff(attempt));
        attempt += 1;
      };
      ws.onmessage = (event) => handle(JSON.parse(event.data));
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(typingEnds);
      ws.close();
    };
  }, [routeId, meId, queryClient]);
  const send = (body: string) => {
    setError(null);
    socket?.send(JSON.stringify({ body, type: "message" }));
  };
  // at most one "typing" every 2 s, however fast the keys
  const sendTyping = () => {
    if (socket && Date.now() - lastTyping.current > 2000) {
      lastTyping.current = Date.now();
      socket.send(JSON.stringify({ type: "typing" }));
    }
  };
  return { error, online, open: socket !== null, send, sendTyping, typing };
}

export function Chat({ meId, routeId }: { meId: string; routeId: string }) {
  const { data: messages = [] } = useQuery(messagesQuery(routeId));
  const chat = useChatSocket(routeId, meId);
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
        <p className="text-muted-foreground text-sm">
          {chat.open
            ? `Online: ${chat.online.map((u) => u.name).join(", ")}`
            : "Connecting…"}
        </p>
      </CardHeader>
      <CardContent className="grid gap-3">
        <MessageList meId={meId} messages={messages} />
        <p aria-live="polite" className="min-h-5 text-muted-foreground text-sm">
          {chat.typing ? `${chat.typing.name} is typing…` : ""}
        </p>
        <form className="flex gap-2" onSubmit={handleSubmit}>
          <Input
            aria-label="Message"
            maxLength={2000}
            onChange={(e) => {
              setDraft(e.target.value);
              chat.sendTyping();
            }}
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

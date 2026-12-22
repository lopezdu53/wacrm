"use client";

// ============================================================
// Redes sociales — one inbox for direct messages and comments from
// Facebook, Instagram, YouTube and TikTok.
//
// Left: threads (filter by network and by messages / comments).
// Right: the conversation, with a reply box. A reply to a comment
// is public; a reply to a message is private — the composer says
// which. Refreshes by polling /api/social/threads.
//
// Accounts are connected in Settings → Redes sociales.
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Check,
  ExternalLink,
  Loader2,
  MessageCircle,
  MessageSquareText,
  RotateCcw,
  Send,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

type Platform = "facebook" | "instagram" | "youtube" | "tiktok";
type Kind = "dm" | "comment";

interface Thread {
  id: string;
  platform: Platform;
  kind: Kind;
  account: { id: string; name: string | null; username: string | null };
  participant: {
    name: string | null;
    username: string | null;
    avatar_url: string | null;
  };
  post: { title: string | null; url: string | null } | null;
  last_message_text: string | null;
  last_message_at: string;
  last_direction: "inbound" | "outbound" | null;
  unread_count: number;
  status: "open" | "done";
}

interface Message {
  id: string;
  direction: "inbound" | "outbound";
  author_name: string | null;
  text: string | null;
  media_url: string | null;
  media_type: string | null;
  created_at: string;
}

const PLATFORMS: { id: Platform; label: string; dot: string }[] = [
  { id: "facebook", label: "Facebook", dot: "bg-blue-600" },
  { id: "instagram", label: "Instagram", dot: "bg-pink-500" },
  { id: "youtube", label: "YouTube", dot: "bg-red-600" },
  { id: "tiktok", label: "TikTok", dot: "bg-neutral-900 dark:bg-neutral-200" },
];
const PLATFORM = Object.fromEntries(PLATFORMS.map((p) => [p.id, p])) as Record<
  Platform,
  (typeof PLATFORMS)[number]
>;

async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: string })
    | null;
  if (!res.ok || !data) throw new Error(data?.error || `Error ${res.status}`);
  return data;
}

function when(iso: string): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("es", { day: "numeric", month: "short" });
}

function personName(t: Thread): string {
  return (
    t.participant.name ||
    (t.participant.username ? `@${t.participant.username}` : null) ||
    "Sin nombre"
  );
}

function Chip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
        active
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border text-muted-foreground hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}

export default function SocialInboxPage() {
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [platform, setPlatform] = useState<Platform | "all">("all");
  const [kind, setKind] = useState<Kind | "all">("all");
  const [showDone, setShowDone] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [active, setActive] = useState<Thread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const loadThreads = useCallback(async () => {
    const q = new URLSearchParams({ status: showDone ? "done" : "open" });
    if (platform !== "all") q.set("platform", platform);
    if (kind !== "all") q.set("kind", kind);
    try {
      const res = await api<{ threads: Thread[] }>(
        "GET",
        `/api/social/threads?${q.toString()}`,
      );
      setThreads(res.threads);
    } catch (err) {
      setThreads((prev) => prev ?? []);
      console.error("[social] list failed:", err);
    }
  }, [platform, kind, showDone]);

  const loadThread = useCallback(async (id: string, quiet = false) => {
    if (!quiet) setLoadingThread(true);
    try {
      const res = await api<{ thread: Thread; messages: Message[] }>(
        "GET",
        `/api/social/threads/${id}`,
      );
      setActive(res.thread);
      setMessages(res.messages);
    } catch (err) {
      if (!quiet) toast.error((err as Error).message);
    } finally {
      if (!quiet) setLoadingThread(false);
    }
  }, []);

  useEffect(() => {
    void loadThreads();
    const timer = setInterval(() => void loadThreads(), 15_000);
    return () => clearInterval(timer);
  }, [loadThreads]);

  useEffect(() => {
    if (!selectedId) return;
    void loadThread(selectedId);
    const timer = setInterval(() => void loadThread(selectedId, true), 10_000);
    return () => clearInterval(timer);
  }, [selectedId, loadThread]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, selectedId]);

  function open(id: string) {
    setSelectedId(id);
    setActive(null);
    setMessages([]);
    setDraft("");
    setThreads(
      (prev) =>
        prev?.map((t) => (t.id === id ? { ...t, unread_count: 0 } : t)) ?? prev,
    );
  }

  async function send() {
    if (!selectedId || !draft.trim() || sending) return;
    setSending(true);
    try {
      await api("POST", `/api/social/threads/${selectedId}`, { text: draft });
      setDraft("");
      await Promise.all([loadThread(selectedId, true), loadThreads()]);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function setStatus(status: "open" | "done") {
    if (!selectedId) return;
    try {
      await api("PATCH", `/api/social/threads/${selectedId}`, { status });
      setSelectedId(null);
      setActive(null);
      await loadThreads();
    } catch (err) {
      toast.error((err as Error).message);
    }
  }

  const isComment = active?.kind === "comment";

  return (
    <div className="flex h-full overflow-hidden max-lg:border-0 lg:rounded-lg lg:border lg:border-border">
      {/* ---- thread list ---- */}
      <div
        className={cn(
          "flex w-full shrink-0 flex-col border-border lg:w-[340px] lg:border-r",
          selectedId && "max-lg:hidden",
        )}
      >
        <div className="space-y-2 border-b border-border p-3 max-lg:pt-[max(0.75rem,env(safe-area-inset-top))]">
          <h1 className="text-sm font-semibold text-foreground">Redes sociales</h1>
          <div className="flex flex-wrap gap-1.5">
            <Chip active={kind === "all"} onClick={() => setKind("all")}>
              Todo
            </Chip>
            <Chip active={kind === "dm"} onClick={() => setKind("dm")}>
              Mensajes
            </Chip>
            <Chip active={kind === "comment"} onClick={() => setKind("comment")}>
              Comentarios
            </Chip>
            <Chip active={showDone} onClick={() => setShowDone((v) => !v)}>
              Resueltos
            </Chip>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Chip active={platform === "all"} onClick={() => setPlatform("all")}>
              Todas
            </Chip>
            {PLATFORMS.map((p) => (
              <Chip
                key={p.id}
                active={platform === p.id}
                onClick={() => setPlatform(p.id)}
              >
                {p.label}
              </Chip>
            ))}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {threads === null ? (
            <div className="flex justify-center p-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : threads.length === 0 ? (
            <div className="space-y-2 p-6 text-center text-sm text-muted-foreground">
              <p>No hay conversaciones aquí.</p>
              <p>
                Conecta tus cuentas en{" "}
                <Link href="/settings?tab=social" className="text-primary underline">
                  Configuración → Redes sociales
                </Link>
                .
              </p>
            </div>
          ) : (
            threads.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => open(t.id)}
                className={cn(
                  "flex w-full gap-2.5 border-b border-border px-3 py-2.5 text-left hover:bg-muted/60",
                  selectedId === t.id && "bg-muted",
                )}
              >
                <span
                  className={cn(
                    "mt-1.5 size-2.5 shrink-0 rounded-full",
                    PLATFORM[t.platform].dot,
                  )}
                  title={PLATFORM[t.platform].label}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span
                      className={cn(
                        "truncate text-sm",
                        t.unread_count > 0 ? "font-semibold" : "font-medium",
                      )}
                    >
                      {personName(t)}
                    </span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {when(t.last_message_at)}
                    </span>
                  </span>
                  <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                    {t.kind === "comment" ? (
                      <MessageSquareText className="size-3" />
                    ) : (
                      <MessageCircle className="size-3" />
                    )}
                    <span className="truncate">
                      {PLATFORM[t.platform].label} ·{" "}
                      {t.kind === "comment"
                        ? `Comentario${t.post?.title ? ` en “${t.post.title}”` : ""}`
                        : "Mensaje"}
                    </span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                      {t.last_direction === "outbound" ? "Tú: " : ""}
                      {t.last_message_text || "…"}
                    </span>
                    {t.unread_count > 0 && (
                      <span className="rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">
                        {t.unread_count}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            ))
          )}
        </div>
      </div>

      {/* ---- conversation ---- */}
      <div
        className={cn(
          "flex min-w-0 flex-1 flex-col",
          !selectedId && "max-lg:hidden",
        )}
      >
        {!selectedId ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            Elige una conversación para leerla y responder.
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 border-b border-border p-3 max-lg:pt-[max(0.75rem,env(safe-area-inset-top))]">
              <button
                type="button"
                className="lg:hidden"
                onClick={() => setSelectedId(null)}
                aria-label="Volver"
              >
                <ArrowLeft className="size-5" />
              </button>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold">
                  {active ? personName(active) : "…"}
                </p>
                {active && (
                  <p className="truncate text-xs text-muted-foreground">
                    {PLATFORM[active.platform].label}
                    {active.account.name ? ` · ${active.account.name}` : ""} ·{" "}
                    {isComment ? "Comentario público" : "Mensaje directo"}
                  </p>
                )}
              </div>
              {active?.post?.url && (
                <a
                  href={active.post.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 text-xs text-primary hover:underline"
                >
                  <ExternalLink className="size-3.5" />
                  Ver publicación
                </a>
              )}
              {active &&
                (active.status === "open" ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setStatus("done")}
                  >
                    <Check className="size-3.5" />
                    Resuelto
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setStatus("open")}
                  >
                    <RotateCcw className="size-3.5" />
                    Reabrir
                  </Button>
                ))}
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
              {active?.post?.title && (
                <p className="mx-auto max-w-md rounded-md bg-muted px-3 py-1.5 text-center text-xs text-muted-foreground">
                  En la publicación: “{active.post.title}”
                </p>
              )}
              {loadingThread ? (
                <div className="flex justify-center p-6">
                  <Loader2 className="size-5 animate-spin text-muted-foreground" />
                </div>
              ) : (
                messages.map((m) => (
                  <div
                    key={m.id}
                    className={cn(
                      "flex",
                      m.direction === "outbound" ? "justify-end" : "justify-start",
                    )}
                  >
                    <div
                      className={cn(
                        "max-w-[80%] rounded-2xl px-3 py-2 text-sm",
                        m.direction === "outbound"
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted text-foreground",
                      )}
                    >
                      {isComment && m.direction === "inbound" && m.author_name && (
                        <p className="mb-0.5 text-[11px] font-semibold opacity-80">
                          {m.author_name}
                        </p>
                      )}
                      {m.media_url && m.media_type === "image" && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={m.media_url}
                          alt=""
                          className="mb-1 max-h-64 rounded-lg"
                        />
                      )}
                      {m.media_url && m.media_type !== "image" && (
                        <a
                          href={m.media_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mb-1 block underline"
                        >
                          Ver adjunto ({m.media_type ?? "archivo"})
                        </a>
                      )}
                      {!m.media_url && !m.text && m.media_type && (
                        <p className="italic opacity-80">[{m.media_type}]</p>
                      )}
                      {m.text && (
                        <p className="whitespace-pre-wrap break-words">{m.text}</p>
                      )}
                      <p className="mt-0.5 text-right text-[10px] opacity-70">
                        {when(m.created_at)}
                      </p>
                    </div>
                  </div>
                ))
              )}
              <div ref={bottomRef} />
            </div>

            <div className="border-t border-border p-3 max-lg:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              <p className="mb-1.5 text-[11px] text-muted-foreground">
                {isComment
                  ? "Tu respuesta será pública, debajo del comentario."
                  : "Respuesta privada por mensaje directo."}
              </p>
              <div className="flex items-end gap-2">
                <Textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                  rows={2}
                  placeholder="Escribe tu respuesta…"
                  className="min-h-0 flex-1 resize-none"
                />
                <Button
                  type="button"
                  disabled={!draft.trim() || sending}
                  onClick={send}
                  aria-label="Enviar"
                >
                  {sending ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Send className="size-4" />
                  )}
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

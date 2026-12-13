'use client';

// ============================================================
// Settings → Import history. Brings the WhatsApp chats of one
// number out of GoHighLevel into the inbox, with their attachments.
//
// The browser drives the import in small steps against
// POST /api/import/ghl (one page of one chat per request), so there
// is live progress, it can be stopped, and re-running it only adds
// what is missing. See src/lib/import/ghl.ts.
// ============================================================

import { useEffect, useRef, useState } from 'react';
import { Download, Loader2, Search, Square } from 'lucide-react';
import { toast } from 'sonner';

import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SettingsPanelHead } from './settings-panel-head';

interface Chat {
  id: string;
  name: string | null;
  phone: string | null;
}

interface Totals {
  chatsDone: number;
  imported: number;
  alreadyThere: number;
  media: number;
  mediaFailed: number;
}

const ZERO: Totals = {
  chatsDone: 0,
  imported: 0,
  alreadyThere: 0,
  media: 0,
  mediaFailed: 0,
};

const NOT_CONNECTED = '';

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const res = await fetch('/api/import/ghl', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: string })
    | null;
  if (!res.ok || !data) {
    throw new Error(data?.error || `Error ${res.status}`);
  }
  return data;
}

export function GhlImport() {
  const [token, setToken] = useState('');
  const [locationId, setLocationId] = useState('');
  const [channel, setChannel] = useState('');
  const [target, setTarget] = useState(NOT_CONNECTED);
  const [numbers, setNumbers] = useState<{ id: string; label: string }[]>([]);

  const [chats, setChats] = useState<Chat[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [running, setRunning] = useState(false);
  const [current, setCurrent] = useState('');
  const [totals, setTotals] = useState<Totals>(ZERO);
  const [failures, setFailures] = useState<string[]>([]);
  const [finished, setFinished] = useState(false);
  const stop = useRef(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await createClient()
        .from('whatsapp_config')
        .select('id, label, evolution_instance, phone_number_id')
        .order('created_at', { ascending: true });
      if (cancelled || !data) return;
      setNumbers(
        data.map((c: Record<string, unknown>) => ({
          id: c.id as string,
          label:
            (c.label as string) ||
            (c.evolution_instance as string) ||
            (c.phone_number_id as string) ||
            'WhatsApp',
        })),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const ready = token.trim() && locationId.trim();

  async function findChats() {
    setSearching(true);
    setChats(null);
    setFinished(false);
    setTotals(ZERO);
    setFailures([]);
    try {
      const res = await call<{ chats: Chat[] }>({
        action: 'list',
        token: token.trim(),
        locationId: locationId.trim(),
      });
      setChats(res.chats);
      if (res.chats.length === 0) {
        toast.info('No se encontraron chats de WhatsApp en esa cuenta.');
      }
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSearching(false);
    }
  }

  async function runImport() {
    if (!chats?.length) return;
    stop.current = false;
    setRunning(true);
    setFinished(false);
    setTotals(ZERO);
    setFailures([]);

    for (const chat of chats) {
      if (stop.current) break;
      const title = chat.name || chat.phone || chat.id;
      setCurrent(title);
      try {
        let cursor: string | null = null;
        // A chat is read page by page (100 messages each).
        for (let page = 0; page < 1000 && !stop.current; page++) {
          const res: {
            imported: number;
            alreadyThere: number;
            media: number;
            mediaFailed: number;
            nextCursor: string | null;
          } = await call({
            action: 'import',
            token: token.trim(),
            channel,
            targetConfigId: target || null,
            chat,
            cursor,
          });
          setTotals((t) => ({
            ...t,
            imported: t.imported + res.imported,
            alreadyThere: t.alreadyThere + res.alreadyThere,
            media: t.media + res.media,
            mediaFailed: t.mediaFailed + res.mediaFailed,
          }));
          if (!res.nextCursor) break;
          cursor = res.nextCursor;
        }
      } catch (err) {
        setFailures((f) => [...f, `${title}: ${(err as Error).message}`]);
      }
      setTotals((t) => ({ ...t, chatsDone: t.chatsDone + 1 }));
    }

    setRunning(false);
    setCurrent('');
    setFinished(!stop.current);
  }

  const total = chats?.length ?? 0;
  const percent = total ? Math.round((totals.chatsDone / total) * 100) : 0;

  return (
    <div>
      <SettingsPanelHead
        title="Importar historial de GoHighLevel"
        description="Trae a la bandeja los chats de WhatsApp de un número que tenías en GoHighLevel, con sus audios, fotos, videos y documentos. No envía nada a los clientes y se puede repetir sin duplicar."
      />

      <Card>
        <CardContent className="space-y-4 p-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="ghl-token">Token de GoHighLevel</Label>
              <Input
                id="ghl-token"
                type="password"
                autoComplete="off"
                placeholder="pit-…"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                disabled={running}
              />
              <p className="text-xs text-muted-foreground">
                Settings → Private Integrations. Se usa solo para esta
                importación; no se guarda.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ghl-location">Location ID</Label>
              <Input
                id="ghl-location"
                autoComplete="off"
                value={locationId}
                onChange={(e) => setLocationId(e.target.value)}
                disabled={running}
              />
              <p className="text-xs text-muted-foreground">
                El código que aparece en la dirección de GoHighLevel después
                de /location/.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ghl-channel">Número de WhatsApp en GoHighLevel</Label>
              <Input
                id="ghl-channel"
                inputMode="numeric"
                placeholder="573224579799"
                value={channel}
                onChange={(e) => setChannel(e.target.value)}
                disabled={running}
              />
              <p className="text-xs text-muted-foreground">
                Solo se importan los mensajes que pasaron por este número.
                Vacío = todos los números de WhatsApp.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ghl-target">Número de destino en wacrm</Label>
              <select
                id="ghl-target"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                disabled={running}
              >
                <option value={NOT_CONNECTED}>
                  Aún no conectado (se une solo al conectarlo)
                </option>
                {numbers.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label}
                  </option>
                ))}
              </select>
              <p className="text-xs text-muted-foreground">
                El número de wacrm al que quedan asociados los chats.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              onClick={findChats}
              disabled={!ready || searching || running}
            >
              {searching ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Search className="mr-2 h-4 w-4" />
              )}
              Buscar chats
            </Button>
            <Button onClick={runImport} disabled={!total || running}>
              {running ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Download className="mr-2 h-4 w-4" />
              )}
              {total ? `Importar ${total} chats` : 'Importar'}
            </Button>
            {running && (
              <Button
                variant="ghost"
                onClick={() => {
                  stop.current = true;
                }}
              >
                <Square className="mr-2 h-4 w-4" />
                Detener
              </Button>
            )}
          </div>

          {chats && !running && totals.chatsDone === 0 && total > 0 && (
            <p className="text-sm text-muted-foreground">
              Se encontraron {total} chats con mensajes de WhatsApp. Deja esta
              pestaña abierta mientras importa.
            </p>
          )}

          {(running || totals.chatsDone > 0) && (
            <div className="space-y-2">
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full bg-primary transition-all"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <p className="text-sm text-foreground">
                {totals.chatsDone} de {total} chats · {totals.imported}{' '}
                mensajes nuevos · {totals.media} archivos copiados
                {totals.alreadyThere > 0 &&
                  ` · ${totals.alreadyThere} ya estaban`}
                {totals.mediaFailed > 0 &&
                  ` · ${totals.mediaFailed} archivos no disponibles`}
              </p>
              {running && current && (
                <p className="truncate text-xs text-muted-foreground">
                  Importando: {current}
                </p>
              )}
              {finished && (
                <p className="text-sm font-medium text-primary">
                  Importación terminada.
                </p>
              )}
              {!running && !finished && totals.chatsDone > 0 && (
                <p className="text-sm text-muted-foreground">
                  Detenida. Puedes volver a importar: continúa sin duplicar.
                </p>
              )}
            </div>
          )}

          {failures.length > 0 && (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
              <p className="text-sm font-medium text-destructive">
                {failures.length} chats con error
              </p>
              <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5 text-xs text-muted-foreground">
                {failures.map((f, i) => (
                  <li key={i}>{f}</li>
                ))}
              </ul>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

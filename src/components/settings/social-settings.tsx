'use client';

// ============================================================
// Settings → Redes sociales. Connect the Facebook pages, Instagram
// accounts, YouTube channel and TikTok account whose messages and
// comments are answered from the "Redes sociales" inbox.
//
//   Meta     paste an access token → pick pages → connect
//   YouTube  "Conectar" → Google consent → back here
//   TikTok   "Conectar" → TikTok consent → back here
//
// Backed by /api/social/accounts and /api/social/oauth/<provider>.
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Copy, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SettingsPanelHead } from './settings-panel-head';

interface Account {
  id: string;
  platform: 'facebook' | 'instagram' | 'youtube' | 'tiktok';
  name: string | null;
  username: string | null;
  status: 'connected' | 'error';
  last_error: string | null;
}

interface Setup {
  meta: { webhookUrl: string; verifyTokenSet: boolean; appSecretSet: boolean };
  youtube: { configured: boolean; redirectUri: string };
  tiktok: { configured: boolean; redirectUri: string; webhookUrl: string };
}

interface Page {
  id: string;
  name: string;
  instagram: string | null;
}

const PLATFORM_LABEL: Record<Account['platform'], string> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  youtube: 'YouTube',
  tiktok: 'TikTok',
};

async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !data) throw new Error(data?.error || `Error ${res.status}`);
  return data;
}

function CopyRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1.5 text-xs">
          {value}
        </code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            void navigator.clipboard.writeText(value);
            toast.success('Copiado');
          }}
        >
          <Copy className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

function Missing({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
      {children}
    </p>
  );
}

export function SocialSettings() {
  const search = useSearchParams();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState('');
  const [pages, setPages] = useState<Page[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ accounts: Account[]; setup: Setup }>(
        'GET',
        '/api/social/accounts',
      );
      setAccounts(res.accounts);
      setSetup(res.setup);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Result of a YouTube / TikTok consent round-trip.
  useEffect(() => {
    const okMsg = search.get('social_ok');
    const errMsg = search.get('social_error');
    if (okMsg) toast.success(okMsg);
    if (errMsg) toast.error(errMsg);
  }, [search]);

  async function findPages() {
    setBusy('discover');
    try {
      const res = await api<{ pages: Page[] }>('POST', '/api/social/accounts', {
        action: 'meta-discover',
        token: token.trim(),
      });
      setPages(res.pages);
      setPicked(new Set(res.pages.map((p) => p.id)));
      if (res.pages.length === 0) {
        toast.info('Ese token no administra ninguna página de Facebook.');
      }
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function connectPages() {
    setBusy('connect');
    try {
      const res = await api<{ connected: string[] }>('POST', '/api/social/accounts', {
        action: 'meta-connect',
        token: token.trim(),
        pageIds: [...picked],
      });
      toast.success(`Conectado: ${res.connected.join(', ')}`);
      setToken('');
      setPages(null);
      await load();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function disconnect(a: Account) {
    if (
      !window.confirm(
        `¿Desconectar ${PLATFORM_LABEL[a.platform]} "${a.name ?? ''}"? Se borran sus conversaciones de wacrm (no de la red).`,
      )
    ) {
      return;
    }
    try {
      await api('DELETE', `/api/social/accounts?id=${encodeURIComponent(a.id)}`);
      await load();
    } catch (err) {
      toast.error((err as Error).message);
    }
  }

  async function syncNow() {
    setBusy('sync');
    try {
      const res = await api<{ results: Array<{ added?: number; error?: string }> }>(
        'POST',
        '/api/social/accounts',
        { action: 'sync' },
      );
      const failed = res.results.find((r) => r.error);
      if (failed) toast.error(failed.error as string);
      else {
        const added = res.results.reduce((n, r) => n + (r.added ?? 0), 0);
        toast.success(`Sincronizado: ${added} comentarios nuevos`);
      }
      await load();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const polled = accounts.some((a) => a.platform === 'youtube' || a.platform === 'tiktok');

  return (
    <div className="space-y-6">
      <SettingsPanelHead
        title="Redes sociales"
        description="Conecta tus páginas de Facebook, Instagram, YouTube y TikTok para responder sus mensajes directos y comentarios desde la bandeja Redes sociales (y desde el MCP)."
      />

      <Card>
        <CardContent className="space-y-3 p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">Cuentas conectadas</h3>
            {polled && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy === 'sync'}
                onClick={syncNow}
              >
                {busy === 'sync' ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
                Sincronizar comentarios
              </Button>
            )}
          </div>
          {loading ? (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          ) : accounts.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aún no hay cuentas conectadas.</p>
          ) : (
            <ul className="divide-y divide-border">
              {accounts.map((a) => (
                <li key={a.id} className="flex items-center gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {PLATFORM_LABEL[a.platform]} · {a.name ?? a.username ?? a.id}
                    </p>
                    {a.status === 'error' ? (
                      <p className="truncate text-xs text-destructive">
                        Hay que reconectar: {a.last_error}
                      </p>
                    ) : a.last_error ? (
                      <p className="truncate text-xs text-amber-600">{a.last_error}</p>
                    ) : (
                      <p className="text-xs text-muted-foreground">Conectada</p>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => disconnect(a)}
                    aria-label="Desconectar"
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-4 p-5">
          <div>
            <h3 className="text-sm font-semibold">Facebook e Instagram</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Mensajes de Messenger e Instagram y comentarios de las publicaciones. Pega un
              token de acceso de tu app de Meta con permisos sobre tus páginas; al conectar
              una página se conecta también el Instagram vinculado a ella.
            </p>
          </div>
          {setup && !setup.meta.verifyTokenSet && (
            <Missing>
              Falta la variable <code>SOCIAL_WEBHOOK_VERIFY_TOKEN</code> en el servidor
              (inventa una clave y úsala también como &quot;token de verificación&quot; en Meta).
            </Missing>
          )}
          {setup && !setup.meta.appSecretSet && (
            <Missing>
              Falta la variable <code>META_APP_SECRET</code> en el servidor: sin ella se
              rechazan los avisos de Meta.
            </Missing>
          )}
          {setup && (
            <CopyRow
              label="URL de devolución de llamada (webhook) para los objetos Page e Instagram"
              value={setup.meta.webhookUrl}
            />
          )}
          <div className="space-y-1.5">
            <Label htmlFor="meta-token">Token de acceso de Meta</Label>
            <Input
              id="meta-token"
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                setPages(null);
              }}
              placeholder="EAAG…"
            />
          </div>
          {pages === null ? (
            <Button
              type="button"
              disabled={!token.trim() || busy === 'discover'}
              onClick={findPages}
            >
              {busy === 'discover' && <Loader2 className="size-4 animate-spin" />}
              Buscar mis páginas
            </Button>
          ) : (
            <div className="space-y-3">
              {pages.map((p) => (
                <label key={p.id} className="flex items-center gap-2.5 text-sm">
                  <input
                    type="checkbox"
                    checked={picked.has(p.id)}
                    onChange={(e) => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(p.id);
                      else next.delete(p.id);
                      setPicked(next);
                    }}
                  />
                  <span>
                    {p.name}
                    <span className="text-muted-foreground">
                      {p.instagram ? ` · Instagram @${p.instagram}` : ' · sin Instagram vinculado'}
                    </span>
                  </span>
                </label>
              ))}
              {pages.length > 0 && (
                <Button
                  type="button"
                  disabled={picked.size === 0 || busy === 'connect'}
                  onClick={connectPages}
                >
                  {busy === 'connect' && <Loader2 className="size-4 animate-spin" />}
                  Conectar {picked.size} página{picked.size === 1 ? '' : 's'}
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-4 p-5">
          <div>
            <h3 className="text-sm font-semibold">YouTube</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Comentarios de los videos de tu canal. YouTube no tiene mensajes directos.
            </p>
          </div>
          {setup && !setup.youtube.configured && (
            <Missing>
              Faltan <code>GOOGLE_CLIENT_ID</code> y <code>GOOGLE_CLIENT_SECRET</code> en el
              servidor (credencial OAuth de Google Cloud con la YouTube Data API v3 activada).
            </Missing>
          )}
          {setup && (
            <CopyRow
              label="URI de redireccionamiento autorizado (Google Cloud)"
              value={setup.youtube.redirectUri}
            />
          )}
          <Button
            type="button"
            disabled={!setup?.youtube.configured}
            onClick={() => {
              window.location.href = '/api/social/oauth/youtube';
            }}
          >
            Conectar canal de YouTube
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-4 p-5">
          <div>
            <h3 className="text-sm font-semibold">TikTok</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Mensajes directos y comentarios de una cuenta TikTok Business. Requiere una app
              de desarrollador de TikTok aprobada para mensajería y comentarios.
            </p>
          </div>
          {setup && !setup.tiktok.configured && (
            <Missing>
              Faltan <code>TIKTOK_APP_ID</code> y <code>TIKTOK_APP_SECRET</code> en el servidor.
            </Missing>
          )}
          {setup && (
            <>
              <CopyRow label="Redirect URI (app de TikTok)" value={setup.tiktok.redirectUri} />
              <CopyRow label="Webhook de mensajes" value={setup.tiktok.webhookUrl} />
            </>
          )}
          <Button
            type="button"
            disabled={!setup?.tiktok.configured}
            onClick={() => {
              window.location.href = '/api/social/oauth/tiktok';
            }}
          >
            Conectar cuenta de TikTok
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

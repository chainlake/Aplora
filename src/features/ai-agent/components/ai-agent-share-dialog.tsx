'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Icons } from '@/components/icons';

import {
  createAgentSessionShare,
  listAgentSessionShares,
  revokeAgentSessionShare,
  type AgentThreadShareRecord
} from '../utils/api';
import { userFacingError } from '@/lib/user-error';

interface AiAgentShareDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  threadId: string | null;
}

type ExpiryPreset = '7' | '30' | '90' | 'never';

const EXPIRY_LABEL: Record<ExpiryPreset, string> = {
  '7': 'agent.days7',
  '30': 'agent.days30',
  '90': 'agent.days90',
  never: 'agent.noExpiry'
};

type TFn = (key: string, options?: Record<string, unknown>) => string;

function formatDate(iso: string | null, t: TFn): string {
  if (!iso) return t('agent.never');
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return iso;
  return value.toLocaleDateString();
}

function isExpired(share: AgentThreadShareRecord): boolean {
  return Boolean(share.expiresAt && share.expiresAt <= new Date().toISOString());
}

async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed';
    textArea.style.opacity = '0';
    document.body.appendChild(textArea);
    textArea.select();
    document.execCommand('copy');
    document.body.removeChild(textArea);
  }
}

export function AiAgentShareDialog({
  open,
  onOpenChange,
  threadId
}: AiAgentShareDialogProps): React.ReactElement {
  const { t } = useTranslation();
  const [expiry, setExpiry] = useState<ExpiryPreset>('30');
  const [shares, setShares] = useState<AgentThreadShareRecord[]>([]);
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeShareUrl, setActiveShareUrl] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!threadId) return;
    try {
      const list = await listAgentSessionShares(threadId);
      setShares(list);
    } catch {
      // Non-fatal: the list is best-effort; creation still works.
      setShares([]);
    }
  }, [threadId]);

  useEffect(() => {
    if (!open || !threadId) return;
    setError(null);
    setActiveShareUrl(null);
    setExpiry('30');
    void refresh();
  }, [open, threadId, refresh]);

  async function handleCreate() {
    if (!threadId || isCreating) return;
    setIsCreating(true);
    setError(null);
    try {
      const created = await createAgentSessionShare(
        threadId,
        expiry === 'never' ? undefined : Number(expiry)
      );
      setActiveShareUrl(created.shareUrl);
      setExpiry('30');
      await refresh();
      toast.success(t('agent.shareLinkCreated'));
    } catch (reason) {
      setError(userFacingError(reason, t('agent.unableToCreateShare')));
    } finally {
      setIsCreating(false);
    }
  }

  async function handleCopy(url: string) {
    await copyToClipboard(url);
    toast.success(t('agent.linkCopied'));
  }

  async function handleRevoke(share: AgentThreadShareRecord) {
    if (!threadId) return;
    try {
      await revokeAgentSessionShare(threadId, share.id);
      toast.success(t('agent.shareLinkRevoked'));
      await refresh();
      if (activeShareUrl?.includes(share.token)) setActiveShareUrl(null);
    } catch (reason) {
      toast.error(userFacingError(reason, t('agent.unableToRevoke')));
    }
  }

  const activeShares = shares.filter((share) => !share.revokedAt && !isExpired(share));
  const inactiveShares = shares.filter((share) => share.revokedAt || isExpired(share));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>{t('agent.shareTitle')}</DialogTitle>
          <DialogDescription>{t('agent.shareDesc')}</DialogDescription>
        </DialogHeader>

        <div className='space-y-5'>
          <div className='space-y-1.5'>
            <Label>{t('agent.expiresAfter')}</Label>
            <Select value={expiry} onValueChange={(value) => setExpiry(value as ExpiryPreset)}>
              <SelectTrigger className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='7'>{t(EXPIRY_LABEL['7'])}</SelectItem>
                <SelectItem value='30'>{t(EXPIRY_LABEL['30'])}</SelectItem>
                <SelectItem value='90'>{t(EXPIRY_LABEL['90'])}</SelectItem>
                <SelectItem value='never'>{t(EXPIRY_LABEL.never)}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {activeShareUrl ? (
            <div className='space-y-1.5'>
              <Label>{t('agent.shareLink')}</Label>
              <div className='flex gap-2'>
                <Input readOnly value={activeShareUrl} className='flex-1' />
                <Button
                  type='button'
                  variant='outline'
                  size='icon'
                  aria-label={t('agent.copyShareLink')}
                  onClick={() => void handleCopy(activeShareUrl)}
                >
                  <Icons.copy className='size-4' />
                </Button>
              </div>
            </div>
          ) : null}

          <div className='flex items-center justify-between'>
            <Button
              type='button'
              onClick={() => void handleCreate()}
              isLoading={isCreating}
              disabled={Boolean(activeShareUrl)}
            >
              {t('agent.createLink')}
            </Button>
            {activeShareUrl ? (
              <Button
                type='button'
                variant='ghost'
                size='sm'
                onClick={() => setActiveShareUrl(null)}
              >
                {t('agent.newLink')}
              </Button>
            ) : null}
          </div>

          {error ? <p className='text-destructive text-sm'>{error}</p> : null}

          {shares.length > 0 ? (
            <div className='space-y-2'>
              <p className='text-xs font-medium text-muted-foreground'>
                {t('agent.yourShareLinks')}
              </p>
              {activeShares.map((share) => (
                <div
                  key={share.id}
                  className='flex items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-2'
                >
                  <div className='min-w-0 flex-1'>
                    <div className='flex items-center gap-2'>
                      <span className='truncate text-sm'>{share.token.slice(0, 8)}…</span>
                      <Badge variant='secondary'>{t('agent.active')}</Badge>
                    </div>
                    <p className='text-muted-foreground text-xs'>
                      {t('agent.expires', { date: formatDate(share.expiresAt, t) })}
                    </p>
                  </div>
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    onClick={() => void handleRevoke(share)}
                  >
                    {t('agent.revoke')}
                  </Button>
                </div>
              ))}
              {inactiveShares.map((share) => (
                <div
                  key={share.id}
                  className='flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 opacity-70'
                >
                  <div className='min-w-0 flex-1'>
                    <div className='flex items-center gap-2'>
                      <span className='truncate text-sm'>{share.token.slice(0, 8)}…</span>
                      <Badge variant='outline'>
                        {share.revokedAt ? t('agent.revoked') : t('agent.expired')}
                      </Badge>
                    </div>
                    <p className='text-muted-foreground text-xs'>
                      {t('agent.expires', { date: formatDate(share.expiresAt, t) })}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            {t('agent.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

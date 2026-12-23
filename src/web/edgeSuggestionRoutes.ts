/** Answering a suggested link in the Inbox. Owner only; the same same-origin protections as every other answer. */
import { Router, type Request, type Response } from 'express';
import { MemoryError } from '../memory/service.js';
import type { AppDeps } from './app.js';
import { requireOwner } from './authRoutes.js';
import { backFrom, nextHref, withFrom } from './back.js';
import { backLookups } from './backLookups.js';
import { linkGone } from './edgeSuggestionViews.js';
import { errorText } from './errorText.js';
import { makeInbox } from './inboxPage.js';
import { noteDecision } from './inboxUndo.js';
import { invalidateSideStatus } from './sideStatus.js';
import { t } from '../i18n/core.js';

const OWNER = { type: 'owner' } as const;
const str = (req: Request, k: string): string => (typeof req.body?.[k] === 'string' ? (req.body[k] as string) : '');

export function edgeSuggestionRoutes(d: AppDeps): Router {
  const router = Router();
  const owner = requireOwner(d.sessions);
  const inbox = makeInbox(d);
  const look = backLookups(d);

  /** Where an answer goes: the next item or the Inbox, keeping the address it was opened from when that is one of ours. */
  const after = (req: Request): string => {
    const from = str(req, 'from');
    return withFrom(nextHref(str(req, 'next')) ?? '/approvals', backFrom(from, look) ? from : undefined);
  };

  /** A refused answer says why in the owner's language, over the Inbox as it is now. */
  const refused = (res: Response, id: string, e: MemoryError): void => {
    const s = d.service.edgeSuggestion(id);
    const gone = s && linkGone(d.store, s);
    const [status, error] = !s ? [404, t('err.link.noSuggestion')]
      : s.status !== 'pending' ? [400, t('err.link.answered')]
      : gone ? [409, t(gone)]
      : [400, errorText(e)];
    inbox.render(res, { status, error, pick: { edgeSuggestion: id } });
  };

  router.post('/edge-suggestions/:id/approve', owner, (req, res) => {
    const id = req.params.id as string;
    try {
      const { result } = d.service.approveEdgeSuggestion(id, OWNER);
      invalidateSideStatus();
      // No result: the two were already linked, so there is nothing for Undo to take back.
      noteDecision(d.service, { id, at: d.now().getTime(), message: result ? t('inbox.said.linked') : t('inbox.said.alreadyLinked'), undo: result ? { kind: 'edge-suggestion-approved' } : undefined });
      res.redirect(303, after(req));
    } catch (e) {
      if (!(e instanceof MemoryError)) throw e;
      refused(res, id, e);
    }
  });

  router.post('/edge-suggestions/:id/reject', owner, (req, res) => {
    const id = req.params.id as string;
    try {
      const s = d.service.edgeSuggestion(id);
      const dismissing = s !== undefined && linkGone(d.store, s) !== null;
      d.service.rejectEdgeSuggestion(id, OWNER);
      invalidateSideStatus();
      noteDecision(d.service, { id, at: d.now().getTime(), message: dismissing ? t('inbox.said.dismissed') : t('inbox.said.rejected'), undo: { kind: 'edge-suggestion-rejected' } });
      res.redirect(303, after(req));
    } catch (e) {
      if (!(e instanceof MemoryError)) throw e;
      refused(res, id, e);
    }
  });
  return router;
}

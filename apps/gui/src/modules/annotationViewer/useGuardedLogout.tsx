import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  LinearProgress,
} from '@mui/material';
import type { UnsavedQueue } from '../annotationPersistence';
import { tokenSubject } from '../../auth/reauth';
import { UnsavedSeriesLinks } from './UnsavedSeriesLinks';
import { annotationRuntime } from './runtime';

type LogoutStep =
  | { step: 'idle' }
  | { step: 'settling' }
  | { step: 'confirm'; unsaved: UnsavedQueue[] };

/**
 * Issue #81 (DESIGN-81.md §8.5): logging out ends this tab's memory, and with
 * it every annotation that is not saved. First unfinished saves get up to 5
 * seconds; whatever is then still not saved is listed, and only an explicit
 * answer discards it. Nothing unsaved: logout runs at once, as before.
 *
 * `sessionKey`: the session the request belongs to. When that ends, so does
 * the request (81.4b): it must not log out, or ask, a later session.
 */
export const useGuardedLogout = (
  logout: () => unknown,
  sessionKey: string | undefined
): { requestLogout: () => void; dialog: ReactNode } => {
  const [state, setState] = useState<LogoutStep>({ step: 'idle' });
  /** The current request: an answer, or leaving the page, makes it obsolete. */
  const request = useRef(0);
  useEffect(
    () => () => {
      request.current += 1;
      setState({ step: 'idle' });
    },
    [sessionKey]
  );

  const requestLogout = () => {
    if (state.step !== 'idle') return;
    const { registry } = annotationRuntime();
    const subjects = [...new Set(registry.unsaved().map((q) => q.subject))];
    if (!subjects.length) {
      logout();
      return;
    }
    request.current += 1;
    const own = request.current;
    setState({ step: 'settling' });
    void Promise.all(subjects.map((subject) => registry.settleForLogout(subject))).then(() => {
      if (request.current !== own) return;
      const unsaved = registry.unsaved();
      if (unsaved.length) {
        setState({ step: 'confirm', unsaved });
        return;
      }
      setState({ step: 'idle' });
      logout();
    });
  };
  const stay = () => {
    request.current += 1;
    setState({ step: 'idle' });
  };
  const discard = () => {
    request.current += 1;
    setState({ step: 'idle' });
    // Nothing more is sent from here on (F9, F16).
    annotationRuntime().discardAll();
    logout();
  };

  const unsaved = state.step === 'confirm' ? state.unsaved : [];
  const total = unsaved.reduce((n, q) => n + q.entries.length, 0);
  const uncertain = unsaved.reduce((n, q) => n + new Set([...q.unknown, ...q.inFlight]).size, 0);
  // Only the signed-in user's own can be opened.
  const me = tokenSubject(window.keycloak?.token);
  const own = unsaved
    .filter((q) => q.subject === me)
    .map((q) => ({ scope: q.scope, count: q.entries.length }));
  return {
    requestLogout,
    dialog: (
      <Dialog open={state.step !== 'idle'} onClose={stay}>
        <DialogTitle>
          {state.step === 'confirm' ? 'Log out with unsaved annotations?' : 'Saving annotations…'}
        </DialogTitle>
        <DialogContent>
          {state.step === 'confirm' ? (
            <DialogContentText>
              {`Annotations not confirmed as saved: ${total}. `}
              {uncertain > 0 &&
                `${uncertain} of them may or may not be saved; if saved, they appear the next time the Series is opened. `}
              Logging out discards everything that is not saved. This cannot be undone.
              <UnsavedSeriesLinks series={own} onOpen={stay} />
            </DialogContentText>
          ) : (
            <LinearProgress aria-label="Waiting for annotations to be saved" />
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={stay}>Stay signed in</Button>
          {state.step === 'confirm' && (
            <Button color="error" onClick={discard}>
              Log out and discard
            </Button>
          )}
        </DialogActions>
      </Dialog>
    ),
  };
};

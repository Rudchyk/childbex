/**
 * Issue #114: the GUI's real providers, sign-in code and routes, plus one
 * protected page with a synthetic draft. On `main` nothing registers unsaved
 * work yet (the annotation queues of #81 will); this page stands in for them.
 * The draft lives in this module's memory and nowhere else.
 */
import { StrictMode, useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { AuthProvider } from '../../../../apps/gui/src/auth/AuthProvider';
import { ProtectedRoute } from '../../../../apps/gui/src/auth/ProtectedRoute';
import { ensureFreshToken, tokenSubject } from '../../../../apps/gui/src/auth/reauth';
import { registerUnsavedWork } from '../../../../apps/gui/src/auth/unsavedWork';
import { HeadProvider } from '../../../../apps/gui/src/head/HeadProvider';
import { HeaderAuth } from '../../../../apps/gui/src/components/lib/Header/HeaderAuth';
import { NotificationsProvider } from '../../../../apps/gui/src/modules/notifications';
import { appRoutes } from '../../../../apps/gui/src/routes/appRoutes';
import { StoreProvider } from '../../../../apps/gui/src/store/StoreProvider';
import { ThemeProvider } from '../../../../apps/gui/src/theme/ThemeProvider';

type Draft = { subject: string; key: string; body: string };
let drafts: Draft[] = [];
const guard = (event: BeforeUnloadEvent) => event.preventDefault();
const set = (next: Draft[]) => {
  drafts = next;
  if (drafts.length) window.addEventListener('beforeunload', guard);
  else window.removeEventListener('beforeunload', guard);
};
registerUnsavedWork({ subjects: () => drafts.map((d) => d.subject), discard: () => set([]) });

const send = async (draft: Draft) => {
  // As the application's own requests do: refresh first, then check the user.
  await ensureFreshToken(window.keycloak);
  const token = window.keycloak?.token;
  if (tokenSubject(token) !== draft.subject) return;
  const response = await fetch('/api/v1/synthetic-draft', {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': draft.key },
    body: draft.body,
  }).catch(() => undefined);
  if (response?.ok) set(drafts.filter((d) => d !== draft));
};

const DraftPage = () => {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const me = tokenSubject(window.keycloak?.token) as string;
  return (
    <main>
      <HeaderAuth />
      <p>Protected page</p>
      <button
        onClick={() => {
          const draft = { subject: me, key: crypto.randomUUID(), body: JSON.stringify({ note: `synthetic-secret-${drafts.length}` }) };
          set([...drafts, draft]);
          refresh();
          void send(draft).then(refresh);
        }}
      >
        Change
      </button>
      <button onClick={() => void Promise.all(drafts.map(send)).then(refresh)}>Retry</button>
      <ul>
        {drafts.map((d) => (
          <li key={d.key}>{`Not saved: ${d.body}`}</li>
        ))}
      </ul>
      {!drafts.length && <p>Nothing unsaved</p>}
    </main>
  );
};

const router = createBrowserRouter([
  { path: '/draft', element: <ProtectedRoute><DraftPage /></ProtectedRoute> },
  ...appRoutes,
]);

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <StoreProvider>
      <HeadProvider>
        <ThemeProvider>
          <NotificationsProvider>
            <AuthProvider>
              <RouterProvider router={router} />
            </AuthProvider>
          </NotificationsProvider>
        </ThemeProvider>
      </HeadProvider>
    </StoreProvider>
  </StrictMode>
);

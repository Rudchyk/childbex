import { guiRoutes } from '@libs/constants';

/**
 * Issue #114: signing in again in a separate window, so the page that holds
 * unsaved work is not unloaded. The windows tell each other only THAT someone
 * signed in; the waiting page then asks Keycloak itself who it is.
 */
const CHANNEL = 'childbex-sign-in';
const SIGNED_IN = 'signed-in';

const channel = () =>
  typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(CHANNEL);

/** `false`: the browser blocked the window. */
export const openSignInWindow = (switchAccount = false) =>
  !!window.open(
    `${guiRoutes.signIn}${switchAccount ? '?switch=1' : ''}`,
    CHANNEL,
    'popup,width=520,height=720'
  );

export const announceSignIn = () => {
  const own = channel();
  own?.postMessage(SIGNED_IN);
  own?.close();
};

export const onSignInAnnounced = (listener: () => void) => {
  const own = channel();
  if (own)
    own.onmessage = ({ data }) => {
      if (data === SIGNED_IN) listener();
    };
  return () => own?.close();
};

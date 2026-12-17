import Keycloak, { type KeycloakInitOptions } from 'keycloak-js';
import { DASHBOARD_CLIENT_ID } from './clientConfig';

/**
 * keycloak-js limits only its first step (10 s); the others wait for an
 * answer forever (issue #114).
 */
const INIT_TIMEOUT_MS = 20_000;

class KeycloakTimeoutError extends Error {
  constructor() {
    super('Keycloak did not answer in time.');
  }
}

let initPromise: Promise<Keycloak> | undefined;

/**
 * Initialises keycloak-js once. The promise is shared so concurrent callers
 * (e.g. React StrictMode running effects twice) never create two instances
 * with separate tokens and refresh timers. After a failure the next call
 * starts over.
 */
export function initKeycloak(): Promise<Keycloak> {
  if (window.keycloak) {
    return Promise.resolve(window.keycloak);
  }
  initPromise ??= createKeycloak().catch((error) => {
    initPromise = undefined;
    throw error;
  });
  return initPromise;
}

async function createKeycloak() {
  const address = window.location.href;
  let keycloak: Keycloak;
  try {
    keycloak = await openAdapter();
  } catch (error) {
    // The address held a sign-in answer that could not be used (it expires
    // after a minute). keycloak-js has removed it: ask once more without it.
    if (
      error instanceof KeycloakTimeoutError ||
      window.location.href === address
    )
      throw error;
    keycloak = await openAdapter();
  }

  window.keycloak = keycloak;

  return keycloak;
}

/**
 * Asks who is signed in now, with a new adapter (one can be initialised only
 * once). It never navigates, whatever the browser allows, and it is not
 * `window.keycloak` yet: the caller first checks whose session it is.
 */
export const renewKeycloak = (): Promise<Keycloak> =>
  openAdapter({ silentCheckSsoFallback: false });

async function openAdapter(options: KeycloakInitOptions = {}) {
  const keycloak = new Keycloak({
    url: 'https://auth.childbex.com/',
    realm: 'childbex',
    clientId: DASHBOARD_CLIENT_ID,
  });

  // keycloak-js arms the expiry timer of the first token while it starts, and
  // only if a handler exists by then. Without this one, an idle page would not
  // notice the end of its session. It passes on to the handler set later.
  const onFirstExpiry = () => {
    if (keycloak.onTokenExpired !== onFirstExpiry) keycloak.onTokenExpired?.();
  };
  keycloak.onTokenExpired = onFirstExpiry;

  const initialised = keycloak.init({
    onLoad: 'check-sso',
    pkceMethod: 'S256',
    silentCheckSsoRedirectUri: `${window.location.origin}/silent-check-sso.html`,
    ...options,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      initialised,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new KeycloakTimeoutError()),
          INIT_TIMEOUT_MS
        );
      }),
    ]);
  } catch (error) {
    // An answer that still arrives later belongs to nobody.
    initialised.then(
      () => keycloak.clearToken(),
      () => undefined
    );
    throw error;
  } finally {
    clearTimeout(timer);
  }

  return keycloak;
}

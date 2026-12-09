/** @jest-environment jsdom */
import { keycloakAuthHeaders } from './httpTransport';

describe('Keycloak request header validity', () => {
  const previousKeycloak = window.keycloak;

  afterEach(() => {
    window.keycloak = previousKeycloak;
  });

  const setup = (remaining: number) => {
    const auth = {
      token: 'original' as string | undefined,
      updateToken: jest.fn(async (minimum: number) => {
        if (remaining > minimum) return false;
        auth.token = 'refreshed';
        return true;
      }),
    };
    window.keycloak = auth as unknown as typeof window.keycloak;
    return auth;
  };

  it('refreshes before a long series when the existing token has 90 seconds left', async () => {
    const auth = setup(90);
    await expect(keycloakAuthHeaders(240)).resolves.toEqual({
      authorization: 'Bearer refreshed',
    });
    expect(auth.updateToken).toHaveBeenCalledTimes(1);
    expect(auth.updateToken).toHaveBeenCalledWith(240);
  });

  it('uses the current token when sufficient validity remains', async () => {
    const auth = setup(290);
    await expect(keycloakAuthHeaders(240)).resolves.toEqual({
      authorization: 'Bearer original',
    });
    expect(auth.updateToken).toHaveBeenCalledWith(240);
  });

  it('preserves the default 30-second threshold for uploads', async () => {
    const auth = setup(90);
    await expect(keycloakAuthHeaders()).resolves.toEqual({
      authorization: 'Bearer original',
    });
    expect(auth.updateToken).toHaveBeenCalledWith(30);
  });

  it('never returns a token cleared by the failed refresh', async () => {
    const auth = setup(90);
    auth.updateToken.mockImplementationOnce(async () => {
      auth.token = undefined;
      throw new Error('Refresh rejected');
    });
    await expect(keycloakAuthHeaders(240)).resolves.toEqual({});
  });
});

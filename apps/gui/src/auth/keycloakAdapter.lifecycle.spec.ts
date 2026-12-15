import Keycloak from 'keycloak-js';

const jwt = (label: string) => {
  const now = Math.floor(Date.now() / 1000);
  return `h.${Buffer.from(
    JSON.stringify({ sub: 'synthetic', sid: label, iat: now, exp: now + 3600 })
  ).toString('base64url')}.s`;
};

const response = (body: object, status = 200) =>
  ({ ok: status < 400, status, json: async () => body } as Response);

it('installed keycloak-js 26.2.1 replaces every token before its success callback and clears on HTTP 400', async () => {
  const originalFetch = globalThis.fetch;
  const initial = {
    access_token: jwt('initial-access'),
    refresh_token: jwt('initial-refresh'),
    id_token: jwt('initial-id'),
  };
  const next = {
    access_token: jwt('next-access'),
    refresh_token: jwt('next-refresh'),
    id_token: jwt('next-id'),
  };
  const fetchMock = jest
    .fn()
    .mockResolvedValueOnce(response(initial))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        })
    )
    .mockResolvedValueOnce(response({}, 400));
  let finish!: (value: Response) => void;
  globalThis.fetch = fetchMock as typeof fetch;
  try {
    const adapter = new Keycloak({
      url: 'https://identity.example.invalid',
      realm: 'synthetic',
      clientId: 'dashboard',
    });
    await adapter.init({
      token: jwt('seed-access'),
      refreshToken: jwt('seed-refresh'),
      idToken: jwt('seed-id'),
      checkLoginIframe: false,
    });
    expect([adapter.token, adapter.refreshToken, adapter.idToken]).toEqual([
      initial.access_token,
      initial.refresh_token,
      initial.id_token,
    ]);
    let settled = false;
    const callbacks: Array<{
      access?: string;
      refresh?: string;
      id?: string;
      settled: boolean;
    }> = [];
    adapter.onAuthRefreshSuccess = () =>
      callbacks.push({
        access: adapter.token,
        refresh: adapter.refreshToken,
        id: adapter.idToken,
        settled,
      });
    const pending = adapter.updateToken(-1).then(() => {
      settled = true;
    });
    await Promise.resolve();
    finish(response(next));
    await pending;
    expect(callbacks).toEqual([
      {
        access: next.access_token,
        refresh: next.refresh_token,
        id: next.id_token,
        settled: false,
      },
    ]);
    const order: string[] = [];
    adapter.onAuthLogout = () => order.push('logout');
    adapter.onAuthRefreshError = () => order.push('refresh-error');
    await expect(adapter.updateToken(-1)).rejects.toThrow();
    expect(order).toEqual(['logout', 'refresh-error']);
    expect([adapter.token, adapter.refreshToken, adapter.idToken]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

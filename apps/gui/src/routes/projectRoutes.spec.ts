import { matchRoutes } from 'react-router-dom';

jest.mock('../pages/ErrorPage/ErrorPage', () => () => null);
jest.mock('../auth/ProtectedRoute', () => ({
  ProtectedRoute: ({ children }: { children: unknown }) => children,
}));

const routesFor = (mode: 'LEGACY' | 'PROJECT_SCOPED') => {
  process.env.VITE_CHILDBEX_API_MODE = mode;
  jest.resetModules();
  return require('./appRoutes')
    .appRoutes as import('react-router-dom').RouteObject[];
};

afterAll(() => {
  delete process.env.VITE_CHILDBEX_API_MODE;
});

describe('explicit clinical route mode', () => {
  it('preserves legacy patient routes until coordinated release', () => {
    const routes = routesFor('LEGACY');
    const matches = matchRoutes(routes, '/patients/example');
    expect(matches?.some(({ route }) => route.path === '/patients/:slug')).toBe(
      true
    );
    expect(
      matchRoutes(
        routes,
        '/projects/00000000-0000-4000-8000-000000000001/patients'
      )
    ).toBeNull();
    expect(matchRoutes(routes, '/dwv')).not.toBeNull();
  });

  it('registers UUID project routes and no legacy clinical handlers in project mode', () => {
    const routes = routesFor('PROJECT_SCOPED');
    expect(matchRoutes(routes, '/projects')).not.toBeNull();
    expect(matchRoutes(routes, '/projects/archived')).not.toBeNull();
    const path = '/projects/00000000-0000-4000-8000-000000000001/patients';
    expect(matchRoutes(routes, path)?.at(-1)?.route.path).toBe(
      '/projects/:projectId/patients'
    );
    expect(matchRoutes(routes, '/patients/example')?.at(-1)?.route.path).toBe(
      '/patients/*'
    );
    expect(matchRoutes(routes, '/dwv')).not.toBeNull();
  });
});

import { Outlet, RouteObject } from 'react-router-dom';
import ErrorPage from '../pages/ErrorPage/ErrorPage';
import { LoaderData } from '../types';
import { guiRoutes } from '@libs/constants';
import { ProtectedRoute } from '../auth/ProtectedRoute';
import { guiApiMode } from '../config/apiMode';

const defaultOptions = {
  handle: {
    crumb: (data: LoaderData) => data,
  },
};

/** The app's route table (the browser router is created in routes.tsx). */
export const appRoutes: RouteObject[] = [
  {
    element: <Outlet />,
    errorElement: <ErrorPage />,
    ...defaultOptions,
    children: [
      {
        index: true,
        loader: () => ({ title: '' }),
        lazy: () => import('../pages/HomePage/HomePage'),
        ...defaultOptions,
      },
      {
        path: guiRoutes.about,
        lazy: () => import('../pages/AboutPage/AboutPage'),
        ...defaultOptions,
      },
      {
        loader: () => ({ title: 'Brief' }),
        path: guiRoutes.brief,
        lazy: () => import('../pages/BriefPage/BriefPage'),
        ...defaultOptions,
      },
      {
        loader: () => ({ title: 'Playground' }),
        path: guiRoutes.playground,
        lazy: () => import('../pages/PlaygroundPage/PlaygroundPage'),
        ...defaultOptions,
      },
      {
        path: guiRoutes.contacts,
        lazy: () => import('../pages/ContactsPage/ContactsPage'),
        ...defaultOptions,
      },
      {
        loader: () => ({ title: 'Dashboard' }),
        path: guiRoutes.dashboard,
        lazy: () => import('../pages/DashboardPage/DashboardPage'),
        ...defaultOptions,
      },
      {
        loader: () => ({ title: 'Dicom Viewer' }),
        path: guiRoutes.dwv,
        lazy: () => import('../pages/DWVPage/DWVPage'),
        ...defaultOptions,
      },
      {
        path: guiRoutes.signIn,
        lazy: () => import('../pages/SignInPage/SignInPage'),
        ...defaultOptions,
      },
      {
        path: guiRoutes.error,
        lazy: () =>
          import('../pages/ClientExpectedErrorPage/ClientExpectedErrorPage'),
        ...defaultOptions,
      },
      {
        path: guiRoutes.llm,
        ...(guiApiMode === 'LEGACY'
          ? { lazy: () => import('../pages/LLMPage/LLMPage') }
          : {
              lazy: async () => ({
                Component: (await import('../pages/ProjectsPage/ProjectsPage'))
                  .LegacyClinicalUnavailable,
              }),
            }),
        ...defaultOptions,
      },
      {
        element: (
          <ProtectedRoute>
            <Outlet />
          </ProtectedRoute>
        ),
        // loader: requireAuth,
        children:
          guiApiMode === 'PROJECT_SCOPED'
            ? [
                {
                  path: guiRoutes.projects,
                  lazy: () => import('../pages/ProjectsPage/ProjectsPage'),
                },
                {
                  path: guiRoutes.archivedProjects,
                  lazy: async () => ({
                    Component: (
                      await import('../pages/ProjectsPage/ProjectsPage')
                    ).ArchivedProjectsPage,
                  }),
                },
                ...(
                  [
                    [guiRoutes.projectPatients, 'ProjectPatientsPage'],
                    [guiRoutes.projectPatient, 'ProjectPatientPage'],
                    [guiRoutes.projectStudy, 'ProjectStudyPage'],
                    [guiRoutes.projectSeries, 'ProjectSeriesPage'],
                  ] as const
                ).map(([path, component]) => ({
                  path,
                  lazy: async () => ({
                    Component: (
                      await import('../pages/ProjectsPage/ProjectClinicalPages')
                    )[component],
                  }),
                })),
                {
                  path: '/patients/*',
                  lazy: async () => ({
                    Component: (
                      await import('../pages/ProjectsPage/ProjectsPage')
                    ).LegacyClinicalUnavailable,
                  }),
                },
              ]
            : [
                {
                  loader: () => ({ title: 'Patients' }),
                  path: guiRoutes.patients,
                  lazy: () => import('../pages/PatientsPage/PatientsPage'),
                  ...defaultOptions,
                },
                {
                  // loader: ({ params }) => ({ title: startCase(params[SERVICE_ID_KEY]) }),
                  path: guiRoutes.patient,
                  lazy: () => import('../pages/PatientPage/PatientPage'),
                  ...defaultOptions,
                },
                {
                  path: guiRoutes.patientStudy,
                  lazy: () => import('../pages/StudyPage/StudyPage'),
                  ...defaultOptions,
                },
                {
                  path: guiRoutes.patientSeries,
                  lazy: () => import('../pages/SeriesPage/SeriesPage'),
                  ...defaultOptions,
                },
                {
                  // Old bookmarks of the removed cluster page: a notice, no redirect.
                  path: guiRoutes.legacyClusterPage,
                  lazy: () =>
                    import('../pages/LegacyClusterPage/LegacyClusterPage'),
                  ...defaultOptions,
                },
              ],
      },
    ],
  },
];

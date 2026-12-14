import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  ResearchProjectStatus,
  type ResearchProjectRecord,
} from '@libs/schemas';
import {
  ArchivedProjectsPage,
  Component as ProjectsPage,
  ProjectClinicalUnavailable,
} from './ProjectsPage';

const mockProject: ResearchProjectRecord = {
  id: '00000000-0000-4000-8000-000000000001',
  slug: 'synthetic-project',
  name: 'Synthetic Project',
  description: 'Synthetic description',
  status: ResearchProjectStatus.ACTIVE,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
let mockAdmin = true;
let mockSessionKey = 'scope-admin';
let mockActive: ResearchProjectRecord[] = [mockProject];
let mockArchived: ResearchProjectRecord[] = [];
let mockListError: unknown;
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockArchive = jest.fn();
const mockRestore = jest.fn();
const mockArchivedQuery = jest.fn();
const mockGetProject = jest.fn();

jest.mock('../../auth/useAuth', () => ({
  useAuth: () => ({
    userId: 'synthetic-admin',
    sessionKey: mockSessionKey,
    canManageProjects: mockAdmin,
    canReadProjects: true,
  }),
}));
jest.mock('../../layouts', () => ({
  DefaultLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../store/apis/lib/projectApi', () => ({
  useListProjectsQuery: () => ({
    currentData: mockActive,
    isFetching: false,
    isError: !!mockListError,
    error: mockListError,
  }),
  useListArchivedProjectsQuery: (_scope: unknown, options: unknown) => {
    mockArchivedQuery(options);
    return { currentData: mockArchived, isFetching: false, isError: false };
  },
  useGetProjectQuery: (...args: unknown[]) => mockGetProject(...args),
  useCreateProjectMutation: () => [mockCreate, { isLoading: false }],
  useUpdateProjectMutation: () => [mockUpdate, { isLoading: false }],
  useArchiveProjectMutation: () => [mockArchive, { isLoading: false }],
  useRestoreProjectMutation: () => [mockRestore, { isLoading: false }],
}));

const page = (element: React.ReactNode) =>
  render(<MemoryRouter>{element}</MemoryRouter>);
const resolves = () => ({ unwrap: () => Promise.resolve(mockProject) });
beforeEach(() => {
  mockAdmin = true;
  mockSessionKey = 'scope-admin';
  mockActive = [mockProject];
  mockArchived = [];
  mockListError = undefined;
  mockCreate.mockReset().mockImplementation(resolves);
  mockUpdate.mockReset().mockImplementation(resolves);
  mockArchive.mockReset().mockImplementation(resolves);
  mockRestore.mockReset().mockImplementation(resolves);
  mockArchivedQuery.mockReset();
  mockGetProject.mockReset().mockReturnValue({
    currentData: mockProject,
    isFetching: false,
    isError: false,
  });
});

describe('Research Project management', () => {
  it('closes an obsolete edit form when authorization generation changes', () => {
    const view = page(<ProjectsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Unsaved prior-session text' },
    });
    mockSessionKey = 'scope-new-generation';
    view.rerender(
      <MemoryRouter>
        <ProjectsPage />
      </MemoryRouter>
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(
      (screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value
    ).toBe('Synthetic Project');
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('lists projects and navigates by immutable UUID', () => {
    page(<ProjectsPage />);
    expect(screen.getByText('Synthetic Project')).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Open project' }).getAttribute('href')
    ).toBe(`/projects/${mockProject.id}/patients`);
  });

  it('validates slug and creates a project with its authenticated scope', async () => {
    page(<ProjectsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    const save = screen.getByRole('button', { name: 'Create project' });
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Project slug' }), {
      target: { value: 'Invalid Slug' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'New Synthetic Project' },
    });
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Project slug' }), {
      target: { value: 'new-synthetic-project' },
    });
    fireEvent.click(save);
    await waitFor(() =>
      expect(mockCreate).toHaveBeenCalledWith({
        subject: 'synthetic-admin',
        sessionKey: 'scope-admin',
        body: {
          slug: 'new-synthetic-project',
          name: 'New Synthetic Project',
          description: null,
        },
      })
    );
  });

  it('edits metadata without allowing UUID or slug changes', async () => {
    page(<ProjectsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(
      screen
        .getByRole('textbox', { name: 'Project ID' })
        .hasAttribute('disabled')
    ).toBe(true);
    expect(
      screen
        .getByRole('textbox', { name: 'Slug (permanent)' })
        .hasAttribute('disabled')
    ).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Edited Project' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith({
        subject: 'synthetic-admin',
        sessionKey: 'scope-admin',
        projectId: mockProject.id,
        body: { name: 'Edited Project', description: 'Synthetic description' },
      })
    );
  });

  it('confirms archive and offers admin-only restore on archived list', async () => {
    const view = page(<ProjectsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect(
      screen.getByText(/Membership, review history and files remain preserved/)
    ).toBeTruthy();
    expect(mockArchive).not.toHaveBeenCalled();
    const archiveButtons = screen.getAllByRole('button', { name: 'Archive' });
    fireEvent.click(archiveButtons[archiveButtons.length - 1]);
    await waitFor(() =>
      expect(mockArchive).toHaveBeenCalledWith({
        subject: 'synthetic-admin',
        sessionKey: 'scope-admin',
        projectId: mockProject.id,
      })
    );
    view.unmount();
    mockArchived = [{ ...mockProject, status: ResearchProjectStatus.ARCHIVED }];
    page(<ArchivedProjectsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() =>
      expect(mockRestore).toHaveBeenCalledWith({
        subject: 'synthetic-admin',
        sessionKey: 'scope-admin',
        projectId: mockProject.id,
      })
    );
  });

  it('shows empty, 410 and forbidden states without project actions', () => {
    mockActive = [];
    const view = page(<ProjectsPage />);
    expect(screen.getByText(/No active projects/)).toBeTruthy();
    view.unmount();
    mockListError = { status: 410 };
    const second = page(<ProjectsPage />);
    expect(screen.getByText(/does not support Research Projects/)).toBeTruthy();
    second.unmount();
    mockListError = undefined;
    mockAdmin = false;
    mockArchived = [{ ...mockProject, status: ResearchProjectStatus.ARCHIVED }];
    page(<ArchivedProjectsPage />);
    expect(screen.getByText(/do not have access/)).toBeTruthy();
    expect(mockArchivedQuery).toHaveBeenCalledWith({ skip: true });
    expect(screen.queryByText('Synthetic Project')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  });

  it('verifies UUID context and keeps clinical hierarchy unavailable', () => {
    const renderPath = (path: string) =>
      render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route
              path="/projects/:projectId/patients"
              element={<ProjectClinicalUnavailable />}
            />
          </Routes>
        </MemoryRouter>
      );
    const view = renderPath(`/projects/${mockProject.id}/patients`);
    expect(
      screen.getByRole('heading', { name: 'Synthetic Project' })
    ).toBeTruthy();
    expect(screen.getByText('Clinical screens unavailable')).toBeTruthy();
    expect(mockGetProject).toHaveBeenCalledWith(
      {
        projectId: mockProject.id,
        subject: 'synthetic-admin',
        sessionKey: 'scope-admin',
      },
      { skip: false }
    );
    view.unmount();
    mockGetProject.mockClear();
    renderPath('/projects/not-a-uuid/patients');
    expect(screen.getByText('Project unavailable.')).toBeTruthy();
    expect(mockGetProject).toHaveBeenCalledWith(
      {
        projectId: 'not-a-uuid',
        subject: 'synthetic-admin',
        sessionKey: 'scope-admin',
      },
      { skip: true }
    );
  });
});

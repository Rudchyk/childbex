/**
 * The public viewer has no clinical review context (Issue #70): whoever is
 * signed in, local files are only viewed. It never gets context actions
 * (so the browser's own menu stays and no vote can be made from it).
 */
import { render } from '@testing-library/react';
import { Component as DWVPage } from './DWVPage';

let mockViewerProps: Record<string, unknown> | undefined;

jest.mock('../../components', () => ({
  DicomViewer: (props: Record<string, unknown>) => {
    mockViewerProps = props;
    return null;
  },
}));
jest.mock('../../layouts', () => ({
  DefaultLayout: ({ children }: { children: unknown }) => children,
}));
jest.mock('../../templates', () => ({
  PageTmpl: ({ children }: { children: unknown }) => children,
}));
// A signed-in Doctor (as a reviewer could be on /dwv).
jest.mock('../../auth/useAuth', () => ({
  useAuth: () => ({ userId: 'sub-doctor', isDoctor: true, isAdmin: true, hasRole: () => true }),
}));

it('/dwv: a standalone viewer of local files, without context actions', () => {
  render(<DWVPage />);
  expect(mockViewerProps?.isClean).toBe(true);
  expect(mockViewerProps?.renderContextActions).toBeUndefined();
  expect(mockViewerProps?.list).toBeUndefined();
});

import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { NavMenu } from './NavMenu';

jest.mock('../../../config/apiMode', () => ({ guiApiMode: 'PROJECT_SCOPED' }));
jest.mock('../../../auth/useAuth', () => ({
  useAuth: () => ({ authenticated: true }),
}));

describe('project-mode navigation', () => {
  it('uses Projects on desktop and mobile without exposing legacy clinical links', () => {
    render(
      <MemoryRouter>
        <NavMenu />
      </MemoryRouter>
    );
    expect(screen.getAllByRole('link', { name: 'Projects' })).toHaveLength(1);
    expect(screen.queryByRole('link', { name: 'Patients' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'LLM' })).toBeNull();
    expect(screen.getAllByRole('link', { name: 'DWV' })).toHaveLength(1);
    fireEvent.click(
      screen.getByRole('button', { name: 'account of current user' })
    );
    expect(screen.getAllByRole('link', { name: 'Projects' })).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: 'DWV' })).toHaveLength(2);
  });
});

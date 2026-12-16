/** Issue #114: the window that signs in again for a page with unsaved work. */
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Component as SignInPage } from './SignInPage';

const mockAnnounce = jest.fn();
let mockAuth: Record<string, unknown>;
jest.mock('../../auth/signInWindow', () => ({ announceSignIn: () => mockAnnounce() }));
jest.mock('../../auth/useAuth', () => ({ useAuth: () => mockAuth }));

const close = jest.fn();
const page = `${window.location.origin}/sign-in`;
const show = (auth: Record<string, unknown>, path = '/sign-in') => {
  mockAuth = { phase: 'ready', authenticated: false, login: jest.fn(), logout: jest.fn(), retry: jest.fn(), ...auth };
  render(
    <MemoryRouter initialEntries={[path]}>
      <SignInPage />
    </MemoryRouter>
  );
};
beforeEach(() => {
  jest.clearAllMocks();
  window.close = close;
});

it('signs in and comes back to itself', () => {
  show({});
  expect(mockAuth.login).toHaveBeenCalledWith({ redirectUri: page });
  expect(mockAnnounce).not.toHaveBeenCalled();
});

it('signed in: tells the waiting page and closes', () => {
  show({ authenticated: true });
  expect(mockAnnounce).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/You can close this window/)).toBeTruthy();
});

it('switching accounts ends the current session first and announces nothing', () => {
  show({ authenticated: true }, '/sign-in?switch=1');
  expect(mockAuth.logout).toHaveBeenCalledWith(page);
  expect(mockAnnounce).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it('offers another try when Keycloak did not answer', () => {
  show({ phase: 'unavailable' });
  expect(mockAuth.login).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(mockAuth.retry).toHaveBeenCalledTimes(1);
});

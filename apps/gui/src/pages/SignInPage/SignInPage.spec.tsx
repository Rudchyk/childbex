/** Issue #114: the window that signs in again for a page with unsaved work. */
import { act, fireEvent, render, screen } from '@testing-library/react';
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

it('a logout that does not get through can be repeated, one at a time, and starts no sign-in (F114-2)', () => {
  jest.useFakeTimers();
  try {
    show({ phase: 'signingOut' }, '/sign-in?switch=1');
    const again = () => screen.queryByRole('button', { name: 'Sign out again' });
    const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms));
    expect(screen.getByText(/Signing out/)).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(again()).toBeNull();
    wait(5000);
    fireEvent.click(again() as HTMLElement);
    expect(mockAuth.logout).toHaveBeenCalledTimes(1);
    expect(mockAuth.logout).toHaveBeenCalledWith(page);
    // The new attempt gets the same time before another one is offered.
    expect(again()).toBeNull();
    wait(4999);
    expect(again()).toBeNull();
    wait(1);
    expect(again()).toBeTruthy();
    expect(mockAuth.login).not.toHaveBeenCalled();
    expect(mockAnnounce).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

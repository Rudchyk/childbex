/**
 * Focus mode with real MUI dialogs, menus, tooltips and notifications
 * (Issue #69, fallback without the Fullscreen API, as in jsdom): the page
 * under the viewer takes no keyboard focus, what MUI renders in `body`
 * stays usable, Escape closes an open dialog or menu before focus mode, and
 * exiting restores the keyboard focus.
 */
import { useRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Button, Dialog, DialogTitle, Menu, MenuItem, Tooltip } from '@mui/material';
import { SnackbarProvider, useSnackbar } from 'notistack';
import { useFocusMode } from './DicomViewer.focus';

const Page = () => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const focusMode = useFocusMode(rootRef, () => null);
  const [dialog, setDialog] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const { enqueueSnackbar } = useSnackbar();
  return (
    <div>
      <header>
        <a href="#home">Page link</a>
      </header>
      <main>
        <div ref={rootRef} data-testid="viewer" data-focus-mode={focusMode.isFocus}>
          <button type="button" onClick={focusMode.toggle}>
            Focus mode
          </button>
          <button type="button" onClick={() => setDialog(true)}>
            Tags
          </button>
          <button type="button" onClick={(event) => setMenu(event.currentTarget)}>
            Options
          </button>
          <Tooltip title="Hide review panel" open>
            <button type="button">Panel</button>
          </Tooltip>
          <button
            type="button"
            onClick={() =>
              enqueueSnackbar('Vote saved', {
                action: () => <button type="button">Undo</button>,
              })
            }
          >
            Vote
          </button>
          <Dialog open={dialog} onClose={() => setDialog(false)}>
            <DialogTitle>DICOM Tags</DialogTitle>
            <Button>In dialog</Button>
          </Dialog>
          <Menu open={!!menu} anchorEl={menu} onClose={() => setMenu(null)}>
            <MenuItem>Option</MenuItem>
          </Menu>
        </div>
      </main>
      <footer>
        <a href="#terms">Footer link</a>
      </footer>
    </div>
  );
};

const viewer = () => screen.getByTestId('viewer');
const focusToggle = () => screen.getByRole('button', { name: 'Focus mode' });
const pressEscape = (target: Element) => fireEvent.keyDown(target, { key: 'Escape' });

beforeEach(() => {
  window.scrollTo = jest.fn(); // not in jsdom
});

describe('focus mode with MUI (Issue #69)', () => {
  const enterFocus = () => {
    render(
      <SnackbarProvider>
        <Page />
      </SnackbarProvider>
    );
    focusToggle().focus();
    fireEvent.click(focusToggle());
    expect(viewer().dataset.focusMode).toBe('true');
  };

  it('the page under the viewer takes no keyboard focus; the viewer, tooltips and notifications do', async () => {
    enterFocus();
    expect(screen.getByText('Page link').closest('[inert]')).not.toBeNull();
    expect(screen.getByText('Footer link').closest('[inert]')).not.toBeNull();
    expect(viewer().closest('[inert]')).toBeNull();
    expect(screen.getByRole('tooltip').closest('[inert]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Vote' }));
    const undo = await screen.findByRole('button', { name: 'Undo' });
    expect(undo.closest('[inert]')).toBeNull();
    undo.focus();
    expect(document.activeElement).toBe(undo);

    fireEvent.click(focusToggle());
    expect(viewer().dataset.focusMode).toBe('false');
    expect(screen.getByText('Page link').closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(focusToggle());
  });

  it('Escape closes the dialog first, then exits focus mode; focus goes back', async () => {
    enterFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Tags' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.closest('[inert]')).toBeNull();
    await waitFor(() =>
      expect(dialog.closest('.MuiModal-root')?.contains(document.activeElement)).toBe(true)
    );

    pressEscape(dialog);
    // Gone once its closing transition ended (until then Escape is its).
    await waitFor(() => expect(document.querySelector('.MuiModal-root')).toBeNull());
    expect(viewer().dataset.focusMode).toBe('true');

    // Escape again (focus back in the viewer): focus mode.
    pressEscape(document.activeElement ?? document.body);
    expect(viewer().dataset.focusMode).toBe('false');
    expect(document.activeElement).toBe(focusToggle());
  });

  it('Escape with the dialog open but focus left in the viewer still closes only the dialog', async () => {
    enterFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Tags' }));
    await screen.findByRole('dialog');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(viewer().dataset.focusMode).toBe('true');
  });

  it('Escape closes the menu first, then exits focus mode', async () => {
    enterFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    const menu = await screen.findByRole('menu');
    expect(menu.closest('[inert]')).toBeNull();

    pressEscape(menu);
    await waitFor(() => expect(document.querySelector('.MuiModal-root')).toBeNull());
    expect(viewer().dataset.focusMode).toBe('true');

    pressEscape(document.activeElement ?? document.body);
    expect(viewer().dataset.focusMode).toBe('false');
  });
});

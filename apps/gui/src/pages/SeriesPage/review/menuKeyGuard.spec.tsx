import { fireEvent, render, screen } from '@testing-library/react';
import { Menu, MenuItem } from '@mui/material';
import { useModifiedKeyActivationGuard } from './menuKeyGuard';

/** A real MUI menu, as the review menu uses it: two actions. */
const Harness = ({ onVote, onDiscard }: { onVote: () => void; onDiscard: () => void }) => {
  const guard = useModifiedKeyActivationGuard();
  return (
    <Menu open anchorReference="anchorPosition" anchorPosition={{ top: 0, left: 0 }} {...guard}>
      <MenuItem onClick={onVote}>Abnormal</MenuItem>
      <MenuItem onClick={onDiscard}>Discard the unsaved changes</MenuItem>
    </Menu>
  );
};

const setup = () => {
  const onVote = jest.fn();
  const onDiscard = jest.fn();
  render(<Harness onVote={onVote} onDiscard={onDiscard} />);
  const vote = screen.getByRole('menuitem', { name: 'Abnormal' });
  const discard = screen.getByRole('menuitem', { name: 'Discard the unsaved changes' });
  return { onVote, onDiscard, vote, discard };
};

const MODIFIERS = [{ ctrlKey: true }, { metaKey: true }, { altKey: true }] as const;
const SPACE = { key: ' ', code: 'Space' };
const ENTER = { key: 'Enter', code: 'Enter' };

describe('menu items: a modified Space or Enter never activates them (issue #82)', () => {
  it.each(MODIFIERS)('Space with %o held activates nothing (vote or discard)', (modifier) => {
    const { onVote, onDiscard, vote, discard } = setup();
    for (const item of [vote, discard]) {
      item.focus();
      fireEvent.keyDown(item, { ...SPACE, ...modifier });
      fireEvent.keyUp(item, { ...SPACE, ...modifier });
    }
    expect(onVote).not.toHaveBeenCalled();
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it.each(MODIFIERS)('Enter with %o held activates nothing', (modifier) => {
    const { onVote, onDiscard, vote, discard } = setup();
    fireEvent.keyDown(vote, { ...ENTER, ...modifier });
    fireEvent.keyDown(discard, { ...ENTER, ...modifier });
    expect(onVote).not.toHaveBeenCalled();
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it.each(MODIFIERS)('%o released before Space: the gesture stays refused', (modifier) => {
    const { onVote, vote } = setup();
    vote.focus();
    fireEvent.keyDown(vote, { ...SPACE, ...modifier });
    // The modifier goes up first; Space auto-repeats, then goes up alone.
    fireEvent.keyDown(vote, { ...SPACE, repeat: true });
    fireEvent.keyUp(vote, SPACE);
    expect(onVote).not.toHaveBeenCalled();
  });

  it.each(MODIFIERS)('%o released while Enter is held: its auto-repeat activates nothing (vote or discard; F3)', (modifier) => {
    const { onVote, onDiscard, vote, discard } = setup();
    for (const item of [vote, discard]) {
      fireEvent.keyDown(item, { ...ENTER, ...modifier });
      // The modifier goes up first; Enter auto-repeats, then goes up.
      fireEvent.keyDown(item, { ...ENTER, repeat: true });
      fireEvent.keyDown(item, { ...ENTER, repeat: true });
      fireEvent.keyUp(item, ENTER);
    }
    expect(onVote).not.toHaveBeenCalled();
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('after a refused Enter gesture, a plain Enter activates again; a lost keyup does not refuse it', () => {
    const { onVote, vote } = setup();
    fireEvent.keyDown(vote, { ...ENTER, ctrlKey: true });
    fireEvent.keyUp(vote, ENTER);
    fireEvent.keyDown(vote, ENTER);
    expect(onVote).toHaveBeenCalledTimes(1);
    // A modified Enter whose keyup never came (focus left): the next press counts.
    fireEvent.keyDown(vote, { ...ENTER, altKey: true });
    fireEvent.keyDown(vote, ENTER);
    expect(onVote).toHaveBeenCalledTimes(2);
  });

  it('a plain Enter held down still acts as before (its own auto-repeat untouched)', () => {
    const { onVote, vote } = setup();
    fireEvent.keyDown(vote, ENTER);
    fireEvent.keyDown(vote, { ...ENTER, repeat: true });
    expect(onVote).toHaveBeenCalledTimes(2);
  });

  it('a modifier pressed while Space is held: its keyup is refused', () => {
    const { onVote, vote } = setup();
    fireEvent.keyDown(vote, SPACE);
    fireEvent.keyUp(vote, { ...SPACE, ctrlKey: true });
    expect(onVote).not.toHaveBeenCalled();
  });

  it('after a refused gesture, a plain Space activates again (one gesture each)', () => {
    const { onVote, vote } = setup();
    fireEvent.keyDown(vote, { ...SPACE, ctrlKey: true });
    fireEvent.keyUp(vote, { ...SPACE, ctrlKey: true });
    fireEvent.keyDown(vote, SPACE);
    fireEvent.keyUp(vote, SPACE);
    expect(onVote).toHaveBeenCalledTimes(1);
  });

  it('a modified keydown whose keyup never came (focus left) does not refuse the next plain Space', () => {
    const { onVote, vote } = setup();
    fireEvent.keyDown(vote, { ...SPACE, ctrlKey: true });
    fireEvent.keyDown(vote, SPACE);
    fireEvent.keyUp(vote, SPACE);
    expect(onVote).toHaveBeenCalledTimes(1);
  });

  it('plain Space, plain Enter and a click still activate; Shift is not a shortcut here', () => {
    const { onVote, onDiscard, vote, discard } = setup();
    fireEvent.keyDown(vote, SPACE);
    fireEvent.keyUp(vote, SPACE);
    fireEvent.keyDown(discard, ENTER);
    fireEvent.click(vote);
    fireEvent.keyDown(vote, { ...SPACE, shiftKey: true });
    fireEvent.keyUp(vote, { ...SPACE, shiftKey: true });
    expect(onVote).toHaveBeenCalledTimes(3);
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it('arrow keys still move between the items', () => {
    const { vote, discard } = setup();
    vote.focus();
    fireEvent.keyDown(vote, { key: 'ArrowDown', code: 'ArrowDown' });
    expect(document.activeElement).toBe(discard);
    fireEvent.keyDown(discard, { key: 'ArrowUp', code: 'ArrowUp' });
    expect(document.activeElement).toBe(vote);
  });
});

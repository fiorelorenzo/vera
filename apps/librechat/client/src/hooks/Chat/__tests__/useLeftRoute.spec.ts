import { renderHook } from '@testing-library/react';
import useLeftRoute from '../useLeftRoute';

const render = (routed: string | undefined, held: string | null) =>
  renderHook((props) => useLeftRoute(props.routed, props.held), {
    initialProps: { routed, held },
  });

describe('useLeftRoute', () => {
  it('is left once the pane moves off the chat of the address, as after a delete', () => {
    const { result, rerender } = render('a', 'a');
    expect(result.current).toBe(false);
    rerender({ routed: 'a', held: 'new' });
    expect(result.current).toBe(true);
    rerender({ routed: 'new', held: 'new' });
    expect(result.current).toBe(false);
  });

  it('is not left while the pane has yet to reach the chat of the address, as in history navigation', () => {
    const { result, rerender } = render('a', 'a');
    rerender({ routed: 'b', held: 'a' });
    expect(result.current).toBe(false);
    rerender({ routed: 'b', held: 'b' });
    rerender({ routed: 'a', held: 'b' });
    expect(result.current).toBe(false);
  });

  it('is not left on a cold load, before the pane holds anything', () => {
    const { result } = render('a', null);
    expect(result.current).toBe(false);
  });
});

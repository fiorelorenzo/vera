import { composerRect } from '../SpendChip';

describe('composerRect', () => {
  const rect = (top: number) => ({ top }) as DOMRect;

  it('anchors the details to the whole composer card so they open above its field', () => {
    document.body.innerHTML = '<form id="card"><div><button id="chip"></button></div></form>';
    const card = document.getElementById('card') as HTMLElement;
    const chip = document.getElementById('chip') as HTMLElement;
    card.getBoundingClientRect = () => rect(700);
    chip.getBoundingClientRect = () => rect(800);

    expect(composerRect(chip)?.top).toBe(700);
  });

  it('anchors to the chip itself when no card surrounds it, and to nothing before it mounts', () => {
    document.body.innerHTML = '<button id="chip"></button>';
    const chip = document.getElementById('chip') as HTMLElement;
    chip.getBoundingClientRect = () => rect(800);

    expect(composerRect(chip)?.top).toBe(800);
    expect(composerRect(null)).toBeNull();
  });
});

import { parseBrowserReturned } from '../browserReturned';

const header =
  'The person handed a browser back to you. Take a new snapshot before you act on it, then carry on with the task.\n';

describe('parseBrowserReturned', () => {
  it('reads the browser the head resumed the turn for', () => {
    const text = `${header}${JSON.stringify({ kind: 'browser_returned', browser: 'Main', profile: 'main' })}`;
    expect(parseBrowserReturned(text)).toEqual({ browser: 'Main' });
  });

  it('leaves a person quoting the line, or a broken payload, as their own message', () => {
    expect(parseBrowserReturned(`I saw this: ${header}{}`)).toBeNull();
    expect(parseBrowserReturned(`${header}not json`)).toBeNull();
    expect(parseBrowserReturned(`${header}{"kind":"browser_returned"}`)).toBeNull();
    expect(
      parseBrowserReturned(`${header}{"kind":"browser_returned","browser":"Main"}\nand more`),
    ).toBeNull();
    expect(parseBrowserReturned('')).toBeNull();
  });
});

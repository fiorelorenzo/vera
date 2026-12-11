import {
  cancelPlan,
  canAdvance,
  checkSite,
  nextSite,
  readWizard,
  siteHost,
  summary,
  withDone,
  withoutSite,
  writeWizard,
} from '../browsers/wizardModel';
import type { WizardState } from '../browsers/wizardModel';
import type { BrowserProfile } from '../useBrowsers';

const at = (query: string) => readWizard(new URLSearchParams(query));
const accounts = (list: BrowserProfile['accounts']) => list;

describe('the profile wizard keeps its state in the address', () => {
  it('resumes on the step, the sites, the profile and what was finished after a reload', () => {
    const asked = new URLSearchParams(
      'area=browsers&add=profile&step=sign-in&name=Work%20Google&site=google.com&site=github.com&profile=work-google&fresh=1&done=google.com',
    );
    const state = readWizard(asked);
    expect(state).toEqual({
      step: 'sign-in',
      name: 'Work Google',
      purpose: '',
      owner: '',
      sites: ['google.com', 'github.com'],
      profile: 'work-google',
      fresh: true,
      done: ['google.com'],
    });
    // Writing it back keeps the area and gives the same state again.
    const written = writeWizard(asked, state);
    expect(written.get('area')).toBe('browsers');
    expect(readWizard(written)).toEqual(state);
  });

  it('keeps the owner an administrator chose, lowercase, and drops one that is not an address', () => {
    expect(at('add=profile&owner=Giulia@Example.com').owner).toBe('giulia@example.com');
    expect(at('add=profile&owner=not-an-address').owner).toBe('');
    const written = writeWizard(new URLSearchParams(), {
      ...at('add=profile'),
      owner: 'giulia@example.com',
    });
    expect(written.get('owner')).toBe('giulia@example.com');
  });

  it('never lands past what exists: no profile or no site sends it back to the first step', () => {
    expect(at('add=profile&step=check&site=google.com').step).toBe('sites');
    expect(at('add=profile&step=sign-in&profile=work-google').step).toBe('sites');
    expect(at('add=profile&step=done&profile=work-google').step).toBe('done');
    expect(at('add=profile&step=nonsense').step).toBe('sites');
  });

  it('drops what is not a site or a profile name, and a finished site that is no longer chosen', () => {
    const state = at(
      'add=profile&step=sign-in&site=https://www.GitHub.com/login&site=not%20a%20site&site=github.com&profile=Bad_Name&done=linear.app',
    );
    expect(state.sites).toEqual(['github.com']);
    expect(state.profile).toBeNull();
    expect(state.fresh).toBe(false);
    expect(state.done).toEqual([]);
  });

  it('takes a typed address as a host', () => {
    expect(siteHost('https://www.linear.app/login?x=1')).toBe('linear.app');
    expect(siteHost(' Example.COM ')).toBe('example.com');
    expect(siteHost('javascript:alert(1)')).toBeNull();
    expect(siteHost('localhost')).toBeNull();
  });

  it('needs a name and a site before the profile is made, and goes through the sites in order', () => {
    expect(canAdvance(at('add=profile&step=sites&name=Work&site=google.com'))).toBe(true);
    expect(canAdvance(at('add=profile&step=sites&name=Work'))).toBe(false);
    expect(canAdvance(at('add=profile&step=sites&name=9&site=google.com'))).toBe(false);
    let state = at('add=profile&step=sign-in&site=google.com&site=github.com&profile=work');
    expect(nextSite(state)).toBe('google.com');
    state = withDone(state, 'google.com');
    expect(nextSite(state)).toBe('github.com');
    state = withoutSite(state, 'google.com');
    expect(state.done).toEqual([]);
  });
});

describe('cancelling', () => {
  const base: WizardState = {
    step: 'sign-in',
    name: '',
    purpose: '',
    owner: '',
    sites: ['google.com'],
    profile: 'work',
    fresh: true,
    done: [],
  };

  it('leaves at once while nothing was created, and offers removal once this wizard made the profile', () => {
    expect(cancelPlan({ ...base, step: 'sites', profile: null, fresh: false })).toEqual({
      offerRemoval: false,
      profile: null,
    });
    expect(cancelPlan(base)).toEqual({ offerRemoval: true, profile: 'work' });
    expect(cancelPlan({ ...base, step: 'check' })).toEqual({ offerRemoval: true, profile: 'work' });
  });

  it('never offers to remove a browser that was there before the wizard opened on it', () => {
    expect(cancelPlan({ ...base, fresh: false })).toEqual({ offerRemoval: false, profile: null });
  });
});

describe('what the browser says of a site', () => {
  it('is verified only where the account was read, looks signed in where only a session was seen, and none otherwise', () => {
    const list = accounts([
      { label: 'Google (me@example.com)', host: 'google.com', source: 'detected' },
      { label: 'GitHub', host: 'github.com', source: 'detected' },
      { label: 'acme.io', host: 'acme.io', source: 'detected', unknown: true },
    ]);
    expect(checkSite('google.com', list).kind).toBe('verified');
    expect(checkSite('github.com', list).kind).toBe('looks');
    expect(checkSite('app.acme.io', list).kind).toBe('looks');
    expect(checkSite('linear.app', list).kind).toBe('none');
  });

  it('counts a hand confirmation, and a site that is only confirmed is a note, not a sign-in the browser saw', () => {
    const confirmed = accounts([
      { label: 'GitHub', host: 'github.com', source: 'detected' },
      { label: 'github.com (octo)', host: 'github.com', source: 'confirmed' },
      { label: 'linear.app', host: 'linear.app', source: 'confirmed' },
    ]);
    expect(checkSite('github.com', confirmed).kind).toBe('confirmed');
    expect(checkSite('linear.app', confirmed).kind).toBe('confirmed');
    const state = at('add=profile&step=done&site=github.com&site=x.com&profile=work');
    expect(summary(state, confirmed)).toEqual({ signedIn: ['github.com'], missing: ['x.com'] });
  });
});

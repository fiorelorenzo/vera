const fs = require('fs');
const os = require('os');
const path = require('path');
const { keepSentEndpoints } = require('../tenantPushLedger');

describe('the pushes not yet closed, once a device is gone', () => {
  let dir;
  const tag = (name) => path.join(dir, 'sent-tags', `${name}.json`);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-ledger-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps only the subscribed devices, and no file for a tag none is left of', () => {
    fs.mkdirSync(path.join(dir, 'sent-tags'));
    fs.writeFileSync(tag('both'), JSON.stringify({ at: 1, endpoints: ['ada', 'bea'] }));
    fs.writeFileSync(tag('hers'), JSON.stringify({ at: 2, endpoints: ['ada'] }));

    keepSentEndpoints(dir, new Set(['bea']));

    expect(JSON.parse(fs.readFileSync(tag('both'), 'utf8'))).toEqual({ at: 1, endpoints: ['bea'] });
    expect(fs.readdirSync(path.join(dir, 'sent-tags'))).toEqual(['both.json']);
  });

  it('has nothing to do where nothing was ever pushed', () => {
    expect(() => keepSentEndpoints(dir, new Set())).not.toThrow();
  });
});

const express = require('express');
const cookieParser = require('cookie-parser');
const request = require('supertest');

const mockCall = jest.fn();

jest.mock('@librechat/api', () => ({
  personLanguage: () => 'it',
  shouldUseSecureCookie: () => true,
}));
jest.mock('~/server/services/tenantGithubCalls', () => ({
  githubAvailable: () => true,
  githubCall: (...args) => mockCall(...args),
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!req.get('x-user')) return res.sendStatus(401);
    req.user = { id: req.get('x-user') };
    next();
  },
}));

const app = express().use(cookieParser()).use('/api/tenant/github', require('../tenantGithub'));

beforeEach(() => mockCall.mockReset());

it('keeps the binding of a sign-in in the browser alone, and gives it back with GitHub’s answer', async () => {
  mockCall.mockResolvedValue({
    status: 200,
    body: { url: 'https://github.com/login/oauth/authorize?state=s', binding: 'secret-binding' },
  });
  const started = await request(app)
    .post('/api/tenant/github/sign-in')
    .set('x-user', 'ada')
    .send({ returnTo: '/projects/x' })
    .expect(200);
  expect(JSON.stringify(started.body)).not.toContain('secret-binding');
  const [cookie] = started.headers['set-cookie'];
  expect(cookie).toMatch(/HttpOnly/);
  expect(cookie).toMatch(/SameSite=Lax/);
  mockCall.mockResolvedValue({ status: 200, body: { returnTo: '/projects/x' } });
  const back = await request(app)
    .get('/api/tenant/github/callback?state=s&code=c')
    .set('Cookie', cookie.split(';')[0])
    .expect(302);
  expect(back.headers.location).toBe('/projects/x');
  expect(mockCall).toHaveBeenLastCalledWith(null, 'POST', '/v1/github/callback', {
    state: 's',
    code: 'c',
    binding: 'secret-binding',
  });
});

it('never redirects a callback off the head, and says in the person’s language when it failed', async () => {
  mockCall.mockResolvedValue({ status: 200, body: { returnTo: '//elsewhere.example.test/' } });
  await request(app).get('/api/tenant/github/callback?state=s&code=c').expect(502);
  mockCall.mockResolvedValue({ status: 403, body: { code: 'stale_flow' } });
  const failed = await request(app).get('/api/tenant/github/app/callback?state=s').expect(403);
  expect(failed.text).toContain('Non è stato possibile');
});

it('asks nothing for a request with no session, and takes a link’s target from the path', async () => {
  await request(app)
    .get('/api/tenant/github/projects/' + 'a'.repeat(24))
    .expect(401);
  expect(mockCall).not.toHaveBeenCalled();
  mockCall.mockResolvedValue({ status: 200, body: {} });
  await request(app)
    .post(`/api/tenant/github/projects/${'a'.repeat(24)}`)
    .set('x-user', 'ada')
    .send({ repositoryId: 5, branch: 'main', project: 'b'.repeat(24) })
    .expect(200);
  expect(mockCall).toHaveBeenLastCalledWith({ id: 'ada' }, 'POST', '/v1/repositories', {
    project: 'a'.repeat(24),
    repositoryId: 5,
    branch: 'main',
    folder: undefined,
  });
});

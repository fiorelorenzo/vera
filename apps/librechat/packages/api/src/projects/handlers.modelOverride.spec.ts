import type { Request, Response } from 'express';
import { createProjectHandlers } from './handlers';

jest.mock('@librechat/data-schemas', () => ({
  isValidObjectIdString: (value: string) => /^[a-f0-9]{24}$/.test(value),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const PROJECT_ID = 'a'.repeat(24);

type FakeRes = {
  statusCode: number;
  body: unknown;
  status: (code: number) => FakeRes;
  json: (body: unknown) => FakeRes;
};

function makeRes(): FakeRes & Response {
  const res: FakeRes = {
    statusCode: 0,
    body: undefined,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(body) {
      res.body = body;
      return res;
    },
  };
  return res as unknown as FakeRes & Response;
}

function makeReq(body: Record<string, unknown>) {
  return { user: { id: 'u1' }, params: { projectId: PROJECT_ID }, body } as unknown as Request;
}

const deps = () => ({
  listChatProjects: jest.fn(),
  createChatProject: jest.fn(),
  getChatProject: jest.fn(),
  updateChatProject: jest.fn(async (_user: string, _id: string, input: object) => ({
    _id: PROJECT_ID,
    name: 'P',
    ...input,
  })),
  deleteChatProject: jest.fn(),
  assignConversationToProject: jest.fn(),
});

describe("a project's default model (LOR-703)", () => {
  it('passes a model the check accepts to the update, trimmed', async () => {
    const d = deps();
    const check = jest.fn(() => null);
    const res = makeRes();

    await createProjectHandlers(d as never, { checkModelOverride: check }).updateProject(
      makeReq({ modelOverride: ' openai/gpt-5 ' }) as never,
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(check).toHaveBeenCalledWith(expect.anything(), 'openai/gpt-5');
    expect(d.updateChatProject).toHaveBeenCalledWith(
      'u1',
      PROJECT_ID,
      { modelOverride: 'openai/gpt-5' },
      undefined,
    );
  });

  it('answers 403 and stores nothing when the check refuses', async () => {
    const d = deps();
    const res = makeRes();

    await createProjectHandlers(d as never, {
      checkModelOverride: async () => 'This model is not available to you.',
    }).updateProject(makeReq({ modelOverride: 'openai/gpt-5' }) as never, res);

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({
      error: 'model_not_allowed',
      message: 'This model is not available to you.',
    });
    expect(d.updateChatProject).not.toHaveBeenCalled();
  });

  it('clears the model with null without asking the check', async () => {
    const d = deps();
    const check = jest.fn(() => 'refused');
    const res = makeRes();

    await createProjectHandlers(d as never, { checkModelOverride: check }).updateProject(
      makeReq({ modelOverride: null }) as never,
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(check).not.toHaveBeenCalled();
    expect(d.updateChatProject).toHaveBeenCalledWith(
      'u1',
      PROJECT_ID,
      { modelOverride: null },
      undefined,
    );
  });

  it('answers 400 for a value that is neither a string nor null', async () => {
    const d = deps();
    const res = makeRes();

    await createProjectHandlers(d as never).updateProject(
      makeReq({ modelOverride: 7 }) as never,
      res,
    );

    expect(res.statusCode).toBe(400);
    expect(d.updateChatProject).not.toHaveBeenCalled();
  });

  it('leaves the model alone when the body does not mention it', async () => {
    const d = deps();
    const res = makeRes();

    await createProjectHandlers(d as never).updateProject(
      makeReq({ name: 'Renamed' }) as never,
      res,
    );

    expect(d.updateChatProject).toHaveBeenCalledWith(
      'u1',
      PROJECT_ID,
      { name: 'Renamed' },
      undefined,
    );
  });
});

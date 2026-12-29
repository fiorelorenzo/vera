/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Refusing them").
 *
 * A request during which a query was refused for naming no owner is answered with that failure, whatever its handler made of
 * the error: many catch it and send what they have, and an empty list reads as the person's data being gone. An answer
 * already on its way (a stream, a file) is left to end with its own error.
 */
import { isOwnerRefusalOn, OWNER_REFUSAL, watchOwnerRefusals } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';

export function answerOwnerRefusals(_req: Request, res: Response, next: NextFunction): void {
  if (!isOwnerRefusalOn()) {
    next();
    return;
  }
  const seen = { refused: false };
  const send = res.send;
  res.send = function (this: Response, body?: unknown): Response {
    if (!seen.refused || this.headersSent) {
      return send.call(this, body);
    }
    this.send = send;
    return this.status(500).json({ code: 'OWNER_UNNAMED', message: OWNER_REFUSAL });
  };
  watchOwnerRefusals(seen, next);
}

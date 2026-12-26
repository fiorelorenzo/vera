/** A refused operation: `say` is told to the voice or the person, `status` is what the HTTP API answers, `code` what a page tells apart. */
export class PlanError extends Error {
  constructor(say, status = 400, code) {
    super(say);
    this.name = "PlanError";
    this.status = status;
    this.code = code;
  }
}

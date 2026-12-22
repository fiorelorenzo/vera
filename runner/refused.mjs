/**
 * The run is not started: `differences` says what omp would have run with that nobody asked for, and `sentences` the same as a person reads it,
 * where they differ (`compile.mjs`, whose settings are changed from a page that shows no key).
 */
export class RunRefused extends Error {
  constructor(differences, sentences = differences) {
    super(`the run is refused: ${differences.join("; ")}`);
    this.name = "RunRefused";
    this.differences = differences;
    this.sentences = sentences;
  }
}

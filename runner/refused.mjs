/** The run is not started: `differences` says what omp would have run with that nobody asked for. */
export class RunRefused extends Error {
  constructor(differences) {
    super(`the run is refused: ${differences.join("; ")}`);
    this.name = "RunRefused";
    this.differences = differences;
  }
}

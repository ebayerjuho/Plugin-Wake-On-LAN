/** A failure the caller should see as a 400. */
export class PowerError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

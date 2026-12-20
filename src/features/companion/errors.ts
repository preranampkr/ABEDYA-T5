/** A refusal from the companion API (or the demo source), with the server's code. */
export class CompanionError extends Error {
  readonly status: number
  readonly code: string | null
  readonly details: unknown
  constructor(message: string, status: number, code: string | null, details: unknown) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

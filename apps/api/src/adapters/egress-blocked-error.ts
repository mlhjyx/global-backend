export class EgressBlockedError extends Error {
  constructor(public readonly code: string) {
    super('URL blocked');
    this.name = 'EgressBlockedError';
  }
}

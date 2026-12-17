/** What the engine refuses with: a scenario that doesn't load, a run that isn't there, a flow that doesn't hold. */
export class FlowError extends Error {
  override name = 'FlowError';
}

/** A missing run is a command refusal, distinct from an invalid configuration. */
export class RunMissing extends FlowError {
  override name = 'RunMissing';

  constructor(redactedName: string) {
    super(`Прогона ${redactedName} нет.`);
  }
}

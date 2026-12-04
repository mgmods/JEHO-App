/**
 * Coordinates process-local schema work after the central additive bootstrap.
 *
 * The database advisory lock remains the cross-instance authority. This queue
 * prevents modules in one Nest process from exhausting the small PostgreSQL
 * pool by attempting independent DDL bootstraps at the same time.
 */
let finishInitialBootstrap!: () => void;
let initialBootstrapFinished = false;

const initialBootstrap = new Promise<void>((resolve) => {
  finishInitialBootstrap = resolve;
});

let maintenanceQueue: Promise<void> = Promise.resolve();

export function markInitialJehoSchemaMaintenanceFinished(): void {
  if (initialBootstrapFinished) return;
  initialBootstrapFinished = true;
  finishInitialBootstrap();
}

export function waitForInitialJehoSchemaMaintenance(): Promise<void> {
  return initialBootstrap;
}

export function enqueueJehoSchemaMaintenance<T>(
  task: () => Promise<T>,
): Promise<T> {
  const result = maintenanceQueue.then(task, task);
  maintenanceQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

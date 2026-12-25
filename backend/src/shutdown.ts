/**
 * The process shutdown (index.ts): stop the sensor service (close the source,
 * carry and flush its readings), then close the database, exactly once,
 * whether the HTTP server closed in time or the 5 s guard fired first.
 */
export function createShutdown(steps: { stopIot?: () => Promise<void>; closeDb: () => void; log?: (m: string) => void }): () => Promise<void> {
  let running: Promise<void> | null = null;
  return () => {
    running ??= (async () => {
      try {
        await steps.stopIot?.();
      } catch (err) {
        (steps.log ?? console.error)(`[gardener] stopping the sensor service failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      steps.closeDb();
    })();
    return running;
  };
}

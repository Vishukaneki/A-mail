import { randomInt } from 'node:crypto';

export function pickRandomDelaySeconds(minSeconds: number, maxSeconds: number): number {
  if (maxSeconds <= minSeconds) return minSeconds;
  return randomInt(minSeconds, maxSeconds + 1);
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<'completed' | 'aborted'> {
  if (ms <= 0) return Promise.resolve('completed');
  if (signal?.aborted) return Promise.resolve('aborted');

  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve('aborted');
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve('completed');
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function installSigintHandler(onInterrupt: () => void): () => void {
  const controller = new AbortController();
  let count = 0;

  const handler = () => {
    count += 1;
    if (count === 1) {
      onInterrupt();
    } else {
      process.exit(130);
    }
  };

  process.on('SIGINT', handler);
  return () => {
    process.off('SIGINT', handler);
    controller.abort();
  };
}

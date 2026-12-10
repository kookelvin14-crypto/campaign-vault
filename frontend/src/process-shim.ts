const root = globalThis as unknown as { process?: Record<string, unknown> };

if (!root.process) {
  root.process = {
    env: {},
    browser: true,
    version: "",
    nextTick(callback: () => void) {
      queueMicrotask(callback);
    },
  };
}

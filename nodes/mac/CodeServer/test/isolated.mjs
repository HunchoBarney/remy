import { AsyncLocalStorage } from "node:async_hooks";
import { test as nodeTest } from "node:test";

export function isolated(create, dispose) {
  const current = new AsyncLocalStorage();
  const test = (name, ...args) => {
    const body = args.pop();
    return nodeTest(name, ...args, (t) => {
      const fixture = create();
      t.after(() => dispose(fixture));
      return current.run(fixture, body, t);
    });
  };
  return { test, fixture: () => current.getStore() };
}

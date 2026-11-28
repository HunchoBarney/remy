/**
 * Wraps a fake the way a service-binding RPC stub behaves: only its own methods can be called, and reading anything
 * else (a method it lacks, or bind, call and apply on a method) throws, as workerd does.
 */
export function rpcStub<T extends object>(target: T): T {
  const refuse = (name: string) => {
    throw new TypeError(`The RPC receiver does not implement the method "${name}".`);
  };
  return new Proxy(target, {
    get(object, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      const value: unknown = Reflect.get(object, key);
      if (typeof value !== "function") return refuse(key);
      return new Proxy((...args: unknown[]) => Reflect.apply(value, object, args), {
        get: (_method, name) => (typeof name === "symbol" ? undefined : refuse(name)),
      });
    },
  });
}

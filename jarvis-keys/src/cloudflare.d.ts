// The few Workers runtime types this service uses, so the package needs no
// separate types package that conflicts with Node's globals in tests.
declare module "cloudflare:workers" {
  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }

  export abstract class WorkerEntrypoint<Env = unknown> {
    protected ctx: ExecutionContext;
    protected env: Env;
    constructor(ctx: ExecutionContext, env: Env);
  }
}

interface DurableObjectState {
  storage: {
    transaction<T>(callback: () => Promise<T>): Promise<T>;
    transactionSync<T>(callback: () => T): T;
    sql: {
      exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] };
    };
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown, options?: { allowUnconfirmed?: boolean }): Promise<void>;
    deleteAll(): Promise<void>;
    setAlarm(scheduledTime: number, options?: { allowUnconfirmed?: boolean }): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
}

interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** An outbound WebSocket from `fetch` with `Upgrade: websocket`, or one end of a `WebSocketPair`. */
interface WorkerWebSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
}

declare class WebSocketPair {
  0: WorkerWebSocket;
  1: WorkerWebSocket;
}

interface Response {
  readonly webSocket?: WorkerWebSocket | null;
}

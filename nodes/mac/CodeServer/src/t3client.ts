import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { ORCHESTRATION_PROTOCOL_VERSION, WsRpcGroup } from "@t3tools/contracts";

const makeClient = () => RpcClient.make(WsRpcGroup);
type Client = Effect.Success<ReturnType<typeof makeClient>>;

/** T3's RPC methods, typed by the vendored contracts so upstream changes fail to compile. */
export type Rpc = Client;

/** An open RPC socket to T3. Calls are Promises; subscriptions run until cancelled. */
export class T3Client {
  readonly rpc: Client;
  private readonly scope: Scope.Closeable;

  private constructor(scope: Scope.Closeable, rpc: Client) {
    this.scope = scope;
    this.rpc = rpc;
  }

  static async connect(origin: string, ticket: string): Promise<T3Client> {
    const url = `${origin.replace(/^http:/, "ws:")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
    const protocol = RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Socket.layerWebSocket(url).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))),
      Layer.provide(RpcSerialization.layerJson),
    );
    const scope = await Effect.runPromise(Scope.make());
    try {
      const rpc = await Effect.runPromise(
        Layer.buildWithScope(protocol, scope).pipe(
          Effect.flatMap((context) => makeClient().pipe(Effect.provideContext(context), Scope.provide(scope))),
        ),
      );
      return new T3Client(scope, rpc);
    } catch (error) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      throw error;
    }
  }

  call<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    return Effect.runPromise(effect);
  }

  /** The first of a subscription's items, and no more of it. */
  first<A, E>(stream: Stream.Stream<A, E>): Promise<A | undefined> {
    return Effect.runPromise(Stream.runHead(stream)).then(Option.getOrUndefined);
  }

  /** Runs `onItem` for each item until the returned cancel function is called or the stream ends. */
  subscribe<A, E>(
    stream: Stream.Stream<A, E>,
    onItem: (item: A) => void,
    onEnd: (error: unknown) => void,
  ): () => Promise<void> {
    const fiber = Effect.runFork(Stream.runForEach(stream, (item) => Effect.sync(() => onItem(item))));
    fiber.addObserver((exit) => {
      if (Exit.isSuccess(exit)) onEnd(undefined);
      else if (!Exit.hasInterrupts(exit)) onEnd(exit.cause);
    });
    return () => Effect.runPromise(Fiber.interrupt(fiber));
  }

  async close() {
    await Effect.runPromise(Scope.close(this.scope, Exit.void));
  }
}

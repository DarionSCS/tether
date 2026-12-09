import { Modding } from "@flamework/core";
import { Players, RunService } from "@rbxts/services";
import { Trash } from "@rbxts/trash";
import Destroyable from "@rbxts/destroyable";
import Object from "@rbxts/object-utils";
import repr from "@rbxts/repr";

import { DropRequest, MiddlewareProvider, type MiddlewareContext } from "../middleware";
import type {
  SerializedPacket,
  ClientMessageCallback,
  ServerMessageCallback,
  MessageCallback,
  BaseMessage,
  Guard,
  MessageEmitterMetadata,
  MessageMetadata
} from "../structs";
import { ServerEmitter } from "./server-emitter";
import { ClientEmitter } from "./client-emitter";
import { Warning } from "../logging";
import { Relayer } from "../relayer";
import { Serdes } from "../serdes";
import { isCanonicalMessageBuffer, readMessage } from "../utility";
import { SerializerMetadata } from "@rbxts/serio";

declare let setLuneContext: (ctx: "server" | "client" | "both") => void;
setLuneContext ??= () => { };

setLuneContext("both");
const guardFailed = (message: BaseMessage, data: unknown) =>
  `[tether::warning]: Type validation guard failed for message '${message}' - check your sent data\nSent data: ${repr(data)}`;

const MAX_SERVER_PACKETS_PER_FIRE = 32;
const MAX_RECEIVE_BLOBS_PER_PACKET = 64;

function rejectMalformedEnvelope<MessageData>(
  emitter: MessageEmitter<MessageData>,
  message?: BaseMessage,
  player?: Player
): void {
  if (RunService.IsStudio())
    warn("[tether::warning] Rejected malformed message envelope");

  emitter.middleware.notifyRequestDropped(message, "Malformed message envelope", player);
}

function isCanonicalSerializedPacket(packet: unknown): packet is SerializedPacket {
  if (!typeIs(packet, "table"))
    return false;

  for (const [key] of pairs(packet)) {
    if (key !== "messageBuf" && key !== "buf" && key !== "blobs")
      return false;
  }

  const candidate = packet as Partial<SerializedPacket>;
  if (!typeIs(candidate.messageBuf, "buffer") || !isCanonicalMessageBuffer(candidate.messageBuf))
    return false;

  if (candidate.buf !== undefined && !typeIs(candidate.buf, "buffer"))
    return false;

  if (candidate.blobs !== undefined) {
    if (!typeIs(candidate.blobs, "table"))
      return false;

    let blobCount = 0;
    for (const [key] of pairs(candidate.blobs)) {
      blobCount++;
      if (blobCount > MAX_RECEIVE_BLOBS_PER_PACKET)
        return false;

      if (!typeIs(key, "number") || key < 1 || key % 1 !== 0)
        return false;
    }

    if (blobCount !== candidate.blobs.size())
      return false;
  }

  return true;
}

const defaultMesssageEmitterOptions: MessageEmitterOptions<unknown> = {
  batchRemotes: true,
  batchRate: 1 / 24,
  doNotBatch: new Set
};

export interface MessageEmitterOptions<MessageData> {
  readonly batchRemotes: boolean;
  readonly batchRate: number;
  readonly doNotBatch: Set<keyof MessageData>;
}

export class MessageEmitter<MessageData> extends Destroyable {
  public readonly server = new ServerEmitter(this);
  public readonly client = new ClientEmitter(this);
  public readonly middleware = new MiddlewareProvider<MessageData>;

  /** @hidden */ declare public readonly trash: Trash;
  /** @hidden */ public readonly relayer = new Relayer(this);
  /** @hidden */ public readonly serdes = new Serdes<MessageData>;
  /** @hidden */ public clientCallbacks = new Map<keyof MessageData, Set<ClientMessageCallback>>;
  /** @hidden */ public clientFunctions = new Map<keyof MessageData, Set<(data: unknown) => void>>;
  /** @hidden */ public serverCallbacks = new Map<keyof MessageData, Set<ServerMessageCallback>>;
  /** @hidden */ public serverFunctions = new Map<keyof MessageData, Set<(data: unknown) => void>>;

  private readonly guards = new Map<keyof MessageData, Guard>;

  /** @metadata macro */
  public static create<MessageData>(
    options?: Partial<MessageEmitterOptions<MessageData>>,
    meta?: Modding.Many<MessageEmitterMetadata<MessageData>>
  ): MessageEmitter<MessageData> {
    const emitter = new MessageEmitter<MessageData>({ ...defaultMesssageEmitterOptions, ...options });
    if (meta === undefined) {
      warn(Warning.MetaGenerationFailed);
      return emitter;
    }

    // lore
    // https://discord.com/channels/476080952636997633/506983834877689856/1363938149486821577
    type SorryLittensy = Record<BaseMessage, MessageMetadata<never>>;
    for (const [kind, { guard, serializerMetadata }] of pairs<SorryLittensy>(meta)) {
      const numberKind = tonumber(kind) as keyof MessageData & BaseMessage;
      emitter.guards.set(numberKind, guard);

      if (serializerMetadata === undefined) continue;
      emitter.serdes.addSerializer(numberKind, serializerMetadata);
    }

    return emitter;
  }

  private constructor(
    public readonly options: MessageEmitterOptions<MessageData> = defaultMesssageEmitterOptions
  ) {
    super();
    this.trash.add(() => {
      this.clientCallbacks = new Map;
      this.serverCallbacks = new Map;
      this.clientFunctions = new Map;
      this.clientCallbacks = new Map;
      this.serdes.serializers = {};
      this.relayer.relayAll(); // empty all message queues
      setmetatable(this, undefined);
    });
  }

  /** @hidden */
  public runClientSendMiddlewares<Kind extends keyof MessageData>(
    message: Kind & BaseMessage,
    data?: MessageData[Kind],
    player?: Player | Player[]
  ): [boolean, MessageData[Kind]] {
    if (!this.validateData(message, data))
      return [true, data!];

    const players = player ?? Players.GetPlayers();
    const ctx: MiddlewareContext<MessageData[Kind], Kind & BaseMessage> = {
      message,
      data: data!,
      getRawData: () => this.serdes.serializePacket(message, data)
    };

    for (const globalMiddleware of this.middleware.getClientGlobal<MessageData[Kind]>()) {
      const result = globalMiddleware(players, ctx);
      if (!this.validateData(message, ctx.data, "Invalid data after global client middleware"))
        return [true, ctx.data];

      if (result === DropRequest) {
        this.middleware.notifyRequestDropped(message, "Global client middleware");
        return [true, ctx.data];
      }
    }

    for (const middleware of this.middleware.getClient(message)) {
      const result = middleware(players, ctx);
      if (!this.validateData(message, ctx.data, "Invalid data after client middleware"))
        return [true, ctx.data];

      if (result === DropRequest) {
        this.middleware.notifyRequestDropped(message, "Client middleware");
        return [true, ctx.data];
      }
    }

    if (!this.validateData(message, ctx.data))
      return [true, ctx.data];

    return [false, ctx.data];
  }

  /** @hidden */
  public runServerSendMiddlewares<Kind extends keyof MessageData>(
    message: Kind & BaseMessage,
    data?: MessageData[Kind]
  ): [boolean, MessageData[Kind]] {
    if (!this.validateData(message, data))
      return [true, data!];

    const ctx: MiddlewareContext<MessageData[Kind], Kind & BaseMessage> = {
      message,
      data: data!,
      getRawData: () => this.serdes.serializePacket(message, data)
    };

    for (const globalMiddleware of this.middleware.getServerGlobal<MessageData[Kind]>()) {
      if (!this.validateData(message, ctx.data, "Invalid data after global server middleware"))
        return [true, ctx.data];

      const result = globalMiddleware(ctx);
      if (result === DropRequest) {
        this.middleware.notifyRequestDropped(message, "Global server middleware");
        return [true, ctx.data];
      }
    }

    for (const middleware of this.middleware.getServer(message)) {
      if (!this.validateData(message, ctx.data, "Invalid data after server middleware"))
        return [true, ctx.data];

      const result = middleware(ctx);
      if (result === DropRequest) {
        this.middleware.notifyRequestDropped(message, "Server middleware");
        return [true, ctx.data];
      }
    }

    if (!this.validateData(message, ctx.data))
      return [true, ctx.data];

    return [false, ctx.data];
  }

  /** @hidden */
  public onRemoteFire(isServer: boolean, serializedPackets: unknown, player?: Player): void {
    if (!typeIs(serializedPackets, "table")) {
      rejectMalformedEnvelope(this, undefined, player);
      return;
    }

    if (isServer) {
      let packetCount = 0;
      for (const _ of pairs(serializedPackets)) {
        packetCount++;
        if (packetCount > MAX_SERVER_PACKETS_PER_FIRE) {
          rejectMalformedEnvelope(this, undefined, player);
          return;
        }
      }
    }

    for (const packet of serializedPackets as unknown[]) {
      if (!isCanonicalSerializedPacket(packet)) {
        rejectMalformedEnvelope(this, undefined, player);
        continue;
      }

      const message = readMessage(packet) as never;
      if (!this.guards.has(message)) {
        rejectMalformedEnvelope(this, message, player);
        continue;
      }

      const callbacksMap = isServer ? this.serverCallbacks : this.clientCallbacks;
      const functionsMap = isServer ? this.serverFunctions : this.clientFunctions;
      const callbacks = callbacksMap.get(message);
      const functions = functionsMap.get(message);
      const hasCallbacks = callbacks !== undefined && !callbacks.isEmpty();
      const hasFunctions = functions !== undefined && !functions.isEmpty();

      if (!hasCallbacks && !hasFunctions) {
        if (isServer)
          rejectMalformedEnvelope(this, message, player);
        continue;
      }

      if (isServer && this.runServerReceivePreflightMiddlewares(message, player!, packet))
        continue;

      if (hasCallbacks) {
        const [deserializeSuccess, data] = pcall(() => this.serdes.deserializePacket(message, packet));
        if (!deserializeSuccess) {
          rejectMalformedEnvelope(this, message, player);
          continue;
        }

        this.executeEventCallbacks(isServer, message, data, packet, player);
      }

      if (hasFunctions) {
        const [deserializeSuccess, data] = pcall(() => this.serdes.deserializePacket(message, packet));
        if (!deserializeSuccess) {
          rejectMalformedEnvelope(this, message, player);
          continue;
        }

        this.executeFunctions(isServer, message, data, packet);
      }
    }
  }

  /**
   * Note: Will only work for literal message types, where `MessageData[Kind]` can be exactly inferred
   * @metadata macro
   */
  public getSchema<Kind extends keyof MessageData>(message: Kind & BaseMessage, meta?: Modding.Many<SerializerMetadata<MessageData[Kind]>>): SerializerMetadata<MessageData[Kind]> {
    return this.serdes.getSchema(message, meta);
  }

  private runServerReceivePreflightMiddlewares<Kind extends keyof MessageData>(
    message: Kind & BaseMessage,
    player: Player,
    serializedPacket: SerializedPacket
  ): boolean {
    const ctx = {
      message,
      getRawData: () => serializedPacket
    };

    for (const middleware of this.middleware.getServerReceivePreflight(message)) {
      const result = middleware(player, ctx);
      if (result === DropRequest) {
        this.middleware.notifyRequestDropped(message, "Server receive preflight middleware", player);
        return true;
      }
    }

    return false;
  }

  private runServerReceiveMiddlewares<Kind extends keyof MessageData>(
    message: Kind & BaseMessage,
    player: Player | Player[],
    data: MessageData[Kind] | undefined,
    serializedPacket: SerializedPacket
  ): [boolean, MessageData[Kind]] {
    const ctx: MiddlewareContext<MessageData[Kind], Kind & BaseMessage> = {
      message,
      data: data!,
      getRawData: () => serializedPacket
    };

    for (const middleware of this.middleware.getServerReceive(message)) {
      const result = middleware(player, ctx);
      if (!this.validateData(message, ctx.data, "Invalid data after server receive middleware", player))
        return [true, ctx.data];

      if (result === DropRequest) { // TODO: fix this really stupid behavior since its not actually dropping the request
        this.middleware.notifyRequestDropped(message, "Server receive middleware", player);
        return [true, ctx.data];
      }
    }

    if (!this.validateData(message, ctx.data, undefined, player))
      return [true, ctx.data];

    return [false, ctx.data];
  }

  private runClientReceiveMiddlewares<Kind extends keyof MessageData>(
    message: Kind & BaseMessage,
    data: MessageData[Kind] | undefined,
    serializedPacket: SerializedPacket
  ): [boolean, MessageData[Kind]] {
    const ctx: MiddlewareContext<MessageData[Kind], Kind & BaseMessage> = {
      message,
      data: data!,
      getRawData: () => serializedPacket
    };

    for (const middleware of this.middleware.getClientReceive(message)) {
      const result = middleware(ctx);
      if (!this.validateData(message, ctx.data, "Invalid data after client receive middleware"))
        return [true, ctx.data];

      if (result === DropRequest) { // TODO: fix this really stupid behavior since its not actually dropping the request
        this.middleware.notifyRequestDropped(message, "Client receive middleware");
        return [true, ctx.data];
      }
    }

    if (!this.validateData(message, ctx.data))
      return [true, ctx.data];

    return [false, ctx.data];
  }

  private validateData(
    message: keyof MessageData & BaseMessage,
    data: unknown,
    requestDropReason = "Invalid data",
    source?: Player | Player[]
  ): boolean {
    const guard = this.guards.get(message)!;
    const guardPassed = guard(data);
    if (!guardPassed) {
      if (RunService.IsStudio())
        warn(guardFailed(message, data));
      this.middleware.notifyRequestDropped(message, requestDropReason, source);
    }

    return guardPassed
  }

  private executeFunctions(
    isServer: boolean,
    message: keyof MessageData & BaseMessage,
    data: unknown,
    serializedPacket: SerializedPacket
  ): void {
    const functionsMap = isServer ? this.serverFunctions : this.clientFunctions;
    const functions = functionsMap.get(message);
    if (functions === undefined) return;

    for (const callback of functions)
      this.executeClientCallback(callback, message, data as never, serializedPacket); // not strictly client the type just fits
  }

  private executeEventCallbacks(
    isServer: boolean,
    message: keyof MessageData & BaseMessage,
    data: unknown,
    serializedPacket: SerializedPacket,
    player?: Player
  ): void {
    const callbacksMap = isServer ? this.serverCallbacks : this.clientCallbacks;
    const callbacks: Set<MessageCallback> | undefined = callbacksMap.get(message);
    if (callbacks === undefined) return;

    for (const callback of callbacks) {
      if (isServer) {
        assert(player !== undefined);
        this.executeServerCallback(callback, player, message, data as never, serializedPacket);
      } else {
        this.executeClientCallback(callback as ClientMessageCallback, message, data as never, serializedPacket);
      }
    }
  }

  private executeServerCallback<Kind extends keyof MessageData>(
    callback: ServerMessageCallback,
    player: Player,
    message: Kind & BaseMessage,
    data: MessageData[Kind] | undefined,
    serializedPacket: SerializedPacket
  ): void {
    const [dropRequest, newData] = this.runServerReceiveMiddlewares(message, player, data, serializedPacket);
    if (dropRequest) return;

    callback(player, newData);
  }

  private executeClientCallback<Kind extends keyof MessageData>(
    callback: ClientMessageCallback,
    message: Kind & BaseMessage,
    data: MessageData[Kind] | undefined,
    serializedPacket: SerializedPacket
  ): void {
    const [dropRequest, newData] = this.runClientReceiveMiddlewares(message, data, serializedPacket);
    if (dropRequest) return;

    callback(newData);
  }
}

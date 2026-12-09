import { Players } from "@rbxts/services";
import type { u16 } from "@rbxts/serio";
import { Assert, Fact } from "@rbxts/runit";
import { DropRequest, MessageEmitter } from "@rbxts/tether";

declare function setLuneContext(ctx: "server" | "client" | "both"): void;

const enum HardeningMessage {
  Incoming
}

interface HardeningMessageData {
  [HardeningMessage.Incoming]: u16;
}

setLuneContext("server");
const hardeningMessaging = MessageEmitter.create<HardeningMessageData>({ batchRemotes: false });

function getPlayer(): Player {
  const player = Players.GetPlayers()[0];
  Assert.defined(player);
  return player!;
}

class ReceiveHardeningTest {
  @Fact
  public preflightCanInspectAndDropRawPackets(): void {
    const player = getPlayer();
    const packet = hardeningMessaging.serdes.serializePacket(HardeningMessage.Incoming, 123);
    let received = false;
    let sawRawPacket = false;
    let sawAttributedDrop = false;

    const preflight = (source: Player | Player[], ctx: { getRawData(): unknown }) => {
      Assert.equal(player, source);
      sawRawPacket = ctx.getRawData() === packet;
      return DropRequest;
    };
    const disconnectHandler = hardeningMessaging.server.on(HardeningMessage.Incoming, () => received = true);
    const disconnectDropped = hardeningMessaging.middleware.onRequestDropped((message, reason, source) => {
      if (message === HardeningMessage.Incoming && reason === "Server receive preflight middleware")
        sawAttributedDrop = source === player;
    });

    hardeningMessaging.middleware.useServerReceivePreflight(HardeningMessage.Incoming, preflight);
    hardeningMessaging.onRemoteFire(true, [packet], player);
    hardeningMessaging.middleware.deleteServerReceivePreflight(HardeningMessage.Incoming, preflight);
    disconnectDropped();
    disconnectHandler();

    Assert.false(received);
    Assert.true(sawRawPacket);
    Assert.true(sawAttributedDrop);
  }

  @Fact
  public malformedPacketDoesNotAbortLaterValidPacket(): void {
    const player = getPlayer();
    const expected = 456;
    const validPacket = hardeningMessaging.serdes.serializePacket(HardeningMessage.Incoming, expected);
    const malformedPacket = { messageBuf: buffer.create(3) };
    let received: number | undefined;
    let malformedDrops = 0;

    const disconnectHandler = hardeningMessaging.server.on(
      HardeningMessage.Incoming,
      (_, data) => received = data
    );
    const disconnectDropped = hardeningMessaging.middleware.onRequestDropped((_, reason, source) => {
      if (reason === "Malformed message envelope" && source === player)
        malformedDrops++;
    });

    hardeningMessaging.onRemoteFire(true, [malformedPacket, validPacket], player);
    disconnectDropped();
    disconnectHandler();

    Assert.equal(expected, received);
    Assert.equal(1, malformedDrops);
  }

  @Fact
  public oversizedServerBatchIsRejectedOnce(): void {
    const player = getPlayer();
    const packet = hardeningMessaging.serdes.serializePacket(HardeningMessage.Incoming, 789);
    const oversizedBatch = new Array<defined>();
    for (let i = 0; i < 33; i++)
      oversizedBatch.push(packet);

    let received = false;
    let malformedDrops = 0;
    const disconnectHandler = hardeningMessaging.server.on(HardeningMessage.Incoming, () => received = true);
    const disconnectDropped = hardeningMessaging.middleware.onRequestDropped((message, reason, source) => {
      if (message === undefined && reason === "Malformed message envelope" && source === player)
        malformedDrops++;
    });

    hardeningMessaging.onRemoteFire(true, oversizedBatch, player);
    disconnectDropped();
    disconnectHandler();

    Assert.false(received);
    Assert.equal(1, malformedDrops);
  }

  @Fact
  public packetWithTooManyBlobsIsRejectedBeforeDeserialization(): void {
    const player = getPlayer();
    const packet = hardeningMessaging.serdes.serializePacket(HardeningMessage.Incoming, 321);
    const blobs = new Array<defined>();
    for (let i = 0; i < 65; i++)
      blobs.push(i);

    let received = false;
    let malformedDrops = 0;
    const disconnectHandler = hardeningMessaging.server.on(HardeningMessage.Incoming, () => received = true);
    const disconnectDropped = hardeningMessaging.middleware.onRequestDropped((message, reason, source) => {
      if (message === undefined && reason === "Malformed message envelope" && source === player)
        malformedDrops++;
    });

    hardeningMessaging.onRemoteFire(true, {
      1: {
        messageBuf: packet.messageBuf,
        buf: packet.buf,
        blobs
      }
    }, player);
    disconnectDropped();
    disconnectHandler();

    Assert.false(received);
    Assert.equal(1, malformedDrops);
  }
}

export = ReceiveHardeningTest;

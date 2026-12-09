import { Players } from "@rbxts/services";
import type { u16 } from "@rbxts/serio";
import { Assert, Fact } from "@rbxts/runit";
import { MessageEmitter } from "@rbxts/tether";
import { encodeWideMessage } from "@rbxts/tether/utility";

declare function setLuneContext(ctx: "server" | "client" | "both"): void;

const enum WideMessage {
  Narrow = 7,
  Wide = 1000
}

interface WideMessageData {
  [WideMessage.Narrow]: u16;
  [WideMessage.Wide]: u16;
}

setLuneContext("server");
const wideMessaging = MessageEmitter.create<WideMessageData>({ batchRemotes: false });

function getPlayer(): Player {
  const player = Players.GetPlayers()[0];
  Assert.defined(player);
  return player!;
}

class WideReceiveTest {
  @Fact
  public receivesAWideMessage(): void {
    const player = getPlayer();
    const packet = wideMessaging.serdes.serializePacket(WideMessage.Wide, 1234);
    Assert.equal(2, buffer.len(packet.messageBuf));

    let received: number | undefined;
    const disconnect = wideMessaging.server.on(WideMessage.Wide, (_, data) => received = data);
    wideMessaging.onRemoteFire(true, [packet], player);
    disconnect();

    Assert.equal(1234, received);
  }

  @Fact
  public dropsALowIdSentInTwoBytes(): void {
    const player = getPlayer();
    const packet = wideMessaging.serdes.serializePacket(WideMessage.Narrow, 5);
    const wideMessageBuf = buffer.create(2);
    buffer.writeu16(wideMessageBuf, 0, encodeWideMessage(WideMessage.Narrow));

    let received = false;
    let malformedDrops = 0;
    const disconnect = wideMessaging.server.on(WideMessage.Narrow, () => received = true);
    const disconnectDropped = wideMessaging.middleware.onRequestDropped((message, reason, source) => {
      if (message === undefined && reason === "Malformed message envelope" && source === player)
        malformedDrops++;
    });

    wideMessaging.onRemoteFire(true, [{ messageBuf: wideMessageBuf, buf: packet.buf }], player);
    disconnectDropped();
    disconnect();

    Assert.false(received);
    Assert.equal(1, malformedDrops);
  }
}

export = WideReceiveTest;

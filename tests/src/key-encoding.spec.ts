import { Assert, Fact, Order } from "@rbxts/runit";
import {
  readMessage,
  createMessageBuffer,
  isCanonicalMessageBuffer,
  encodeWideMessage,
  MAX_MESSAGE,
  MAX_SHORT_MESSAGE
} from "@rbxts/tether/utility";

import { TestMessage, messaging } from "./utility";

declare function setLuneContext(ctx: "server" | "client"): void;

/** The 1-byte scramble as it was before 2-byte ids existed, to prove ids 0-255 still produce the same wire byte. */
function legacyEncode(message: number): number {
  const scrambled = (message ^ 0xFA) & 0xFF;
  return ((scrambled << 3) | (scrambled >> 5)) & 0xFF;
}

/**
 * Tests for message key encoding/decoding.
 * Keys 0-255 take one byte; keys 256-65535 take two bytes. The decoder picks by the buffer's length.
 */
@Order(3)
class KeyEncodingTest {
  @Fact
  public testMessageBufferEncoding(): void {
    setLuneContext("server");

    const normalKeyBuf = createMessageBuffer(TestMessage.ClientToServer);
    Assert.equal(TestMessage.ClientToServer, readMessage(normalKeyBuf));

    const highKeyBuf = createMessageBuffer(TestMessage.HighKey);
    Assert.equal(TestMessage.HighKey, readMessage(highKeyBuf));
  }

  @Fact
  public roundTripsAtTheEncodingBoundaries(): void {
    const cases: [number, number][] = [
      [0, 1],
      [255, 1],
      [256, 2],
      [1000, 2],
      [65535, 2]
    ];

    for (const [message, size] of cases) {
      const buf = createMessageBuffer(message);
      Assert.equal(size, buffer.len(buf));
      Assert.equal(message, readMessage(buf));
      Assert.true(isCanonicalMessageBuffer(buf));
    }

    for (let message = 0; message <= MAX_MESSAGE; message++)
      Assert.equal(message, readMessage(createMessageBuffer(message)));
  }

  @Fact
  public keepsTheOneByteWireFormat(): void {
    // bytes written by tether before 2-byte ids existed
    Assert.equal(215, buffer.readu8(createMessageBuffer(0), 0));
    Assert.equal(223, buffer.readu8(createMessageBuffer(1), 0));
    Assert.equal(40, buffer.readu8(createMessageBuffer(255), 0));

    for (let message = 0; message <= MAX_SHORT_MESSAGE; message++) {
      const buf = createMessageBuffer(message);
      Assert.equal(1, buffer.len(buf));
      Assert.equal(legacyEncode(message), buffer.readu8(buf, 0));
    }
  }

  @Fact
  public rejectsIdsThatCannotBeEncoded(): void {
    Assert.throws(() => createMessageBuffer(65536));
    Assert.throws(() => createMessageBuffer(-1));
    Assert.throws(() => createMessageBuffer(1.5));
  }

  @Fact
  public acceptsOnlyOneEncodingPerId(): void {
    // a 2-byte buffer holding an id that fits in one byte
    for (const message of [0, 7, 255]) {
      const wide = buffer.create(2);
      buffer.writeu16(wide, 0, encodeWideMessage(message));
      Assert.equal(message, readMessage(wide));
      Assert.false(isCanonicalMessageBuffer(wide));
    }

    Assert.false(isCanonicalMessageBuffer(buffer.create(0)));
    Assert.false(isCanonicalMessageBuffer(buffer.create(3)));
    Assert.true(isCanonicalMessageBuffer(createMessageBuffer(256)));
  }

  @Fact
  public async sendsWideMessagesEndToEnd(): Promise<void> {
    setLuneContext("server");

    const received = new Map<number, number>();
    const disconnectWide = messaging.server.on(TestMessage.WideKey, (_, data) => received.set(TestMessage.WideKey, data));
    const disconnectMax = messaging.server.on(TestMessage.MaxKey, (_, data) => received.set(TestMessage.MaxKey, data));

    setLuneContext("client");
    messaging.server.emit(TestMessage.WideKey, 123);
    messaging.server.emit(TestMessage.MaxKey, -456);

    for (let i = 0; i < 10; i++) {
      task.wait(0.01);
      if (received.size() === 2) break;
    }

    setLuneContext("server");
    disconnectWide();
    disconnectMax();
    Assert.equal(123, received.get(TestMessage.WideKey));
    Assert.equal(-456, received.get(TestMessage.MaxKey));
  }
}

export = KeyEncodingTest;

import type { BaseMessage, PacketInfo, SerializedPacket } from "./structs";
import type { MessageEmitterOptions } from "./emitters/message-emitter";

const COEFF = 0xFA;
const WIDE_COEFF = 0xFAFA;

/** Highest message id that fits the 1-byte message buffer. Higher ids take 2 bytes. */
export const MAX_SHORT_MESSAGE = 0xFF;
/** Highest message id tether can send. */
export const MAX_MESSAGE = 0xFFFF;

export function bufferToString(buf?: buffer): string {
  const s: string[] = ["{ "];
  if (buf !== undefined)
    for (let i = 0; i < buffer.len(buf); i++) {
      const byte = buffer.readu8(buf, i);
      s.push(tostring(byte));
      s.push(i < buffer.len(buf) - 1 ? ", " : "");
    }

  s.push(" }");
  return s.join("");
}

/** Scrambles a message id 0-255 for the 1-byte message buffer (only the low 8 bits of the result are written). */
export function encodeMessage(message: BaseMessage): number {
  message = (message ^ COEFF) & 0xFF;
  return (message << 3) | (message >> 5);
}

export function decodeMessage(encoded: number): BaseMessage {
  encoded = (encoded >> 3) | (encoded << 5);
  return (encoded ^ COEFF) & 0xFF;
}

/** Scrambles a message id 256-65535 for the 2-byte message buffer: the 16-bit version of `encodeMessage`. */
export function encodeWideMessage(message: BaseMessage): number {
  message = (message ^ WIDE_COEFF) & 0xFFFF;
  return ((message << 3) | (message >> 13)) & 0xFFFF;
}

export function decodeWideMessage(encoded: number): BaseMessage {
  encoded = (encoded >> 3) | (encoded << 13);
  return (encoded ^ WIDE_COEFF) & 0xFFFF;
}

export function isValidMessage(message: number): boolean {
  return message >= 0 && message <= MAX_MESSAGE && message % 1 === 0;
}

/** The size of a message's id buffer: 1 byte for ids 0-255, 2 bytes for ids 256-65535. */
export function getMessageBufferSize(message: BaseMessage): number {
  return message <= MAX_SHORT_MESSAGE ? 1 : 2;
}

export function writeMessage(buf: buffer, message: BaseMessage): void {
  if (!isValidMessage(message))
    error(`[@rbxts/tether]: Message '${message}' is not an integer from 0 to ${MAX_MESSAGE}`);

  const size = buffer.len(buf);
  assert(size === getMessageBufferSize(message));
  if (size === 1)
    buffer.writeu8(buf, 0, encodeMessage(message));
  else
    buffer.writeu16(buf, 0, encodeWideMessage(message));
}

/** Reads the message id from a 1-byte or 2-byte message buffer, picking the encoding by the buffer's length. */
export function readMessage(packet: SerializedPacket | buffer): BaseMessage {
  const buf = typeIs(packet, "buffer") ? packet : packet.messageBuf;
  return buffer.len(buf) === 1
    ? decodeMessage(buffer.readu8(buf, 0))
    : decodeWideMessage(buffer.readu16(buf, 0));
}

/**
 * Whether a received message buffer is the one encoding of its id: 1 byte, or 2 bytes holding an id above 255.
 * A 2-byte buffer holding an id from 0 to 255 is rejected, so each id has exactly one encoding.
 */
export function isCanonicalMessageBuffer(buf: buffer): boolean {
  const size = buffer.len(buf);
  if (size === 1) return true;
  return size === 2 && readMessage(buf) > MAX_SHORT_MESSAGE;
}

export function createMessageBuffer(message: BaseMessage): buffer {
  const messageBuf = buffer.create(getMessageBufferSize(message));
  writeMessage(messageBuf, message);

  return messageBuf;
}

export function getAllPacketsWhich(infos: PacketInfo[], predicate: (info: PacketInfo) => boolean): SerializedPacket[] {
  return infos.filter(predicate).map(getPacket);
}

export function isUnreliable(info: PacketInfo): boolean {
  return info.unreliable;
}
export function isReliable(info: PacketInfo): boolean {
  return !info.unreliable;
}

export function getPacket(info: PacketInfo): SerializedPacket {
  return info.packet;
}

export function shouldBatch<MessageData>(message: keyof MessageData & BaseMessage, options: MessageEmitterOptions<MessageData>): boolean {
  return options.batchRemotes && !options.doNotBatch.has(message);
}
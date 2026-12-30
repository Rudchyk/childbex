/** DB-free proof of the installed pg-protocol DataRow byte handling. */
const { EventEmitter } = require('node:events');
const { parse } = require('pg-protocol');

const binaryRowCapability = () => {
  const original = Buffer.from([0x00, 0x80, 0xff, 0xfe, 0x5c]);
  const packet = Buffer.alloc(1 + 4 + 2 + 4 + original.length);
  packet[0] = 68; // PostgreSQL DataRow message code
  packet.writeUInt32BE(packet.length - 1, 1);
  packet.writeUInt16BE(1, 5);
  packet.writeInt32BE(original.length, 7);
  original.copy(packet, 11);
  const stream = new EventEmitter();
  let field;
  parse(stream, (message) => {
    field = message.fields?.[0];
  });
  stream.emit('data', packet);
  stream.emit('end');
  const preserved = Buffer.isBuffer(field) && field.equals(original);
  return {
    supported: preserved,
    probeHex: original.toString('hex'),
    observedType: Buffer.isBuffer(field) ? 'Buffer' : typeof field,
    reason: preserved
      ? null
      : 'Installed pg-protocol decodes DataRow fields as UTF-8 before pg type parsing; arbitrary binary bytea cannot be recovered',
  };
};

module.exports = { binaryRowCapability };

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const clients = new Set();
const PORT = 8081;

function createAcceptKey(key) {
  return crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`, 'binary')
    .digest('base64');
}

function encodeFrame(data) {
  const payload = Buffer.from(data);
  const length = payload.length;
  let header = null;

  if (length < 126) {
    header = Buffer.from([0x81, length]);
  } else if (length < 65536) {
    header = Buffer.from([0x81, 126, (length >> 8) & 255, length & 255]);
  } else {
    const headerBytes = [
      0x81,
      127,
      0,
      0,
      0,
      0,
      (length >> 24) & 255,
      (length >> 16) & 255,
      (length >> 8) & 255,
      length & 255,
    ];
    header = Buffer.from(headerBytes);
  }
  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer) {
  const messages = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const byte1 = buffer[offset++];
    const opcode = byte1 & 0x0f;
    const byte2 = buffer[offset++];
    const masked = byte2 & 0x80;
    let length = byte2 & 0x7f;

    if (length === 126) {
      if (offset + 2 > buffer.length) break;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (offset + 8 > buffer.length) break;
      const high = buffer.readUInt32BE(offset);
      const low = buffer.readUInt32BE(offset + 4);
      length = high * 2 ** 32 + low;
      offset += 8;
    }

    let mask = null;
    if (masked) {
      if (offset + 4 > buffer.length) break;
      mask = buffer.slice(offset, offset + 4);
      offset += 4;
    }

    if (offset + length > buffer.length) break;
    let payload = buffer.slice(offset, offset + length);
    offset += length;

    if (masked && mask) {
      const unmasked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i += 1) {
        unmasked[i] = payload[i] ^ mask[i % 4];
      }
      payload = unmasked;
    }

    if (opcode === 0x1) {
      messages.push(payload.toString('utf8'));
    } else if (opcode === 0x8) {
      break;
    }
  }

  return messages;
}

function broadcast(message) {
  const frame = encodeFrame(message);
  clients.forEach((client) => {
    client.write(frame);
  });
}

function handleMessage(socket, raw) {
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    payload = { type: 'chat', name: socket.nickname || 'guest', text: raw };
  }

  if (payload.type === 'join') {
    socket.nickname = payload.name || 'guest';
    broadcast(
      JSON.stringify({
        type: 'system',
        text: `${socket.nickname} joined the room`,
      })
    );
    return;
  }

  if (payload.type === 'chat') {
    broadcast(
      JSON.stringify({
        type: 'chat',
        name: payload.name || socket.nickname || 'guest',
        text: payload.text || '',
      })
    );
  }
}

const server = http.createServer((req, res) => {
  let filePath = path.join(__dirname, '..', req.url === '/' ? 'index.html' : req.url);
  
  const extname = String(path.extname(filePath)).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
  };

  const contentType = mimeTypes[extname] || 'application/octet-stream';

  fs.readFile(filePath, (error, content) => {
    if (error) {
      if (error.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<h1>404 - File Not Found</h1>', 'utf-8');
      } else {
        res.writeHead(500);
        res.end(`Server Error: ${error.code}`);
      }
    } else {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content, 'utf-8');
    }
  });
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const acceptKey = createAcceptKey(key);
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
  ];
  socket.write(`${headers.join('\r\n')}\r\n\r\n`);
  clients.add(socket);

  socket.on('data', (buffer) => {
    decodeFrames(buffer).forEach((message) => handleMessage(socket, message));
  });

  socket.on('close', () => {
    clients.delete(socket);
  });
  socket.on('end', () => {
    clients.delete(socket);
  });
  socket.on('error', () => {
    clients.delete(socket);
  });
});

server.listen(PORT, () => {
  console.log(`HTTP server running on http://localhost:${PORT}`);
  console.log(`WebSocket chat server running on ws://localhost:${PORT}`);
});

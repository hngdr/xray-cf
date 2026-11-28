// VLESS over WebSocket server, replacing the Xray inbound the Docker image ran:
// clients connect with a WebSocket at WS_PATH and speak the VLESS protocol
// (TCP and UDP commands); traffic is relayed straight to the requested target.
import http from 'node:http';
import net from 'node:net';
import dgram from 'node:dgram';
import { WebSocketServer } from 'ws';
import service from './service.js';
const input = service.input();
const uuid = input.uuid.expose();
const wsPath = input.wsPath;
const port = service.port();
const CMD_TCP = 1;
const CMD_UDP = 2;
const server = http.createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found\n');
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
        pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    }
    catch {
        socket.destroy();
        return;
    }
    if (pathname.replace(/\/+$/, '') !== wsPath.replace(/\/+$/, '')) {
        socket.destroy();
        return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => handleVless(ws, uuid));
});
server.listen(port, '0.0.0.0', () => {
    console.log(`vless proxy listening on 0.0.0.0:${port} at ${wsPath}`);
});
// Parses the VLESS request header: version(1) uuid(16) addonLen(1) addons
// command(1) port(2) addrType(1) address. Returns null when more data is
// needed, or an error kind when the request is unusable.
function parseVlessRequest(buf, expectedUuid) {
    if (buf.length < 18)
        return null;
    if (buf.readUInt8(0) !== 0)
        return 'bad';
    if (buf.subarray(1, 17).toString('hex') !== expectedUuid.replace(/-/g, '').toLowerCase())
        return 'auth';
    const addonLen = buf.readUInt8(17);
    const base = 18 + addonLen;
    if (buf.length < base + 4)
        return null;
    const command = buf.readUInt8(base);
    const port = buf.readUInt16BE(base + 1);
    const addrType = buf.readUInt8(base + 3);
    let host;
    let consumed;
    if (addrType === 1) {
        if (buf.length < base + 4 + 4)
            return null;
        host = Array.from(buf.subarray(base + 4, base + 8)).join('.');
        consumed = base + 8;
    }
    else if (addrType === 2) {
        const len = buf.readUInt8(base + 4);
        if (buf.length < base + 5 + len)
            return null;
        host = buf.subarray(base + 5, base + 5 + len).toString('utf8');
        consumed = base + 5 + len;
    }
    else if (addrType === 3) {
        if (buf.length < base + 4 + 16)
            return null;
        const hex = buf.subarray(base + 4, base + 20).toString('hex');
        host = Array.from({ length: 8 }, (_, i) => hex.slice(i * 4, i * 4 + 4)).join(':');
        consumed = base + 20;
    }
    else {
        return 'bad';
    }
    return { command, host, port, consumed };
}
// Parses one framed VLESS UDP packet: addrType(1) address port(2) length(2) payload.
function parseUdpPacket(buf) {
    let off = 0;
    let host;
    if (buf.length < 1)
        return null;
    const addrType = buf.readUInt8(off);
    off += 1;
    if (addrType === 1) {
        if (buf.length < off + 4 + 4)
            return null;
        host = Array.from(buf.subarray(off, off + 4)).join('.');
        off += 4;
    }
    else if (addrType === 2) {
        if (buf.length < off + 1)
            return null;
        const len = buf.readUInt8(off);
        off += 1;
        if (buf.length < off + len + 4)
            return null;
        host = buf.subarray(off, off + len).toString('utf8');
        off += len;
    }
    else if (addrType === 3) {
        if (buf.length < off + 16 + 4)
            return null;
        const hex = buf.subarray(off, off + 16).toString('hex');
        host = Array.from({ length: 8 }, (_, i) => hex.slice(i * 4, i * 4 + 4)).join(':');
        off += 16;
    }
    else {
        return 'bad';
    }
    if (buf.length < off + 4)
        return null;
    const port = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    off += 4;
    if (buf.length < off + len)
        return null;
    return { host, port, payload: buf.subarray(off, off + len), consumed: off + len };
}
function handleVless(ws, expectedUuid) {
    let upstream = null;
    let udp = null;
    let pending = Buffer.alloc(0);
    let established = false;
    const cleanup = () => {
        upstream?.destroy();
        upstream = null;
        udp?.close();
        udp = null;
    };
    ws.on('close', cleanup);
    ws.on('error', (err) => {
        console.error('websocket error:', err.message);
        cleanup();
    });
    ws.on('message', (data, isBinary) => {
        if (!isBinary) {
            ws.close(1003, 'binary frames only');
            return;
        }
        const chunk = data;
        if (established) {
            if (upstream)
                upstream.write(chunk);
            else if (udp)
                queueUdp(chunk);
            return;
        }
        pending = Buffer.concat([pending, chunk]);
        const parsed = parseVlessRequest(pending, expectedUuid);
        if (parsed === null)
            return;
        if (typeof parsed === 'string') {
            if (parsed === 'auth')
                console.error('vless handshake rejected: unknown uuid');
            ws.close(1008, 'handshake rejected');
            pending = Buffer.alloc(0);
            return;
        }
        pending = pending.subarray(parsed.consumed);
        established = true;
        // VLESS response: version(0) + addon length(0).
        ws.send(Buffer.from([0, 0]), { binary: true });
        if (parsed.command === CMD_TCP) {
            upstream = net.connect({ host: parsed.host, port: parsed.port });
            upstream.on('connect', () => {
                if (pending.length > 0)
                    upstream.write(pending);
                pending = Buffer.alloc(0);
            });
            upstream.on('data', (d) => {
                if (ws.readyState === ws.OPEN)
                    ws.send(d, { binary: true });
            });
            upstream.on('error', (err) => {
                console.error(`tcp relay error (${parsed.host}:${parsed.port}):`, err.message);
                ws.close(1011, 'upstream error');
                cleanup();
            });
            upstream.on('close', () => {
                if (ws.readyState === ws.OPEN)
                    ws.close(1000);
            });
        }
        else if (parsed.command === CMD_UDP) {
            udp = dgram.createSocket('udp4');
            udp.on('message', (msg) => {
                // Response frame: length(2, big endian) + payload.
                const frame = Buffer.alloc(2 + msg.length);
                frame.writeUInt16BE(msg.length, 0);
                msg.copy(frame, 2);
                if (ws.readyState === ws.OPEN)
                    ws.send(frame, { binary: true });
            });
            udp.on('error', (err) => console.error('udp relay error:', err.message));
            const first = queueUdp(pending);
            pending = Buffer.alloc(0);
            void first;
        }
        else {
            // Unsupported command (e.g. MUX): reject.
            ws.close(1011, 'unsupported vless command');
            cleanup();
        }
    });
    function queueUdp(buf) {
        let rest = buf;
        while (rest.length > 0) {
            const packet = parseUdpPacket(rest);
            if (packet === null)
                return;
            if (packet === 'bad') {
                ws.close(1003, 'bad udp frame');
                cleanup();
                return;
            }
            rest = rest.subarray(packet.consumed);
            udp.send(packet.payload, packet.port, packet.host);
        }
    }
}

const vscode = require('vscode');
const { spawn, execFile } = require('child_process');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REMOTE_SERVER_PATH = '/data/local/tmp/scrcpy-server.jar';
const HEADER_END = Buffer.from('\r\n\r\n');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

let activeSession = null;
let currentPanel = null;
let currentWsServer = null;
let outputChannel = null;
let sessionGeneration = 0;

function log(msg) {
  if (outputChannel) {
    outputChannel.appendLine(`[${new Date().toLocaleTimeString()}] ${msg}`);
  }
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('androidMirror');
  const maxFps = Math.max(15, Math.min(120, Number(cfg.get('maxFps')) || 60));
  const maxSize = Math.max(320, Math.min(2160, Number(cfg.get('maxSize')) || 1024));
  const bitRate = Math.max(500000, Number(cfg.get('bitRate')) || 4000000);
  const jpegQuality = Math.max(2, Math.min(15, Number(cfg.get('jpegQuality')) || 7));

  return {
    deviceSerial: (cfg.get('deviceSerial') || '').trim(),
    scrcpyServerPath: (cfg.get('scrcpyServerPath') || '').trim(),
    adbPath: (cfg.get('adbPath') || 'adb').trim() || 'adb',
    scrcpyPath: (cfg.get('scrcpyPath') || 'scrcpy').trim() || 'scrcpy',
    ffmpegPath: (cfg.get('ffmpegPath') || 'ffmpeg').trim() || 'ffmpeg',
    maxSize,
    bitRate,
    maxFps,
    jpegQuality,
    stayAwake: cfg.get('stayAwake') !== false
  };
}

function execCmd(cmd, args, timeout = 10000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error((stderr || stdout || error.message).trim()));
        return;
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function runAdb(adbPath, args, timeout = 10000) {
  return execCmd(adbPath, args, timeout);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findScrcpyServerPath(customPath, scrcpyPath) {
  const candidates = [
    customPath,
    process.env.SCRCPY_SERVER_PATH,
    '/usr/share/scrcpy/scrcpy-server',
    '/usr/local/share/scrcpy/scrcpy-server',
    '/opt/homebrew/share/scrcpy/scrcpy-server'
  ].filter(Boolean);

  if (scrcpyPath && path.isAbsolute(scrcpyPath)) {
    candidates.unshift(path.join(path.dirname(scrcpyPath), 'scrcpy-server'));
  }

  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      return filePath;
    }
  }

  try {
    const locator = process.platform === 'win32' ? 'where' : 'which';
    const { stdout } = await execCmd(locator, [scrcpyPath], 4000);
    const firstLine = stdout.split(/\r?\n/)[0]?.trim();
    if (firstLine) {
      const resolvedDir = path.dirname(fs.realpathSync(firstLine));
      const nearby = [
        path.join(resolvedDir, 'scrcpy-server'),
        path.join(resolvedDir, '..', 'share', 'scrcpy', 'scrcpy-server')
      ];
      for (const candidate of nearby) {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  } catch {
    // Ignore lookup failure
  }

  return null;
}

async function getScrcpyVersion(scrcpyPath) {
  const { stdout } = await execCmd(scrcpyPath, ['--version']);
  const match = stdout.match(/scrcpy\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/i);
  if (!match) {
    throw new Error(`Could not detect scrcpy version from output: ${stdout}`);
  }
  return match[1];
}

async function resolveTargetSerial(adbPath, configuredSerial) {
  if (configuredSerial) {
    const { stdout: state } = await runAdb(adbPath, ['-s', configuredSerial, 'get-state'], 5000);
    if (state !== 'device') {
      throw new Error(`Device ${configuredSerial} state is "${state}". Unlock phone and allow USB debugging.`);
    }
    return configuredSerial;
  }

  try {
    const { stdout: state } = await runAdb(adbPath, ['-d', 'get-state'], 5000);
    if (state !== 'device') {
      throw new Error(`USB device state is "${state}". Allow USB debugging on your phone.`);
    }
    const { stdout: serial } = await runAdb(adbPath, ['-d', 'get-serialno'], 5000);
    if (!serial) {
      throw new Error('Could not read USB device serial number.');
    }
    return serial;
  } catch (err) {
    throw new Error(
      `No authorized USB Android device found. Connect your phone via USB with debugging enabled. (${err.message})`
    );
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// RFC 6455 binary WebSocket frame (server -> client, unmasked)
function encodeWsBinary(payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x82;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x82;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x82;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createWsStreamServer() {
  return new Promise((resolve, reject) => {
    const token = crypto.randomBytes(16).toString('hex');
    const clients = new Set();
    let lastPacket = null;

    function flushClient(client) {
      if (client.writing || !client.pending || client.socket.destroyed) {
        return;
      }
      const packet = client.pending;
      client.pending = null;
      client.writing = true;

      client.socket.write(packet, (err) => {
        client.writing = false;
        if (err) {
          clients.delete(client);
          try {
            client.socket.destroy();
          } catch {}
          return;
        }
        if (client.pending) {
          flushClient(client);
        }
      });
    }

    const server = http.createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('Upgrade Required');
    });

    server.on('upgrade', (req, socket) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const key = req.headers['sec-websocket-key'];

      if (url.pathname !== '/ws' || url.searchParams.get('token') !== token || !key) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const accept = crypto
        .createHash('sha1')
        .update(key + WS_GUID)
        .digest('base64');

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.setNoDelay(true);

      const client = { socket, writing: false, pending: null };
      clients.add(client);
      log(`Webview connected to WebSocket (clients: ${clients.size}).`);

      if (lastPacket) {
        client.pending = lastPacket;
        flushClient(client);
      }

      const cleanup = () => {
        clients.delete(client);
      };

      socket.on('data', (chunk) => {
        if (chunk.length > 0 && (chunk[0] & 0x0f) === 0x08) {
          cleanup();
          socket.destroy();
        }
      });
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        wsUrl: `ws://127.0.0.1:${port}/ws?token=${token}`,
        clientCount() {
          return clients.size;
        },
        broadcast(jpegFrame) {
          const packet = encodeWsBinary(jpegFrame);
          lastPacket = packet;
          for (const client of clients) {
            client.pending = packet;
            flushClient(client);
          }
        },
        clearLastFrame() {
          lastPacket = null;
        },
        close() {
          lastPacket = null;
          for (const client of clients) {
            try {
              client.socket.destroy();
            } catch {}
          }
          clients.clear();
          try {
            server.close();
          } catch {}
        }
      });
    });
  });
}

async function connectVideoSocket(port, isAborted, retries = 45, delayMs = 150) {
  for (let i = 0; i < retries; i++) {
    if (isAborted()) {
      throw new Error('Connection aborted.');
    }
    try {
      return await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        socket.setNoDelay(true);
        let gotDummy = false;

        const onData = (chunk) => {
          if (chunk.length === 0) {
            return;
          }
          gotDummy = true;
          socket.removeListener('data', onData);
          socket.removeListener('error', onError);
          socket.removeListener('close', onClose);
          socket.pause();
          resolve({ socket, leftover: chunk.subarray(1) });
        };

        const onError = (err) => {
          socket.destroy();
          reject(err);
        };

        const onClose = () => {
          if (!gotDummy) {
            reject(new Error('Socket closed before dummy byte'));
          }
        };

        socket.on('data', onData);
        socket.on('error', onError);
        socket.on('close', onClose);
      });
    } catch {
      await sleep(delayMs);
    }
  }
  throw new Error('Timed out connecting to scrcpy-server over USB.');
}

function connectControlSocket(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.setNoDelay(true);
      socket.removeListener('error', reject);
      socket.on('data', () => {});
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

function buildTouchPacket({ action, x, y, width, height }) {
  const buf = Buffer.alloc(32);
  buf.writeUInt8(2, 0); // SC_CONTROL_MSG_TYPE_INJECT_TOUCH_EVENT
  buf.writeUInt8(action, 1); // 0=DOWN, 1=UP, 2=MOVE
  buf.writeBigInt64BE(-2n, 2); // POINTER_ID_GENERIC_FINGER
  buf.writeInt32BE(Math.round(x), 10);
  buf.writeInt32BE(Math.round(y), 14);
  buf.writeUInt16BE(Math.round(width), 18);
  buf.writeUInt16BE(Math.round(height), 20);
  buf.writeUInt16BE(action === 1 ? 0 : 0xffff, 22);
  buf.writeUInt32BE(0, 24);
  buf.writeUInt32BE(0, 28);
  return buf;
}

function buildKeycodePacket(action, keycode) {
  const buf = Buffer.alloc(14);
  buf.writeUInt8(0, 0); // SC_CONTROL_MSG_TYPE_INJECT_KEYCODE
  buf.writeUInt8(action, 1); // 0=DOWN, 1=UP
  buf.writeUInt32BE(keycode, 2);
  buf.writeUInt32BE(0, 6);
  buf.writeUInt32BE(0, 10);
  return buf;
}

async function stopSession(session) {
  if (!session || session.stopped) {
    return;
  }
  session.stopped = true;
  log('Stopping stream session...');

  if (session.videoSocket) {
    session.videoSocket.destroy();
    session.videoSocket = null;
  }
  if (session.controlSocket) {
    session.controlSocket.destroy();
    session.controlSocket = null;
  }
  if (session.ffmpegProc) {
    try {
      session.ffmpegProc.stdin.end();
    } catch {}
    if (!session.ffmpegProc.killed) {
      session.ffmpegProc.kill('SIGKILL');
    }
    session.ffmpegProc = null;
  }
  if (session.serverProc && !session.serverProc.killed) {
    session.serverProc.kill();
    session.serverProc = null;
  }
  if (session.adbPath && session.serial && session.localPort) {
    await runAdb(session.adbPath, ['-s', session.serial, 'forward', '--remove', `tcp:${session.localPort}`]).catch(
      () => {}
    );
  }
  if (activeSession === session) {
    activeSession = null;
  }
}

async function startStreamIntoPanel(panel, wsServer) {
  const myGen = ++sessionGeneration;

  if (activeSession) {
    await stopSession(activeSession);
  }
  if (myGen !== sessionGeneration) {
    return;
  }
  wsServer.clearLastFrame();

  const cfg = getConfig();
  const session = {
    stopped: false,
    adbPath: cfg.adbPath,
    serial: null,
    localPort: null,
    serverProc: null,
    ffmpegProc: null,
    videoSocket: null,
    controlSocket: null,
    ipcInFlight: false,
    pendingIpcFrame: null,
    flushIpcFrame: null
  };
  activeSession = session;

  const isAborted = () => session.stopped || myGen !== sessionGeneration;

  const post = (msg) => {
    if (!isAborted()) {
      panel.webview.postMessage(msg);
    }
  };

  session.flushIpcFrame = () => {
    if (isAborted() || session.ipcInFlight || !session.pendingIpcFrame) {
      return;
    }
    if (wsServer.clientCount() > 0) {
      session.pendingIpcFrame = null;
      return;
    }
    const frame = session.pendingIpcFrame;
    session.pendingIpcFrame = null;
    session.ipcInFlight = true;
    post({ type: 'frame', data: frame.toString('base64') });
  };

  try {
    const serverPath = await findScrcpyServerPath(cfg.scrcpyServerPath, cfg.scrcpyPath);
    if (isAborted()) {
      return;
    }
    if (!serverPath) {
      throw new Error(
        'scrcpy-server not found. Install scrcpy or set androidMirror.scrcpyServerPath in VS Code settings.'
      );
    }

    post({ type: 'status', text: 'Detecting USB device...' });
    const serial = await resolveTargetSerial(cfg.adbPath, cfg.deviceSerial);
    if (isAborted()) {
      return;
    }
    session.serial = serial;
    post({ type: 'device', serial });
    log(`Target device: ${serial}`);

    const version = await getScrcpyVersion(cfg.scrcpyPath);
    if (isAborted()) {
      return;
    }
    const majorVersion = parseInt(version.split('.')[0], 10) || 0;
    const isV4Plus = majorVersion >= 4;
    log(
      `scrcpy v${version} (raw H.264 mode), server=${serverPath}, maxSize=${cfg.maxSize}, fps=${cfg.maxFps}, q=${cfg.jpegQuality}`
    );

    post({ type: 'status', text: `Pushing scrcpy-server v${version}...` });
    await runAdb(cfg.adbPath, ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']).catch(() => {});
    await runAdb(cfg.adbPath, ['-s', serial, 'push', serverPath, REMOTE_SERVER_PATH], 20000);
    if (isAborted()) {
      return;
    }

    const scid = (Math.floor(Math.random() * 0x7fffffff) >>> 0).toString(16).padStart(8, '0');
    const localPort = await getFreePort();
    if (isAborted()) {
      return;
    }
    session.localPort = localPort;

    await runAdb(cfg.adbPath, ['-s', serial, 'forward', `tcp:${localPort}`, `localabstract:scrcpy_${scid}`]);
    if (isAborted()) {
      return;
    }

    const serverCmd = [
      `CLASSPATH=${REMOTE_SERVER_PATH}`,
      'app_process',
      '/',
      'com.genymobile.scrcpy.Server',
      version,
      `scid=${scid}`,
      'tunnel_forward=true',
      'audio=false',
      'control=true',
      'power_on=true',
      `stay_awake=${cfg.stayAwake ? 'true' : 'false'}`,
      'video_codec=h264',
      'video_codec_options=repeat-previous-frame-after:long=100000',
      `max_size=${cfg.maxSize}`,
      `video_bit_rate=${cfg.bitRate}`,
      `max_fps=${cfg.maxFps}`,
      'send_device_meta=false',
      isV4Plus ? 'send_stream_meta=false' : 'send_codec_meta=false',
      'send_frame_meta=false',
      'send_dummy_byte=true',
      'cleanup=true'
    ].join(' ');

    const serverProc = spawn(cfg.adbPath, ['-s', serial, 'shell', serverCmd], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    session.serverProc = serverProc;

    let serverLog = '';
    serverProc.stdout.on('data', (d) => {
      const text = d.toString();
      serverLog += text;
      log(`[scrcpy-server] ${text.trim()}`);
    });
    serverProc.stderr.on('data', (d) => {
      const text = d.toString();
      serverLog += text;
      log(`[scrcpy-server err] ${text.trim()}`);
    });
    serverProc.on('exit', (code) => {
      log(`scrcpy-server exited with code ${code}`);
      if (!isAborted()) {
        post({ type: 'error', text: `scrcpy-server exited (code ${code}). ${serverLog.trim()}`.trim() });
        stopSession(session);
      }
    });

    post({ type: 'status', text: 'Connecting video stream...' });
    const { socket: videoSocket, leftover } = await connectVideoSocket(localPort, isAborted);
    if (isAborted()) {
      videoSocket.destroy();
      return;
    }
    session.videoSocket = videoSocket;

    const controlSocket = await connectControlSocket(localPort);
    if (isAborted()) {
      controlSocket.destroy();
      return;
    }
    session.controlSocket = controlSocket;
    log('Video and control sockets connected.');

    const ffmpeg = spawn(
      cfg.ffmpegPath,
      [
        '-hide_banner',
        '-loglevel', 'warning',
        '-fflags', 'flush_packets+discardcorrupt',
        '-flags', 'low_delay',
        '-threads', '1',
        '-probesize', '2048',
        '-analyzeduration', '1',
        '-framerate', String(cfg.maxFps),
        '-f', 'h264',
        '-i', 'pipe:0',
        '-an',
        '-fps_mode', 'vfr',
        '-vf', `settb=1/${cfg.maxFps},setpts=N,format=yuvj420p`,
        '-c:v', 'mjpeg',
        '-strict', 'unofficial',
        '-q:v', String(cfg.jpegQuality),
        '-f', 'mpjpeg',
        '-boundary_tag', 'scrcpyframe',
        '-flush_packets', '1',
        'pipe:1'
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    session.ffmpegProc = ffmpeg;
    ffmpeg.stdin.on('error', () => {});

    let ffmpegErr = '';
    ffmpeg.stderr.on('data', (d) => {
      const text = d.toString().trim();
      if (text) {
        ffmpegErr += text + '\n';
        log(`[ffmpeg] ${text}`);
      }
    });
    ffmpeg.on('error', (err) => {
      if (!isAborted()) {
        post({ type: 'error', text: `Failed to start ffmpeg (${cfg.ffmpegPath}): ${err.message}` });
      }
    });
    ffmpeg.on('exit', (code) => {
      log(`ffmpeg exited with code ${code}`);
      if (!isAborted() && code !== 0) {
        post({ type: 'error', text: `ffmpeg error (code ${code}): ${ffmpegErr.trim()}`.trim() });
      }
    });

    post({ type: 'wsReady', url: wsServer.wsUrl });

    let mjpegBuf = Buffer.alloc(0);
    let expectedLen = -1;
    let totalFrames = 0;
    let loggedFirstStdout = false;
    let loggedIpcFallback = false;

    ffmpeg.stdout.on('data', (chunk) => {
      if (isAborted()) {
        return;
      }
      if (!loggedFirstStdout) {
        loggedFirstStdout = true;
        log(`First ffmpeg stdout chunk received (${chunk.length} bytes).`);
      }

      mjpegBuf = mjpegBuf.length ? Buffer.concat([mjpegBuf, chunk]) : chunk;

      while (!isAborted()) {
        if (expectedLen < 0) {
          const sepIdx = mjpegBuf.indexOf(HEADER_END);
          if (sepIdx === -1) {
            return;
          }
          const headerText = mjpegBuf.subarray(0, sepIdx).toString('ascii');
          mjpegBuf = mjpegBuf.subarray(sepIdx + 4);
          const lenMatch = headerText.match(/content-length:\s*(\d+)/i);
          if (!lenMatch) {
            continue;
          }
          expectedLen = parseInt(lenMatch[1], 10);
        }

        if (mjpegBuf.length < expectedLen) {
          return;
        }

        const jpegFrame = mjpegBuf.subarray(0, expectedLen);
        mjpegBuf = mjpegBuf.subarray(expectedLen);
        expectedLen = -1;

        if (jpegFrame.length > 2 && jpegFrame[0] === 0xff && jpegFrame[1] === 0xd8) {
          totalFrames += 1;
          if (totalFrames === 1) {
            log(`First JPEG frame decoded (${jpegFrame.length} bytes).`);
          }
          if (wsServer.clientCount() > 0) {
            wsServer.broadcast(jpegFrame);
          } else {
            // Автоматический резервный канал, если WebSocket ещё не подключён или заблокирован
            wsServer.broadcast(jpegFrame);
            if (!loggedIpcFallback && totalFrames >= 2) {
              loggedIpcFallback = true;
              log('Using IPC fallback channel for video frames.');
            }
            session.pendingIpcFrame = jpegFrame;
            session.flushIpcFrame();
          }
        }
      }
    });

    let totalH264Bytes = 0;
    let loggedFirstH264 = false;
    let logged4K = false;

    const feedH264 = (chunk) => {
      if (isAborted() || !chunk || chunk.length === 0) {
        return;
      }
      totalH264Bytes += chunk.length;
      if (!loggedFirstH264) {
        loggedFirstH264 = true;
        const headHex = chunk.subarray(0, 8).toString('hex');
        log(`First raw H.264 chunk received (${chunk.length} bytes, head=${headHex}).`);
      } else if (!logged4K && totalH264Bytes >= 4096) {
        logged4K = true;
        log(`Received ${totalH264Bytes} bytes of raw H.264.`);
      }
      if (ffmpeg.stdin.writable) {
        ffmpeg.stdin.write(chunk);
      }
    };

    videoSocket.on('data', feedH264);

    videoSocket.on('error', (err) => {
      if (!isAborted()) {
        post({ type: 'error', text: `Video stream error: ${err.message}` });
      }
    });

    videoSocket.on('close', () => {
      if (!isAborted()) {
        post({ type: 'status', text: 'USB connection closed. Click Reconnect.' });
      }
    });

    if (leftover && leftover.length > 0) {
      feedH264(leftover);
    }
    videoSocket.resume();
  } catch (err) {
    if (!isAborted()) {
      log(`Start failed: ${err.message}`);
      post({ type: 'error', text: err.message });
    }
    await stopSession(session);
  }
}

function getWebviewHtml(wsPort) {
  const nonce = crypto.randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src ws://127.0.0.1:${wsPort} ws://localhost:${wsPort} http://127.0.0.1:${wsPort}; img-src blob: data:;">
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #0d0d0d;
      color: var(--vscode-foreground, #cccccc);
      font-family: var(--vscode-font-family, sans-serif);
      display: flex;
      flex-direction: column;
      user-select: none;
    }
    .toolbar {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 8px;
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      background: var(--vscode-sideBar-background, #252526);
      font-size: 12px;
      flex-shrink: 0;
    }
    .toolbar button {
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-button-secondaryForeground, #ffffff);
      border: none;
      border-radius: 3px;
      padding: 3px 8px;
      cursor: pointer;
      font-size: 12px;
    }
    .toolbar button:hover {
      background: var(--vscode-button-secondaryHoverBackground, #45494e);
    }
    .toolbar button.primary {
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #ffffff);
    }
    .status {
      margin-left: auto;
      opacity: 0.85;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .stage {
      flex: 1;
      min-height: 0;
      min-width: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      position: relative;
    }
    #screen {
      display: block;
      opacity: 0;
      background: #000;
      touch-action: none;
      cursor: pointer;
      transition: opacity 0.12s ease-out;
    }
    .placeholder {
      position: absolute;
      opacity: 0.75;
      font-size: 13px;
      pointer-events: none;
      text-align: center;
      padding: 0 16px;
    }
    .error-banner {
      position: absolute;
      bottom: 16px;
      left: 50%;
      transform: translateX(-50%);
      max-width: 92%;
      background: var(--vscode-inputValidation-errorBackground, #5a1d1d);
      border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100);
      color: #fff;
      padding: 8px 12px;
      border-radius: 4px;
      font-size: 12px;
      white-space: pre-wrap;
      display: none;
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <button class="primary" id="btnReconnect">Reconnect</button>
    <button id="btnMaximize">Maximize</button>
    <button id="btnPower" title="Wake / Power">Power</button>
    <button id="btnBack" title="Right-click on screen">Back</button>
    <button id="btnHome" title="Middle-click on screen">Home</button>
    <button id="btnRecents">Recents</button>
    <span class="status" id="status">Initializing...</span>
  </div>
  <div class="stage" id="stage">
    <canvas id="screen" width="540" height="960"></canvas>
    <div class="placeholder" id="placeholder">Connecting over USB... Unlock your Android screen.</div>
    <div class="error-banner" id="errorBanner"></div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const stageEl = document.getElementById('stage');
    const canvas = document.getElementById('screen');
    const ctx = canvas.getContext('2d', { alpha: false });
    const placeholderEl = document.getElementById('placeholder');
    const statusEl = document.getElementById('status');
    const errorEl = document.getElementById('errorBanner');

    let videoWidth = 540;
    let videoHeight = 960;
    let deviceLabel = 'USB';
    let dragging = false;

    let ws = null;
    let latestBuf = null;
    let latestBase64 = null;
    let rendering = false;
    let firstShown = false;
    let renderedInSecond = 0;

    function logToHost(text) {
      vscode.postMessage({ type: 'webviewLog', text });
    }

    function showStatus(text) {
      statusEl.textContent = text;
    }

    function showError(text) {
      errorEl.textContent = text;
      errorEl.style.display = 'block';
      showStatus('Error');
    }

    function clearError() {
      errorEl.style.display = 'none';
    }

    function fitScreen() {
      const availW = stageEl.clientWidth;
      const availH = stageEl.clientHeight;
      if (!availW || !availH || !videoWidth || !videoHeight) {
        return;
      }
      const scale = Math.min(availW / videoWidth, availH / videoHeight);
      canvas.style.width = Math.floor(videoWidth * scale) + 'px';
      canvas.style.height = Math.floor(videoHeight * scale) + 'px';
    }

    new ResizeObserver(fitScreen).observe(stageEl);

    setInterval(() => {
      if (firstShown) {
        showStatus(deviceLabel + ' (' + videoWidth + '×' + videoHeight + ') • ' + renderedInSecond + ' FPS');
        renderedInSecond = 0;
      }
    }, 1000);

    function base64ToUint8Array(b64) {
      const bin = atob(b64);
      const len = bin.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      return bytes;
    }

    async function drawBlob(blob) {
      const bmp = await createImageBitmap(blob);

      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        videoWidth = bmp.width;
        videoHeight = bmp.height;
        fitScreen();
      }

      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      renderedInSecond += 1;

      if (!firstShown) {
        firstShown = true;
        placeholderEl.style.display = 'none';
        canvas.style.opacity = '1';
        fitScreen();
        logToHost('First frame rendered (' + videoWidth + 'x' + videoHeight + ').');
      }
    }

    async function pumpRender() {
      if (rendering || (!latestBuf && !latestBase64)) {
        return;
      }
      rendering = true;
      try {
        while (latestBuf || latestBase64) {
          if (latestBuf) {
            const buf = latestBuf;
            latestBuf = null;
            latestBase64 = null;
            await drawBlob(new Blob([buf], { type: 'image/jpeg' }));
          } else if (latestBase64) {
            const b64 = latestBase64;
            latestBase64 = null;
            const bytes = base64ToUint8Array(b64);
            await drawBlob(new Blob([bytes], { type: 'image/jpeg' }));
            vscode.postMessage({ type: 'frameAck' });
          }
        }
      } catch (err) {
        const errMsg = err && err.message ? err.message : String(err);
        logToHost('Render error: ' + errMsg);
        showError('Render error: ' + errMsg);
        vscode.postMessage({ type: 'frameAck' });
      } finally {
        rendering = false;
        if (latestBuf || latestBase64) {
          pumpRender();
        }
      }
    }

    function connectWebSocket(url) {
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      logToHost('Connecting WebSocket: ' + url.replace(/token=.*/, 'token=***'));
      try {
        ws = new WebSocket(url);
      } catch (err) {
        logToHost('WebSocket init failed: ' + (err && err.message ? err.message : String(err)));
        return;
      }
      ws.binaryType = 'arraybuffer';

      ws.onopen = () => {
        logToHost('WebSocket open.');
        showStatus('Connected, waiting for frames...');
      };

      ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          latestBuf = event.data;
          pumpRender();
        }
      };

      ws.onerror = () => {
        logToHost('WebSocket error (fallback IPC remains active).');
      };

      ws.onclose = (ev) => {
        logToHost('WebSocket closed (code ' + ev.code + ').');
        ws = null;
      };
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg.type === 'status') {
        clearError();
        showStatus(msg.text);
        return;
      }
      if (msg.type === 'error') {
        showError(msg.text);
        return;
      }
      if (msg.type === 'device') {
        deviceLabel = 'USB ' + msg.serial;
        return;
      }
      if (msg.type === 'wsReady') {
        clearError();
        connectWebSocket(msg.url);
        return;
      }
      if (msg.type === 'frame') {
        latestBase64 = msg.data;
        pumpRender();
      }
    });

    function getTouchCoords(e) {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) {
        return null;
      }
      const x = ((e.clientX - rect.left) / rect.width) * videoWidth;
      const y = ((e.clientY - rect.top) / rect.height) * videoHeight;
      return {
        x: Math.max(0, Math.min(videoWidth - 1, x)),
        y: Math.max(0, Math.min(videoHeight - 1, y)),
        width: videoWidth,
        height: videoHeight
      };
    }

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        vscode.postMessage({ type: 'key', keycode: 3 }); // HOME
        return;
      }
      if (e.button !== 0) {
        return;
      }
      e.preventDefault();
      const coords = getTouchCoords(e);
      if (!coords) {
        return;
      }
      dragging = true;
      canvas.setPointerCapture(e.pointerId);
      vscode.postMessage({ type: 'touch', action: 0, ...coords });
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!dragging) {
        return;
      }
      const coords = getTouchCoords(e);
      if (coords) {
        vscode.postMessage({ type: 'touch', action: 2, ...coords });
      }
    });

    function endDrag(e) {
      if (!dragging) {
        return;
      }
      dragging = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
      const coords = getTouchCoords(e);
      if (coords) {
        vscode.postMessage({ type: 'touch', action: 1, ...coords });
      }
    }

    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      vscode.postMessage({ type: 'key', keycode: 4 }); // BACK
    });

    document.getElementById('btnReconnect').addEventListener('click', () => {
      firstShown = false;
      latestBuf = null;
      latestBase64 = null;
      canvas.style.opacity = '0';
      placeholderEl.style.display = 'block';
      vscode.postMessage({ type: 'reconnect' });
    });
    document.getElementById('btnMaximize').addEventListener('click', () => {
      vscode.postMessage({ type: 'toggleMaximize' });
    });
    document.getElementById('btnPower').addEventListener('click', () => {
      vscode.postMessage({ type: 'key', keycode: 26 }); // POWER
    });
    document.getElementById('btnBack').addEventListener('click', () => {
      vscode.postMessage({ type: 'key', keycode: 4 }); // BACK
    });
    document.getElementById('btnHome').addEventListener('click', () => {
      vscode.postMessage({ type: 'key', keycode: 3 }); // HOME
    });
    document.getElementById('btnRecents').addEventListener('click', () => {
      vscode.postMessage({ type: 'key', keycode: 187 }); // APP_SWITCH
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}

function activate(context) {
  outputChannel = vscode.window.createOutputChannel('Android Screen Mirror');
  context.subscriptions.push(outputChannel);

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.text = '$(device-mobile) Android Mirror';
  statusBarItem.tooltip = 'Open Android Screen Mirror tab (USB)';
  statusBarItem.command = 'androidMirror.openTab';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  const openTabCmd = vscode.commands.registerCommand('androidMirror.openTab', async () => {
    if (currentPanel && currentWsServer) {
      currentPanel.reveal(vscode.ViewColumn.Active);
      if (!activeSession || activeSession.stopped) {
        await startStreamIntoPanel(currentPanel, currentWsServer);
      }
      return;
    }

    const wsServer = await createWsStreamServer();
    currentWsServer = wsServer;

    const panel = vscode.window.createWebviewPanel(
      'androidMirrorTab',
      'Android Mirror',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        portMapping: [
          {
            webviewPort: wsServer.port,
            extensionHostPort: wsServer.port
          }
        ]
      }
    );
    currentPanel = panel;

    let started = false;

    panel.webview.onDidReceiveMessage(
      async (msg) => {
        if (msg.type === 'ready') {
          if (!started) {
            started = true;
            await startStreamIntoPanel(panel, wsServer);
          }
        } else if (msg.type === 'frameAck') {
          if (activeSession && !activeSession.stopped) {
            activeSession.ipcInFlight = false;
            if (activeSession.flushIpcFrame) {
              activeSession.flushIpcFrame();
            }
          }
        } else if (msg.type === 'webviewLog') {
          log(`[webview] ${msg.text}`);
        } else if (msg.type === 'touch') {
          if (activeSession && activeSession.controlSocket && !activeSession.controlSocket.destroyed) {
            activeSession.controlSocket.write(buildTouchPacket(msg));
          }
        } else if (msg.type === 'key') {
          if (activeSession && activeSession.controlSocket && !activeSession.controlSocket.destroyed) {
            activeSession.controlSocket.write(buildKeycodePacket(0, msg.keycode));
            activeSession.controlSocket.write(buildKeycodePacket(1, msg.keycode));
          }
        } else if (msg.type === 'toggleMaximize') {
          await vscode.commands.executeCommand('workbench.action.toggleMaximizeEditorGroup');
        } else if (msg.type === 'reconnect') {
          await startStreamIntoPanel(panel, wsServer);
        }
      },
      null,
      context.subscriptions
    );

    panel.onDidDispose(
      async () => {
        currentPanel = null;
        if (activeSession) {
          await stopSession(activeSession);
        }
        if (currentWsServer === wsServer) {
          currentWsServer = null;
        }
        wsServer.close();
      },
      null,
      context.subscriptions
    );

    panel.webview.html = getWebviewHtml(wsServer.port);
  });

  const stopStreamCmd = vscode.commands.registerCommand('androidMirror.stopStream', async () => {
    if (activeSession) {
      await stopSession(activeSession);
      vscode.window.showInformationMessage('Android Screen Mirror stopped.');
    }
  });

  context.subscriptions.push(openTabCmd, stopStreamCmd);
}

async function deactivate() {
  if (activeSession) {
    await stopSession(activeSession);
  }
  if (currentWsServer) {
    currentWsServer.close();
    currentWsServer = null;
  }
}

module.exports = { activate, deactivate };
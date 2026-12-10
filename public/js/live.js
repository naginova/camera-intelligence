/**
 * WebSocket connection to the server. Receives:
 *  - text messages: JSON ({ type: 'cameras' | 'status', ... })
 *  - binary messages: [1 byte id length][camera id][JPEG]
 */
export class LiveConnection {
  constructor({ onMessage, onFrame, onStateChange }) {
    this.onMessage = onMessage;
    this.onFrame = onFrame;
    this.onStateChange = onStateChange;
    this.decoder = new TextDecoder();
    this.retryDelay = 1000;
    this.socket = null;
  }

  connect() {
    const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${protocol}://${location.host}/ws`);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    this.onStateChange('connecting');

    socket.addEventListener('open', () => {
      this.retryDelay = 1000;
      this.onStateChange('online');
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        try {
          this.onMessage(JSON.parse(event.data));
        } catch (err) {
          console.warn('Ignoring malformed server message', err);
        }
        return;
      }
      const bytes = new Uint8Array(event.data);
      const idLength = bytes[0];
      const id = this.decoder.decode(bytes.subarray(1, 1 + idLength));
      const jpeg = new Blob([bytes.subarray(1 + idLength)], { type: 'image/jpeg' });
      this.onFrame(id, jpeg);
    });

    socket.addEventListener('close', () => {
      this.onStateChange('offline');
      setTimeout(() => this.connect(), this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, 15000);
    });
  }
}

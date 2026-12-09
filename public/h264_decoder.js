/**
 * Hardware-accelerated WebCodecs H.264 Annex-B Stream Decoder (60fps 1080p Zero-Lag).
 *
 * Parses ZH26 binary packets from /ws/stream?codec=auto:
 *   Bytes 0..3   : ASCII "ZH26"
 *   Byte  4      : flags (bit 0 = IDR keyframe)
 *   Bytes 5..7   : reserved
 *   Bytes 8..11  : uint32 big-endian timestamp (ms)
 *   Bytes 12..15 : uint32 big-endian sequence number
 *   Bytes 16..   : raw Annex-B H.264 Access Unit (AUD + SPS/PPS/IDR or P-slice)
 */

export function isWebCodecsH264Supported() {
  return (
    typeof window !== 'undefined' &&
    typeof window.VideoDecoder === 'function' &&
    typeof window.EncodedVideoChunk === 'function'
  );
}

export function isZH26Packet(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 20) return false;
  const v = new Uint8Array(arrayBuffer, 0, 4);
  return v[0] === 0x5a && v[1] === 0x48 && v[2] === 0x32 && v[3] === 0x36; // "ZH26"
}

export class H264StreamDecoder {
  constructor({ canvas, ctx, onFrame, onStatus }) {
    this.canvas = canvas;
    this.ctx = ctx;
    this.onFrame = onFrame || (() => {});
    this.onStatus = onStatus || (() => {});
    this.decoder = null;
    this.configured = false;
    this.codec = 'avc1.42c02a';
    this.width = 1920;
    this.height = 1080;
    this.needsKeyFrame = true;
    this.active = false;
    this.decodedFrames = 0;
  }

  configure({ codec = 'avc1.42c02a', width = 1920, height = 1080 } = {}) {
    if (!isWebCodecsH264Supported()) return false;
    this.codec = codec || this.codec;
    this.width = width || this.width;
    this.height = height || this.height;

    if (this.canvas.width !== this.width || this.canvas.height !== this.height) {
      this.canvas.width = this.width;
      this.canvas.height = this.height;
    }

    this.reset();
    try {
      this.decoder = new window.VideoDecoder({
        output: (videoFrame) => {
          try {
            if (
              this.canvas.width !== videoFrame.displayWidth ||
              this.canvas.height !== videoFrame.displayHeight
            ) {
              this.canvas.width = videoFrame.displayWidth;
              this.canvas.height = videoFrame.displayHeight;
            }
            this.ctx.drawImage(videoFrame, 0, 0, this.canvas.width, this.canvas.height);
            this.decodedFrames++;
            this.active = true;
            this.onFrame(videoFrame.displayWidth, videoFrame.displayHeight);
          } finally {
            videoFrame.close();
          }
        },
        error: (err) => {
          this.needsKeyFrame = true;
          this.onStatus(`H.264 recover: ${err?.message || 'decode reset'}`);
        },
      });

      this.decoder.configure({
        codec: this.codec,
        codedWidth: this.width,
        codedHeight: this.height,
        hardwareAcceleration: 'prefer-hardware',
        optimizeForLatency: true,
      });
      this.configured = true;
      this.needsKeyFrame = true;
      this.onStatus(`H.264 60fps (${this.codec})`);
      return true;
    } catch (err) {
      this.configured = false;
      this.onStatus(`H.264 fallback: ${err?.message || 'unsupported'}`);
      return false;
    }
  }

  feedPacket(arrayBuffer) {
    if (!isZH26Packet(arrayBuffer)) return false;
    if (!this.configured || !this.decoder || this.decoder.state === 'closed') {
      if (!this.configure({ codec: this.codec, width: this.width, height: this.height })) {
        return false;
      }
    }

    const view = new DataView(arrayBuffer);
    const flags = view.getUint8(4);
    const isKey = (flags & 1) === 1;
    const tsMs = view.getUint32(8, false);
    const payload = new Uint8Array(arrayBuffer, 16);

    if (this.needsKeyFrame) {
      if (!isKey) return true; // Drop delta until IDR arrives
      this.needsKeyFrame = false;
    }

    // Zero-lag backpressure guard: never let decoder build frame queue
    if (this.decoder.decodeQueueSize > 3) {
      if (!isKey) {
        this.needsKeyFrame = true;
        return true;
      }
    }

    try {
      const chunk = new window.EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: tsMs * 1000,
        data: payload,
      });
      this.decoder.decode(chunk);
      return true;
    } catch {
      this.needsKeyFrame = true;
      return false;
    }
  }

  reset() {
    this.active = false;
    this.configured = false;
    this.needsKeyFrame = true;
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {}
      this.decoder = null;
    }
  }
}

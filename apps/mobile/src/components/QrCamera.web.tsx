import { useEffect, useRef } from 'react';
import Constants from 'expo-constants';
import { prepareZXingModule, purgeZXingModule, readBarcodes } from 'zxing-wasm/reader';

/**
 * The web build's QR camera: getUserMedia into a <video>, each frame copied through a
 * <canvas>, decoded by zxing (the same WebAssembly decoder the `barcode-detector`
 * polyfill wraps).
 *
 * Why not expo-camera's web scanner, which the native build's `QrCamera.tsx` uses:
 *
 * - On a browser with no BarcodeDetector — every iPhone, whatever the browser — it
 *   grabs frames with `createImageBitmap(video)`, and on iOS Safari it decoded nothing
 *   from a sharp, well-lit label that Chromium read from the same pixels. A canvas
 *   `drawImage(video)` is the frame grab every browser supports.
 * - It never asks for a resolution, so iOS hands over 640x480 and a signed label's
 *   dense QR gets a few pixels per module. This asks for 1920x1080.
 * - It swallows every error. A decoder that fails to load here says so on screen.
 * - Its decoder is fetched from a CDN (jsDelivr). Here it is served from our own origin
 *   (`scripts/copy-web-assets.mjs` copies it into the export), so a network that blocks
 *   the CDN cannot stop scanning.
 *
 * Only the part of the frame the person can SEE is decoded (the video is shown
 * `object-fit: cover`, cropped to the viewfinder), which is both faster and what they
 * are aiming with.
 */

const BASE_URL = (Constants.expoConfig?.experiments?.baseUrl ?? '').replace(/\/$/, '');
const WASM_URL = `${BASE_URL}/zxing_reader.wasm`;

let prepared = false;
function prepare() {
  if (prepared) return;
  prepared = true;
  prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) =>
        path.endsWith('.wasm') ? WASM_URL : prefix + path,
    },
  });
}

/** Longest side of the image handed to the decoder. Larger is slower, not better. */
const MAX_DECODE_SIDE = 1280;
/** Pause between decodes. One decode is ~20-80 ms on a phone. */
const DECODE_GAP_MS = 120;

export function QrCamera({
  onCode,
  onError,
}: {
  onCode: (data: string) => void;
  onError?: (message: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // The latest callbacks, without restarting the camera whenever they change.
  const onCodeRef = useRef(onCode);
  const onErrorRef = useRef(onError);
  onCodeRef.current = onCode;
  onErrorRef.current = onError;

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const fail = (what: string, err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      onErrorRef.current?.(`${what}: ${detail}`);
    };

    const tick = async () => {
      if (stopped) return;
      const video = videoRef.current;
      try {
        if (video && ctx && video.readyState >= 2 && video.videoWidth > 0) {
          const imageData = grabVisible(video, canvas, ctx);
          const results = await readBarcodes(imageData, {
            formats: ['QRCode'],
            tryHarder: true,
            maxNumberOfSymbols: 1,
          });
          const hit = results.find((r) => r.isValid && r.text);
          if (hit && !stopped) onCodeRef.current(hit.text);
        }
      } catch (err) {
        // The decoder failing to load is fatal and says so; anything else is one
        // bad frame, and the next one is tried.
        if (!stopped) {
          // Forget the failed load, so opening the scanner again tries afresh rather
          // than reusing a rejected module (a dropped connection is not permanent).
          purgeZXingModule();
          prepared = false;
          fail('The scanner could not start', err);
          return;
        }
      }
      if (!stopped) timer = setTimeout(() => void tick(), DECODE_GAP_MS);
    };

    (async () => {
      prepare();
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
        });
      } catch (err) {
        fail('The camera could not start', err);
        return;
      }
      if (stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      // Continuous focus where the browser offers it (Chrome on Android does; Safari
      // focuses continuously on its own and ignores this).
      const [track] = stream.getVideoTracks();
      track
        ?.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] })
        .catch(() => undefined);
      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      try {
        await video.play();
      } catch {
        // iOS refuses play() without a gesture unless the video is muted and inline,
        // which it is; autoPlay below covers the rest.
      }
      void tick();
    })();

    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <video
      ref={videoRef}
      autoPlay
      muted
      playsInline
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        objectFit: 'cover',
      }}
    />
  );
}

/** The part of the frame visible in the viewfinder (`object-fit: cover`), scaled so
 *  its longest side is at most MAX_DECODE_SIDE. */
function grabVisible(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
): ImageData {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const ew = video.clientWidth || vw;
  const eh = video.clientHeight || vh;
  const cover = Math.max(ew / vw, eh / vh);
  const sw = Math.min(vw, ew / cover);
  const sh = Math.min(vh, eh / cover);
  const sx = (vw - sw) / 2;
  const sy = (vh - sh) / 2;
  const shrink = Math.min(1, MAX_DECODE_SIDE / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * shrink));
  const h = Math.max(1, Math.round(sh * shrink));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

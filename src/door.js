// Camera loop for the door page. Frames are decoded on the device and never stored or sent.
import jsQR from 'jsqr';

export async function startScanner(video, onCode) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'environment' } });
  video.srcObject = stream;
  await video.play();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let last = '';
  let lastSeen = 0;
  const timer = setInterval(() => {
    if (!video.videoWidth) return;
    const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const text = jsQR(data, width, height, { inversionAttempts: 'dontInvert' })?.data;
    if (!text) return;
    // A ticket held in front of the camera is one scan, not many.
    const repeat = text === last && Date.now() - lastSeen < 3000;
    last = text;
    lastSeen = Date.now();
    if (!repeat) onCode(text);
  }, 180);
  return () => {
    clearInterval(timer);
    stream.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  };
}

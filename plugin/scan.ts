import { Platform } from "obsidian";
import { parseLink } from "../shared/pairing.mjs";

// Decode only in memory. Camera frames never go to disk or to the server.
async function decode(
  source: HTMLVideoElement | HTMLImageElement,
  width: number,
  height: number,
) {
  const canvas = source.ownerDocument.createElement("canvas");
  const scale = Math.min(
    1,
    (source.tagName === "VIDEO" ? 800 : 1600) / Math.max(width, height),
  );
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw Error("Canvas unavailable");
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { default: jsQR } = await import("jsqr");
  return jsQR(pixels.data, pixels.width, pixels.height)?.data;
}

export function scanView(
  el: HTMLElement,
  open: (link: string) => void,
  back: () => void,
  paste: () => void,
) {
  const doc = el.ownerDocument;
  const win = el.win;
  const video = el.createEl("video", { cls: "cobalt-sync-camera" });
  video.muted = true;
  video.playsInline = true;
  video.hidden = true;
  const status = el.createEl("p", {
    cls: "setting-item-description",
    text: "Opening camera…",
    attr: { role: "status" },
  });
  const photo = el.createEl("input", {
    type: "file",
    attr: { accept: "image/*", "aria-label": "QR code image" },
  });
  photo.hidden = true;
  const choose = el.createEl("button", { text: "Choose a photo" });
  const retry = el.createEl("button", { text: "Try camera again" });
  const useLink = el.createEl("button", { text: "Paste link" });
  retry.hidden = useLink.hidden = true;
  useLink.onclick = paste;
  retry.onclick = () => {
    retry.hidden = useLink.hidden = true;
    status.setText("Opening camera…");
    cameraRequested = true;
    void start();
  };
  const cancel = el.createEl("button", { text: "Back" });
  cancel.onclick = back;
  choose.onclick = () => photo.click();

  let closed = false;
  let stream: MediaStream | undefined;
  let timer: number | undefined;
  let imageUrl: string | undefined;
  const stopCamera = () => {
    win.clearTimeout(timer);
    stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    stream = undefined;
    video.srcObject = null;
    video.hidden = true;
  };
  const leave = () => {
    if (!closed) back();
  };
  const visibility = () => {
    if (doc.hidden && !closed) {
      cameraRequested = false;
      stopCamera();
      retry.hidden = useLink.hidden = false;
      status.setText("Camera paused.");
    }
  };
  doc.addEventListener("visibilitychange", visibility);
  win.addEventListener("pagehide", leave);
  function close() {
    closed = true;
    stopCamera();
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    doc.removeEventListener("visibilitychange", visibility);
    win.removeEventListener("pagehide", leave);
  }
  function accept(value: string | undefined) {
    if (!value) return false;
    if (!parseLink(value)) {
      status.setText("That code isn’t for Cobalt Sync. Try another code.");
      return false;
    }
    close();
    open(value);
    return true;
  }
  function unavailable(error?: unknown) {
    if (closed) return;
    cameraRequested = false;
    stopCamera();
    const reason = (error as { name?: string })?.name;
    const denied = reason === "NotAllowedError" || reason === "SecurityError";
    retry.hidden = !win.navigator.mediaDevices?.getUserMedia;
    useLink.hidden = false;
    status.setText(
      denied
        ? Platform.isMacOS
          ? "Camera access is blocked. On your Mac, check System Settings → Privacy & Security → Camera for Obsidian."
          : "Camera access is blocked. Check your camera permissions for Obsidian."
        : reason === "NotFoundError"
          ? "No camera found. Connect a webcam or paste the link."
          : reason === "NotReadableError"
            ? "Couldn’t start the camera. Close other apps using it and try again."
            : "Camera unavailable. Choose a photo of the code or paste the link.",
    );
  }

  // A permission prompt may resolve after the user has left this screen.
  let cameraRequested = true;
  async function frame() {
    if (closed || !stream) return;
    if (!el.isConnected || doc.hidden) return close();
    try {
      if (video.readyState >= 2 && video.videoWidth) {
        const value = await decode(video, video.videoWidth, video.videoHeight);
        if (closed || !stream || accept(value)) return;
      }
      timer = win.setTimeout(() => void frame(), 220);
    } catch {
      unavailable();
    }
  }
  async function start() {
    try {
      const mobile =
        Platform.isMobile || doc.body.classList.contains("is-phone");
      const media = await win.navigator.mediaDevices.getUserMedia({
        video: mobile
          ? { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }
          : true,
        audio: false,
      });
      if (closed || !cameraRequested || !el.isConnected || doc.hidden) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = media;
      media.getVideoTracks()[0].onended = unavailable;
      video.srcObject = media;
      video.hidden = false;
      // Some webviews grant access without delivering a first frame.
      timer = win.setTimeout(unavailable, 10000);
      await video.play();
      win.clearTimeout(timer);
      if (closed || !stream) return;
      status.setText("Point your camera at the QR code.");
      void frame();
    } catch (error) {
      if (cameraRequested) unavailable(error);
    }
  }
  photo.onchange = async () => {
    const file = photo.files?.[0];
    if (!file || closed) return;
    cameraRequested = false;
    stopCamera();
    photo.value = "";
    if (
      !/^image\/(png|jpe?g|webp|heif|heic)$/i.test(file.type) ||
      file.size > 20 * 1024 * 1024
    ) {
      status.setText("Choose a screenshot or photo smaller than 20 MB.");
      return;
    }
    choose.disabled = true;
    try {
      const img = doc.createElement("img");
      imageUrl = URL.createObjectURL(file);
      img.src = imageUrl;
      await img.decode();
      if (closed || !el.isConnected) return;
      const value = await decode(img, img.naturalWidth, img.naturalHeight);
      if (closed || !el.isConnected) return;
      if (!value) status.setText("No QR code found. Try a closer photo.");
      else accept(value);
    } catch {
      if (!closed)
        status.setText("Couldn’t read that photo. Try a screenshot.");
    } finally {
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = undefined;
      choose.disabled = false;
    }
  };
  void start();
  return close;
}

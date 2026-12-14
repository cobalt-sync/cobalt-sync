import { imageSize } from "image-size";
import { photoSize } from "../shared/profile.mjs";
import type { Person } from "./channel";

export function avatar(
  el: HTMLElement,
  person: Person,
  pixels?: string | null,
) {
  const badge = el.createSpan({
    cls: "cobalt-sync-avatar cobalt-sync-" + person.tone,
    attr: { "aria-label": person.name },
  });
  if (!pixels) {
    badge.setText(
      person.name
        .split(" ")
        .map((part) => part[0])
        .join(""),
    );
    return badge;
  }
  const canvas = badge.createEl("canvas", { attr: { "aria-hidden": "true" } });
  canvas.width = canvas.height = photoSize;
  const ctx = canvas.getContext("2d")!;
  const image = ctx.createImageData(photoSize, photoSize);
  image.data.set(Buffer.from(pixels, "base64"));
  ctx.putImageData(image, 0, 0);
  return badge;
}

async function thumbnail(file: File) {
  if (!file.size || file.size > 8 * 1024 * 1024) throw Error("size");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const format =
    bytes[0] === 0xff && bytes[1] === 0xd8
      ? "jpg"
      : bytes[0] === 0x89 && bytes[1] === 0x50
        ? "png"
        : String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP"
          ? "webp"
          : "";
  if (!format) throw Error("format");
  const { width, height, type } = imageSize(bytes);
  if (
    type !== format ||
    !(width > 0 && height > 0) ||
    width * height > 24_000_000 ||
    Math.max(width, height) > 10000
  )
    throw Error("dimensions");
  const source = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = photoSize;
    const ctx = canvas.getContext("2d")!;
    const size = Math.min(source.width, source.height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      source,
      (source.width - size) / 2,
      (source.height - size) / 2,
      size,
      size,
      0,
      0,
      photoSize,
      photoSize,
    );
    return Buffer.from(
      ctx.getImageData(0, 0, photoSize, photoSize).data,
    ).toString("base64");
  } finally {
    source.close();
  }
}

export function photoControls(
  title: HTMLElement,
  identity: HTMLElement,
  person: Person,
  current: string | null,
  save: (pixels: string | null) => void,
) {
  const controls = identity.createDiv({ cls: "cobalt-sync-photo-controls" });
  const file = controls.createEl("input", {
    type: "file",
    attr: {
      accept: "image/png,image/jpeg,image/webp",
      "aria-label": "Choose profile image",
    },
  });
  file.hidden = true;
  const choose = controls.createEl("button", {
    text: current ? "Change photo" : "Choose photo",
  });
  const clear = controls.createEl("button", { text: "Use initials" });
  const confirm = controls.createEl("button", { text: "Save photo" });
  const cancel = controls.createEl("button", { text: "Cancel" });
  const detail = identity.createDiv({
    cls: "setting-item-description cobalt-sync-photo-detail",
    attr: { "aria-live": "polite" },
  });
  let draft: string | undefined;
  let badge = avatar(title, person, current);
  title.prepend(badge);
  function render() {
    badge.remove();
    badge = avatar(title, person, draft ?? current);
    title.prepend(badge);
    choose.setText(current ? "Change photo" : "Choose photo");
    choose.hidden = draft !== undefined;
    clear.hidden = !current || draft !== undefined;
    confirm.hidden = cancel.hidden = draft === undefined;
    detail.setText(
      draft === undefined
        ? ""
        : "Visible to everyone in this vault. Earlier thumbnails stay in encrypted history.",
    );
  }
  function apply(value: string | null) {
    try {
      save(value);
      current = value;
      draft = undefined;
      render();
      choose.focus();
    } catch {
      detail.setText(
        "Couldn’t save your photo. Check local storage and try again.",
      );
    }
  }
  choose.onclick = () => file.click();
  clear.onclick = () => apply(null);
  cancel.onclick = () => {
    draft = undefined;
    render();
    choose.focus();
  };
  confirm.onclick = () => {
    if (draft !== undefined) apply(draft);
  };
  file.onchange = async () => {
    const selected = file.files?.[0];
    file.value = "";
    if (!selected) return;
    choose.disabled = clear.disabled = true;
    try {
      draft = await thumbnail(selected);
      render();
      confirm.focus();
    } catch {
      detail.setText(
        "Choose a PNG, JPEG or WebP up to 8 MB and 24 megapixels.",
      );
    } finally {
      choose.disabled = clear.disabled = false;
    }
  };
  render();
}

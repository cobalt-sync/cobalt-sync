import assert from "node:assert/strict";

const controls = ".cobalt-sync-photo-controls";
export async function uploadPhoto(settings, b, until) {
  const input = settings.locator(controls + " input");
  const button = (name) =>
    settings.locator(controls).getByRole("button", { name, exact: true });
  await input.setInputFiles({
    name: "broken.png",
    mimeType: "image/png",
    buffer: Buffer.from("not an image"),
  });
  await settings
    .locator(".cobalt-sync-photo-detail")
    .filter({ hasText: "Choose a PNG" })
    .waitFor();
  assert.equal(await b.locator(".cobalt-sync-rail canvas").count(), 0);
  // A nonsquare synthetic upload. Cropping must discard the colored edges.
  const image = await settings.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 192;
    canvas.height = 96;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ef476f";
    ctx.fillRect(0, 0, 192, 96);
    ctx.fillStyle = "#239889";
    ctx.fillRect(48, 0, 96, 96);
    ctx.fillStyle = "#fcdea9";
    ctx.beginPath();
    ctx.arc(96, 48, 30, 0, 2 * Math.PI);
    ctx.fill();
    return canvas.toDataURL().split(",")[1];
  });
  const file = {
    name: "PRIVATE-AVATAR-CROP.png",
    mimeType: "image/png",
    buffer: Buffer.from(image, "base64"),
  };
  await input.setInputFiles(file);
  await button("Cancel").click();
  assert.equal(
    await settings.locator(".cobalt-sync-profile:first-child canvas").count(),
    0,
  );
  assert.equal(await b.locator(".cobalt-sync-rail canvas").count(), 0);
  await input.setInputFiles(file);
  await button("Save photo").click();
  await until(
    "a cropped photo reaches the collaborator after explicit save",
    () => seesPhoto(b),
  );
  const pixels = await b.evaluate(() => {
    const canvas = document.querySelector(".cobalt-sync-rail canvas");
    return Array.from(canvas.getContext("2d").getImageData(0, 0, 96, 96).data);
  });
  assert.deepEqual(pixels.slice(0, 4), [35, 152, 137, 255]);
  assert.deepEqual(
    pixels.slice(4 * (48 * 96 + 48), 4 * (48 * 96 + 49)),
    [252, 222, 169, 255],
  );
  return [
    file.name,
    image.slice(24, 120),
    Buffer.from(pixels).toString("base64").slice(0, 100),
  ];
}

export const seesPhoto = (page) =>
  page.evaluate(() => {
    const canvas = document.querySelector(
      '.cobalt-sync-rail [aria-label="Maya Chen"] canvas',
    );
    return canvas?.width === 96 && canvas.height === 96;
  });

export async function removePhoto(a, b, third, until) {
  await until("new participant received the encrypted profile thumbnail", () =>
    seesPhoto(third),
  );
  await a.evaluate(() => {
    app.setting.open();
  });
  await a.waitForTimeout(350);
  await a.evaluate(() => {
    app.setting.openTabById("cobalt-sync");
  });
  await a.waitForTimeout(650);
  const settings =
    a
      .context()
      .pages()
      .find((p) => p !== a) || a;
  await settings
    .locator(controls)
    .getByRole("button", { name: "Use initials" })
    .click();
  await a.evaluate(() => {
    app.setting.close();
  });
  await until("both collaborators return to initials after removal", async () =>
    (
      await Promise.all(
        [b, third].map((page) =>
          page.evaluate(
            () =>
              document.querySelector('.cobalt-sync-rail [aria-label="Maya Chen"]')
                ?.textContent === "MC",
          ),
        ),
      )
    ).every(Boolean),
  );
}

const $ = (selector) => document.querySelector(selector);
const examples = {
  live: ["Bring coffee and the film camera.", "Up to date"],
  offline: [
    "Bring coffee, the camera and a spare roll of film.",
    "Offline · Saved on this device",
  ],
  conflict: [
    "Bring tea and the film camera.",
    "Lake James (conflict 1a2b3c4d)",
  ],
};
for (const button of document.querySelectorAll("#options button")) {
  button.onclick = () => {
    const key = button.dataset.scene;
    for (const other of button.parentElement.children)
      other.setAttribute("aria-pressed", String(button === other));
    $(".stage").dataset.mode = key;
    $("#change").textContent = examples[key][0];
    $("#status").textContent = examples[key][1];
    const page = $(".note");
    page.classList.remove("reveal");
    void page.offsetWidth;
    page.classList.add("reveal");
  };
}

// Isolated illustration, never a vault key or a real protocol message.
async function demo() {
  const field = $("#sample");
  try {
    const key = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    );
    let tick = 0;
    async function refresh() {
      const n = ++tick;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = new TextEncoder().encode(field.value);
      const bytes = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        key,
        data,
      );
      if (n === tick)
        $("#cipher").textContent = btoa(
          String.fromCharCode(...iv, ...new Uint8Array(bytes)),
        );
    }
    field.oninput = () => refresh().catch(unavailable);
    await refresh();
  } catch {
    unavailable();
  }
  function unavailable() {
    field.readOnly = true;
    $("#cipher").textContent = "Demo unavailable";
    $("#hint").textContent =
      "Open this page over HTTPS in a browser with Web Crypto to try the demo.";
  }
}
demo();
const dialog = $("dialog");
$("#open").onclick = () => {
  $("#copy").textContent = "Copy commands";
  dialog.showModal();
};
dialog.onclick = (event) => {
  const b = dialog.getBoundingClientRect();
  if (
    event.target === dialog &&
    (event.clientX < b.left ||
      event.clientX > b.right ||
      event.clientY < b.top ||
      event.clientY > b.bottom)
  )
    dialog.close();
};
$("#copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("#cmd").textContent);
    $("#copy").textContent = "Copied";
  } catch {
    const selection = getSelection();
    selection.selectAllChildren($("#cmd"));
    $("#copy").textContent = "Selected · Use your device’s copy command";
  }
};

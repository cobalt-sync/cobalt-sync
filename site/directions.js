(() => {
  const param = new URLSearchParams(location.search).get("look");
  const look = ["orbit", "lake"].includes(param) ? param : "paper";
  document.body.classList.remove("paper");
  document.body.classList.add(look);
  const icon = look === "paper" ? "cobalt.svg" : look + ".svg";
  document.querySelectorAll(".brand img").forEach((img) => (img.src = icon));
  document.querySelector("link[rel=icon]").href = icon;
  if (look === "lake") {
    document.querySelector("#title").innerHTML =
      "Write offline. <em>Sync later.</em>";
    document.querySelector(".intro p").textContent =
      "Keep editing your Obsidian vault without a connection. Your changes sync automatically when you’re back online.";
    return;
  }
  const orbit = look === "orbit";
  if (orbit) {
    document.querySelector("#title").innerHTML =
      "Even your server<br>can’t read <em>your notes.</em>";
    document.querySelector(".intro p").textContent =
      "Sync your Obsidian vault through your own server. Your devices keep the encryption keys.";
  }
  const scene = document.createElement("div");
  scene.className = "alternate";
  scene.setAttribute("aria-hidden", "true");
  document.querySelector(".hero").append(scene);
  if (orbit) {
    scene.innerHTML = '<div class="core"><svg><use href="#lock"/></svg></div>';
    for (let n = 0; n < 13; n++) {
      const ring = document.createElement("div");
      ring.className = "ring";
      ring.style.setProperty("--i", n);
      ring.innerHTML = "<i></i>";
      scene.append(ring);
    }
  } else {
    scene.innerHTML =
      '<div class="paperstack"><div class="slip back"></div><div class="slip middle"></div><div class="slip front"><div class="date">SATURDAY &nbsp; / &nbsp; FIELD NOTES</div><strong>On the lake</strong><div class="sheetpic"></div><div class="hand">Meet at the <span class="coauthor">south dock.</span></div><div class="task"><svg><use href="#check"/></svg> Pack the film camera</div></div><div class="ticket"><svg><use href="#lock"/></svg> Synced</div></div>';
  }
  const control = document.querySelector("#motion");
  const pref = matchMedia("(prefers-reduced-motion: reduce)");
  const setMotion = (paused) => {
    document.body.classList.toggle("still", paused);
    control.setAttribute(
      "aria-label",
      paused ? "Play animation" : "Pause animation",
    );
    control.title = control.getAttribute("aria-label");
  };
  control.onclick = () => setMotion(!document.body.classList.contains("still"));
  pref.onchange = () => setMotion(pref.matches);
  pref.onchange();
  new IntersectionObserver(([entry]) =>
    scene.classList.toggle("offscreen", !entry.isIntersecting),
  ).observe(scene);
})();

(() => {
  const scene = document.createElement("div");
  scene.className = "alternate";
  scene.setAttribute("aria-hidden", "true");
  document.querySelector(".hero").append(scene);
  scene.innerHTML =
    '<div class="paperstack"><div class="slip back"></div><div class="slip middle"></div><div class="slip front"><div class="date">SATURDAY &nbsp; / &nbsp; FIELD NOTES</div><strong>On the lake</strong><div class="sheetpic"></div><div class="hand">Meet at the <span class="coauthor">south dock.</span></div><div class="task"><svg><use href="#check"/></svg> Pack the film camera</div></div><div class="ticket"><svg><use href="#lock"/></svg> Synced</div></div>';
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

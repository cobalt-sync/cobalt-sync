// A second, independent Obsidian plugin. It knows nothing about the sync protocol.
const { Plugin } = require("obsidian");
module.exports = class FieldStudy extends Plugin {
  // Exercise public Obsidian writer APIs without accessing Cobalt Sync or its data.
  async recordVisit(side) {
    const vault = this.app.vault;
    const note = vault.getFileByPath("Coastal survey.md");
    const canvas = vault.getFileByPath("Coastal survey.canvas");
    if (side === "east") {
      await this.app.fileManager.processFrontMatter(note, (props) => {
        props.crew = "East";
      });
    } else {
      await vault.process(note, (body) => body.replace("[ ]", "[x]"));
    }
    await vault.process(canvas, (raw) => {
      const graph = JSON.parse(raw);
      graph.nodes[0].x = side === "east" ? 160 : -160;
      graph.nodes[1].text = "Station " + side;
      return JSON.stringify(graph);
    });
    await this.saveData({ station: "PRIVATE-SURVEY-LOCAL-" + side });
  }

  onload() {
    this.addCommand({
      id: "insert-study",
      name: "Insert a coastal study",
      editorCallback: async (editor) => {
        const canvas = document.createElement("canvas");
        canvas.width = 840;
        canvas.height = 264;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#f7e6ce";
        ctx.fillRect(0, 0, 840, 264);
        ctx.fillStyle = "#e69666";
        ctx.beginPath();
        ctx.arc(566, 111, 59, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#78a3a7";
        ctx.fillRect(0, 139, 840, 125);
        for (const [shade, points] of [
          [
            "#718f83",
            [
              [0, 57],
              [129, 57],
              [186, 92],
              [264, 109],
              [353, 158],
              [0, 170],
            ],
          ],
          [
            "#385c5a",
            [
              [0, 113],
              [92, 137],
              [166, 151],
              [204, 192],
              [0, 224],
            ],
          ],
          [
            "#193d42",
            [
              [840, 123],
              [790, 125],
              [735, 154],
              [701, 201],
              [564, 230],
              [464, 264],
              [840, 264],
            ],
          ],
        ]) {
          ctx.fillStyle = shade;
          ctx.beginPath();
          for (const xy of points) ctx.lineTo(...xy);
          ctx.closePath();
          ctx.fill();
        }
        for (let n = 0; n < 31; n++) {
          ctx.fillStyle = n % 3 === 0 ? "#e9c395" : "#cee1d5";
          ctx.fillRect(
            253 + ((n * 119) % 392),
            160 + ((n * 11) % 85),
            14 + ((n * 7) % 39),
            2,
          );
        }
        const blob = await new Promise((ok) => canvas.toBlob(ok, "image/png"));
        const name = "Media/Coast study.png";
        if (this.app.vault.getFileByPath(name)) return;
        // A realistic race. Text can arrive before an exporter finishes writing its image.
        editor.replaceRange("![[Media/Coast study.png|420]]\n\n", {
          line: 6,
          ch: 0,
        });
        await new Promise((ok) => window.setTimeout(ok, 550));
        await this.app.vault.createBinary(name, await blob.arrayBuffer());
      },
    });
  }
};

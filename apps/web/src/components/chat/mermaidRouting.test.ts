import {
  orthogonalMermaidRelations,
  withOrthogonalFlowchart,
} from "@t3tools/shared/mermaidRouting";
import flowchart from "pele/diagrams/flowchart";
import { register, render } from "pele/lazy";
import { describe, expect, it } from "vite-plus/test";

register(withOrthogonalFlowchart(flowchart));

describe("Mermaid relation routing", () => {
  it.each(["TD", "LR"])(
    "uses only straight or orthogonal segments in %s flowcharts",
    (direction) => {
      const source = `---
config:
  flowchart:
    curve: basis
---
flowchart ${direction}
  A{环境身份和会话匹配吗？} e1@-->|是| B[打开远端项目]
  A -->|否| C[显示失败阶段]
  subgraph checks[复查]
    B --> D[订阅会话]
    D --> B
    D --> D
  end
  C --> D
  e1@{ curve: basis }
`;
      const { svg } = render(source, { autoDirection: false });
      expect(svg).toContain("环境身份和会话匹配吗？");
      const paths = [
        ...orthogonalMermaidRelations(svg).matchAll(
          /<g class="pele-edge[^"]*"[^>]*><path d="([^"]+)"/g,
        ),
      ].map(([, path]) => path);
      expect(paths).toHaveLength(6);
      for (const path of paths) expect(path).toMatch(/^M[-\d.,]+(?:[HV][-\d.]+)+$/);
    },
  );

  it("changes the relation stem without touching arrowheads, node outlines or plots", () => {
    const svg =
      '<g class="pele-edge"><path d="M0,0L10,0Q15,0 15,5L15,10"/><path d="M0,0L2,2Z"/></g>' +
      '<path d="M5,5C6,6 7,8 2,2"/>';
    expect(orthogonalMermaidRelations(svg)).toEqual(
      '<g class="pele-edge"><path d="M0,0H10H15V5V10"/><path d="M0,0L2,2Z"/></g>' +
        '<path d="M5,5C6,6 7,8 2,2"/>',
    );
  });
});

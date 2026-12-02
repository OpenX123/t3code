type FlowModel = { readonly edges: readonly { interpolate?: string }[] };
type Config = Record<string, unknown>;
type Svg = { readonly svg: string };

export function withOrthogonalFlowchart<
  Kind extends string,
  Model extends FlowModel,
  C extends Config,
  Rest extends unknown[],
  Options,
  R extends Svg,
>(
  renderer: {
    readonly parse: (source: string, config: C, ...rest: Rest) => Model;
    readonly render: (model: Model, config: C, options: Options) => R;
  } & {
    readonly type: Kind;
    readonly section?: string;
    readonly keepComments?: boolean;
    readonly math?: boolean;
  },
): typeof renderer {
  return {
    ...renderer,
    parse(source, config, ...rest) {
      const model = renderer.parse(source, config, ...rest);
      for (const edge of model.edges) edge.interpolate = "step";
      return model;
    },
    render(model, config, options) {
      const section = config.flowchart;
      const flowchart = typeof section === "object" && section !== null ? section : {};
      return renderer.render(
        model,
        { ...config, flowchart: { ...flowchart, curve: "step" } },
        options,
      );
    },
  };
}

const relationPaths = /(<g class="pele-edge(?: [^"]*)?"[^>]*><path d=")([^"]+)(")/g;
const command = /([MLCQHV])([^MLCQHV]*)/g;

function orthogonalPath(path: string): string {
  let result = "";
  let x = 0;
  let y = 0;
  const lineTo = (nextX: number, nextY: number) => {
    if (x !== nextX) result += `H${nextX}`;
    if (y !== nextY) result += `V${nextY}`;
    x = nextX;
    y = nextY;
  };
  const commands = Array.from(path.matchAll(command));
  if (commands.map(([value]) => value).join("") !== path) return path;

  for (const [, kind, data] of commands) {
    const points = data!.trim().split(/[ ,]+/).map(Number);
    if (!points.every(Number.isFinite)) return path;
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = points;
    switch (kind) {
      case "M":
        result += `M${a},${b}`;
        x = a;
        y = b;
        break;
      case "L":
        lineTo(a, b);
        break;
      case "H":
        lineTo(a, y);
        break;
      case "V":
        lineTo(x, a);
        break;
      case "Q":
        lineTo(a, b);
        lineTo(c, d);
        break;
      case "C":
        // 用原曲线两端的切向决定折线的进入方向，保留回边和自环。
        if (Math.abs(a - x) >= Math.abs(b - y)) {
          const bend = (a + c) / 2;
          lineTo(bend, y);
          lineTo(bend, f);
        } else {
          const bend = (b + d) / 2;
          lineTo(x, bend);
          lineTo(e, bend);
        }
        lineTo(e, f);
        break;
    }
  }
  return result;
}

export function orthogonalMermaidRelations(svg: string): string {
  return svg.replace(
    relationPaths,
    (_match, prefix: string, path: string, suffix: string) =>
      prefix + orthogonalPath(path) + suffix,
  );
}

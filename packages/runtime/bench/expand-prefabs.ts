// プレハブの展開（ADR 0076）の重さを測る。
//   pnpm bench:prefab
// 3 段の入れ子（盤 → 列 → 駒）のプレハブを作り、盤のインスタンスを N 個置く。
// 駒は、いちばん上の Entity と子が 3 つ（子の一つは、いちばん上を指す参照を持つ）。
// 列は駒を 4 つ、盤は列を 4 つ持つので、インスタンス 1 個が 69 個の Entity になる。
// rich で始まる値は、インスタンスごとに上書き・足した Entity があり、プレハブが System を持つ形のもの。
// variant で始まる値は、3 段のバリアントのインスタンスを置いたもの（plain は、比べるための、ふつうのプレハブ）。
import { FIELD_TYPE } from "@tukurium/eks";
import {
  BUILTIN,
  emptyProject,
  expandPrefabs,
  PrefabExpansionCache,
  ProjectDoc,
} from "@tukurium/repo-model";
import { buildWorld } from "@tukurium/runtime";

const OUT = "out_main";

function project(n: number) {
  const doc = new ProjectDoc();
  doc.load(emptyProject("bench"));
  const link = doc.addKokoState("Link");
  doc.updateKokoState({
    id: link,
    name: "Link",
    fields: [{ id: "to", name: "to", type: FIELD_TYPE.entity, default: undefined }],
  });
  const piece = doc.addPrefab("駒");
  const pieceRoot = doc.prefab(piece)?.root ?? "";
  doc.addState(pieceRoot, BUILTIN.Mesh, { shape: "cylinder" });
  let leaf = "";
  for (let i = 0; i < 3; i++)
    leaf = doc.addPrefabEntity({
      prefab: piece,
      name: `部品${i}`,
      states: {
        [BUILTIN.Transform]: { position: [0, i * 0.2, 0] },
        [BUILTIN.Mesh]: { shape: "box" },
        ...(i === 0 ? { [link]: { to: pieceRoot } } : {}),
      },
    });
  const row = doc.addPrefab("列");
  for (let i = 0; i < 4; i++)
    doc.addPrefabEntity({
      prefab: row,
      name: `駒${i}`,
      instanceOf: { prefab: piece },
      states: { [BUILTIN.Transform]: { position: [i, 0, 0] } },
    });
  const board = doc.addPrefab("盤");
  for (let i = 0; i < 4; i++)
    doc.addPrefabEntity({
      prefab: board,
      name: `列${i}`,
      instanceOf: { prefab: row },
      states: { [BUILTIN.Transform]: { position: [0, 0, i] } },
    });
  for (let i = 0; i < n; i++)
    doc.addInstance({
      output: OUT,
      prefab: board,
      position: [(i % 10) * 5, 0, Math.floor(i / 10) * 5],
    });
  return { doc, leaf };
}

const time = (fn: () => void, times = 20): string => {
  fn(); // 準備運動
  const t0 = performance.now();
  for (let i = 0; i < times; i++) fn();
  return ((performance.now() - t0) / times).toFixed(2);
};

for (const n of [1, 10, 100, 300]) {
  const { doc, leaf } = project(n);
  const snap = doc.snapshot();
  const entities = expandPrefabs(snap).entities.length;
  const cache = new PrefabExpansionCache();
  expandPrefabs(snap, { cache });
  // 駒の中を変えた制作データ（駒・列・盤を作り直すことになる）
  doc.setField(leaf, BUILTIN.Transform, "position", [0, 9, 0]);
  const changed = doc.snapshot();
  // インスタンスを一つ動かした制作データ（そのインスタンスだけを展開し直すことになる）
  const moved = structuredClone(snap);
  const first = moved.entities[0]?.states[BUILTIN.Transform];
  if (first) first.position = [1, 2, 3];
  // 上書き・親の付け替え・足した Entity・プレハブの System のある形。
  // インスタンスごとに、値を一つ変え、Entity を一つ足す。二つに一つは、中の Entity の親を付け替える
  const rich = structuredClone(snap);
  const head = rich.entities[0]?.id ?? "";
  const inner = expandPrefabs(snap)
    .entities.filter((e) => e.id.startsWith(`${head}/`))
    .map((e) => e.id.slice(head.length + 1));
  const deep = inner.filter((rel) => rel.split("/").length === 3);
  for (const p of rich.prefabs ?? []) p.systems = [{ id: `sys_${p.name}`, enabled: true }];
  for (const [i, e] of [...rich.entities].entries()) {
    e.prefabOverrides = {
      [deep[0] ?? ""]: { states: { [BUILTIN.Transform]: { position: [0, 9, 0] } } },
      ...(i % 2 ? { [deep[1] ?? ""]: { parent: `${e.id}/${inner[0]}` } } : {}),
    };
    rich.entities.push({
      id: `added${i}`,
      output: OUT,
      parent: `${e.id}/${deep[2]}`,
      name: `足した${i}`,
      order: 0,
      states: { [BUILTIN.Transform]: { position: [0, 1, 0] } },
    });
  }
  const richMoved = structuredClone(rich);
  const richFirst = richMoved.entities[0]?.states[BUILTIN.Transform];
  if (richFirst) richFirst.position = [1, 2, 3];
  const richCache = new PrefabExpansionCache();
  expandPrefabs(rich, { cache: richCache });
  let flip = false;
  console.log({
    instances: n,
    entities,
    // 制作データを取り出す（展開の前に、いつも要る）
    snapshotMs: time(() => void doc.snapshot()),
    // 何も取っておかずに展開する
    expandColdMs: time(() => void expandPrefabs(snap)),
    // 取っておいたものを使って展開する（プレハブもインスタンスも変わっていない）
    expandCachedMs: time(() => void expandPrefabs(snap, { cache })),
    // インスタンスを一つ動かすたびに展開する
    expandAfterMoveMs: time(() => {
      flip = !flip;
      expandPrefabs(flip ? moved : snap, { cache });
    }),
    // いちばん内側のプレハブを変えるたびに展開する
    expandAfterEditMs: time(() => {
      flip = !flip;
      expandPrefabs(flip ? changed : snap, { cache });
    }),
    // 上書き・足した Entity のある形：初めの展開・何も変わっていない・インスタンスを一つ動かす
    richColdMs: time(() => void expandPrefabs(rich)),
    richCachedMs: time(() => void expandPrefabs(rich, { cache: richCache })),
    richAfterMoveMs: time(() => {
      flip = !flip;
      expandPrefabs(flip ? richMoved : rich, { cache: richCache });
    }),
    // 展開して、表示用の World を組み立てる
    buildWorldMs: time(() => void buildWorld(snap, OUT, undefined, { cache }), 5),
  });
}

// バリアント（ADR 0085）：3 段のバリアント（駒 → 固い駒 → 赤い駒）のインスタンスを N 個置く。
// 固い駒は、駒の中の値を一つ上書きする。赤い駒は、さらに一つ上書きし、子を一つ足す（Entity 5 個）。
// plain は、同じ数の駒（Entity 4 個）を置いたもの。
function variantProject(n: number, variant: boolean) {
  const doc = new ProjectDoc();
  doc.load(emptyProject("bench"));
  const piece = doc.addPrefab("駒");
  const pieceRoot = doc.prefab(piece)?.root ?? "";
  doc.addState(pieceRoot, BUILTIN.Mesh, { shape: "cylinder" });
  const parts: string[] = [];
  for (let i = 0; i < 3; i++)
    parts.push(
      doc.addPrefabEntity({
        prefab: piece,
        name: `部品${i}`,
        states: {
          [BUILTIN.Transform]: { position: [0, i * 0.2, 0] },
          [BUILTIN.Mesh]: { shape: "box" },
        },
      }),
    );
  const makeVariant = (name: string, base: string, part: string) => {
    const id = doc.addPrefab(name);
    const def = doc.prefab(id);
    if (!def) throw new Error("プレハブがありません");
    doc.restorePrefab(def, [
      {
        id: def.root,
        prefab: id,
        name,
        parent: null,
        order: 0,
        states: {},
        instanceOf: { prefab: base },
        prefabOverrides: { [part]: { states: { [BUILTIN.Mesh]: { shape: "sphere" } } } },
      },
    ]);
    return id;
  };
  const hard = makeVariant("固い駒", piece, parts[0] ?? "");
  const red = makeVariant("赤い駒", hard, parts[1] ?? "");
  doc.addPrefabEntity({
    prefab: red,
    name: "飾り",
    states: { [BUILTIN.Transform]: { position: [0, 1, 0] } },
  });
  for (let i = 0; i < n; i++)
    doc.addInstance({
      output: OUT,
      prefab: variant ? red : piece,
      position: [(i % 10) * 5, 0, Math.floor(i / 10) * 5],
    });
  return { doc, leaf: parts[2] ?? "" };
}

for (const n of [100, 1000]) {
  const row: Record<string, number | string> = { variantInstances: n };
  for (const variant of [false, true]) {
    const { doc, leaf } = variantProject(n, variant);
    const snap = doc.snapshot();
    const cache = new PrefabExpansionCache();
    expandPrefabs(snap, { cache });
    // いちばん元のプレハブ（駒）の中を変えた制作データ（駒・固い駒・赤い駒を作り直すことになる）
    doc.setField(leaf, BUILTIN.Transform, "position", [0, 9, 0]);
    const changed = doc.snapshot();
    let flip = false;
    const key = variant ? "variant" : "plain";
    row[`${key}Entities`] = expandPrefabs(snap).entities.length;
    row[`${key}ColdMs`] = time(() => void expandPrefabs(snap));
    row[`${key}CachedMs`] = time(() => void expandPrefabs(snap, { cache }));
    row[`${key}AfterEditMs`] = time(() => {
      flip = !flip;
      expandPrefabs(flip ? changed : snap, { cache });
    });
  }
  console.log(row);
}

// 実行中に作る（ADR 0082）：1 フレームに、駒（Entity 4 個）のインスタンスを 100 個作り、次のフレームで消す。
// ひな形を取っておくので、作るたびには展開し直さない。
async function measureSpawn() {
  const { Simulation } = await import("@tukurium/runtime");
  const doc = new ProjectDoc();
  doc.load(emptyProject("bench"));
  const tag = doc.addKokoState("Spawner");
  const piece = doc.addPrefab("Piece");
  const pieceRoot = doc.prefab(piece)?.root ?? "";
  doc.addState(pieceRoot, BUILTIN.Mesh, { shape: "cylinder" });
  for (let i = 0; i < 3; i++)
    doc.addPrefabEntity({
      prefab: piece,
      name: `部品${i}`,
      states: {
        [BUILTIN.Transform]: { position: [0, i * 0.2, 0] },
        [BUILTIN.Mesh]: { shape: "box" },
      },
    });
  const out = doc.addOutput("main", "item");
  doc.addEntity({ output: out, name: "作る物", states: { [tag]: {} } });
  const code = (spawn: boolean) => `import Piece from "/Piece.prefab";
import Spawner from "/Spawner.koko";
let made = [];
export default system({
  query: { with: [Spawner] },
  onUpdate(e) {
    for (const b of made) Prefab.destroy(b);
    made = [];
    ${spawn ? "for (let i = 0; i < 100; i++) { const b = Prefab.spawn(Piece); if (b) made.push(b); }" : ""}
  },
});
`;
  const result: Record<string, string> = {};
  for (const [name, spawn] of [
    ["何も作らない", false],
    ["100 個作って、次のフレームで消す", true],
  ] as const) {
    const d = new ProjectDoc();
    d.load(doc.snapshot());
    const sysId = d.addSystem("Spawn", code(spawn));
    const o = d.output(out);
    if (!o) throw new Error("アウトプットがありません");
    d.updateOutput({ ...o, systems: [{ id: sysId, enabled: true }] });
    const sim = await Simulation.create(d.snapshot(), out, { onLog: () => {}, timeLimitMs: 1000 });
    for (let i = 0; i < 10; i++) sim.step(1 / 60);
    const failed = sim.systemStatus().filter((s) => s.error);
    if (failed.length > 0) throw new Error(`System が止まりました: ${failed[0]?.error}`);
    const t0 = performance.now();
    for (let i = 0; i < 60; i++) sim.step(1 / 60);
    result[name] = `${((performance.now() - t0) / 60).toFixed(2)} ms`;
    sim.dispose();
  }
  console.log({ spawnPerStep: result });
}
await measureSpawn();

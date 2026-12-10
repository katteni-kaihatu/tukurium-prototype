import type { FieldSchemas, ValueSchema } from "@tukurium/eks";
import { BUILTIN, gunAndTargetSample } from "@tukurium/repo-model";
import { afterEach, describe, expect, it } from "vitest";
import { Simulation } from "./simulation";

/**
 * バリアント（ADR 0085）を、実行中に作る（`Prefab.spawn`）。
 * 上書きした値で作られ、元のプレハブの System も動き、作ったものはバリアントのインスタンスとして記録される。
 */
let sim: Simulation | undefined;
afterEach(() => {
  sim?.dispose();
  sim = undefined;
});

const transform = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
const undef: ValueSchema = { kind: "undefined" };
const instance = (prefab: string): ValueSchema => ({
  kind: "union",
  options: [{ kind: "ref", target: "entity", prefab }, undef],
});

/**
 * Bullet（いちばん上と、子「先」が Target を持つ。System を一つ持つ）と、そのバリアントの Hard
 * （いちばん上の hp を 300 に上書きし、大きさを変え、子「飾り」を足す）。
 * Holder は、Bullet と Hard のインスタンス型のフィールドを持つ。
 */
async function run(body: string, steps = 3) {
  const snap = gunAndTargetSample();
  snap.prefabs = [
    {
      id: "pf_bullet",
      name: "Bullet",
      root: "pf_bullet_r",
      systems: [{ id: "sys_b", enabled: true }],
      keep: [],
    },
    { id: "pf_hard", name: "Hard", root: "pf_hard_r", systems: [], keep: [] },
  ];
  snap.prefabEntities = [
    {
      id: "pf_bullet_r",
      name: "弾",
      prefab: "pf_bullet",
      parent: null,
      order: 0,
      states: { [BUILTIN.Transform]: transform, ks_target: { f_hp: 5, f_maxHp: 9 } },
    },
    {
      id: "tip",
      name: "先",
      prefab: "pf_bullet",
      parent: "pf_bullet_r",
      order: 0,
      states: { [BUILTIN.Transform]: transform, ks_target: { f_hp: 1, f_maxHp: 1 } },
    },
    {
      id: "pf_hard_r",
      name: "固い弾",
      prefab: "pf_hard",
      parent: null,
      order: 0,
      states: { [BUILTIN.Transform]: { scale: [3, 3, 3] } },
      instanceOf: { prefab: "pf_bullet" },
      prefabOverrides: {
        "": { states: { ks_target: { f_hp: 300 } } },
        tip: { states: { ks_target: { f_hp: 30 } } },
      },
    },
    {
      id: "deco",
      name: "飾り",
      prefab: "pf_hard",
      parent: "pf_hard_r/tip",
      order: 0,
      states: { [BUILTIN.Transform]: transform },
    },
  ];
  snap.kokostates.push({
    id: "ks_holder",
    name: "Holder",
    fields: [
      {
        id: "f_bullet",
        name: "bullet",
        type: "InstanceOf<Bullet> | undefined",
        default: undefined,
      },
      { id: "f_hard", name: "hard", type: "InstanceOf<Hard> | undefined", default: undefined },
    ],
    prefabImports: [
      { prefab: "pf_bullet", name: "Bullet" },
      { prefab: "pf_hard", name: "Hard" },
    ],
  });
  snap.entities.push({
    id: "ent_holder",
    name: "持つ物",
    parent: null,
    output: "out_range",
    order: 99,
    states: { ks_holder: {} },
  });
  snap.systems.push(
    {
      id: "sys_t",
      name: "T",
      code: [
        'import Bullet from "/Bullet.prefab";',
        'import Hard from "/Hard.prefab";',
        'import Holder from "/Holder.koko";',
        "let done = false;",
        "export default system({",
        "  query: { with: [Holder] },",
        `  onUpdate(e) {\nif (done) return;\ndone = true;\nconst h = e.get(Holder);\n${body}\n  },`,
        "});",
      ].join("\n"),
    },
    {
      // 元のプレハブの System：インスタンスがある間だけ動く
      id: "sys_b",
      name: "B",
      code: [
        'import Target from "/Target.koko";',
        "let said = false;",
        "export default system({",
        "  query: { with: [Target] },",
        "  onUpdate() {\nif (said) return;\nsaid = true;\nlog('元の System');\n  },",
        "});",
      ].join("\n"),
    },
  );
  const out = snap.outputs.find((o) => o.id === "out_range");
  if (!out) throw new Error("out_range がありません");
  out.systems = [{ id: "sys_t", enabled: true }];
  const schemas: FieldSchemas = {
    ks_holder: { f_bullet: instance("pf_bullet"), f_hard: instance("pf_hard") },
  };
  const logs: string[] = [];
  sim = await Simulation.create(snap, "out_range", {
    realm: "repo1",
    schemas,
    onLog: (l) => {
      if (l.level === "log") logs.push(l.message);
    },
    timeLimitMs: 5000,
  });
  for (let i = 0; i < steps; i++) sim.step(1 / 60);
  for (const s of sim.systemStatus()) expect(s.error ?? null).toBe(null);
  const world = sim.world;
  return {
    logs,
    world,
    spawned: world.entityIds().filter((id) => id.startsWith("rt:")),
    holder: world.get("ent_holder", "ks_holder") ?? {},
  };
}

describe("バリアントを Prefab.spawn で作る", () => {
  it("上書きした値・バリアントの Transform・足した子で作られる", async () => {
    const r = await run("log(String(Prefab.spawn(Hard)));");
    const root = r.logs[0] ?? "";
    expect(root).toMatch(/^rt:/);
    expect(r.spawned.sort()).toEqual([root, `${root}/deco`, `${root}/tip`].sort());
    expect(r.world.get(root, "ks_target")).toMatchObject({ f_hp: 300, f_maxHp: 9 });
    expect(r.world.get(`${root}/tip`, "ks_target")?.f_hp).toBe(30);
    expect(r.world.get(root, BUILTIN.Transform)?.scale).toEqual([3, 3, 3]);
    expect(r.world.parentOf(`${root}/deco`)).toBe(`${root}/tip`);
    expect(sim?.nameOf(`${root}/deco`)).toBe("飾り");
  });

  it("作ったものがある間、元のプレハブの System も動く", async () => {
    expect((await run("")).logs).toEqual([]);
    sim?.dispose();
    expect((await run("Prefab.spawn(Hard);")).logs).toContain("元の System");
  });

  it("バリアントのインスタンスとして記録され、元の型のフィールドにも入る。元のインスタンスは、バリアントの型に入らない", async () => {
    const hard = await run("const id = Prefab.spawn(Hard); h.bullet = id; h.hard = id;");
    const root = hard.spawned.find((id) => !id.includes("/"));
    expect(root).toBeDefined();
    expect(hard.holder).toMatchObject({ f_bullet: root, f_hard: root });
    sim?.dispose();
    const base = await run("const id = Prefab.spawn(Bullet); h.bullet = id; h.hard = id;");
    const made = base.spawned.find((id) => !id.includes("/"));
    expect(base.holder.f_bullet).toBe(made);
    expect(base.holder.f_hard).toBeUndefined();
  });
});

import { FIELD_TYPE } from "@tukurium/eks";
import { describe, expect, it } from "vitest";
import { BUILTIN } from "./builtins";
import { checkProjectReferences } from "./diagnostics/references";
import {
  expandPrefabForEdit,
  expandPrefabs,
  getPrefabOverride,
  PrefabExpansionCache,
  prefabProblems,
  prefabSourceStates,
  prefabUsers,
  variantBaseOf,
  variantsOf,
} from "./prefab";
import { prefabUsePath } from "./prefabNesting";
import {
  newParamName,
  paramEntityId,
  paramEntityPath,
  prefabParamProblems,
  prefabParamResolver,
} from "./prefabParams";
import { prefabChain, prefabFitsType, prefabInstanceFitsType, prefabTypeInfo } from "./prefabTypes";
import { ProjectDoc } from "./projectDoc";
import { emptyProject } from "./samples";
import type { EntityDef, PrefabEntityDef, PrefabEntityOverride, ProjectSnapshot } from "./schema";

/**
 * バリアント（ADR 0085）：いちばん上の Entity が、元のプレハブのインスタンスになっているプレハブ。
 * 展開では、元のプレハブを、ID の頭が空の入れ子として開く。
 */
const OUT = "out_main";
const T = BUILTIN.Transform;

/** 的のプレハブ：いちばん上（Mesh・大きさ 2）の下に芯（hp 100）、芯の下に先がある。System と「維持」の印を持つ */
function fixture() {
  const doc = new ProjectDoc();
  doc.load(emptyProject("バリアント"));
  const link = doc.addKokoState("Link");
  doc.updateKokoState({
    id: link,
    name: "Link",
    fields: [
      { id: "to", name: "to", type: FIELD_TYPE.entity, default: undefined },
      { id: "hp", name: "hp", type: FIELD_TYPE.number, default: 3 },
    ],
  });
  const tag = doc.addKokoState("Tag");
  doc.updateKokoState({
    id: tag,
    name: "Tag",
    fields: [{ id: "label", name: "label", type: FIELD_TYPE.string, default: "" }],
  });
  const sys = doc.addSystem("TargetSystem", "export default system({});\n");
  const hard = doc.addSystem("HardSystem", "export default system({});\n");
  const target = doc.addPrefab("的");
  const def = doc.prefab(target);
  if (!def) throw new Error("プレハブがありません");
  const root = def.root;
  doc.addState(root, BUILTIN.Mesh, { shape: "box" });
  doc.setField(root, T, "scale", [2, 2, 2]);
  const core = doc.addPrefabEntity({
    prefab: target,
    name: "芯",
    states: { [T]: { position: [0, 1, 0] }, [link]: { to: root, hp: 100 } },
  });
  const tip = doc.addPrefabEntity({ prefab: target, name: "先", parent: core });
  doc.updatePrefab({
    ...def,
    systems: [{ id: sys, enabled: true }],
    keep: [{ entity: core, koko: link, field: "hp" }],
  });
  return { doc, snap: doc.snapshot(), target, root, core, tip, link, tag, sys, hard };
}

/** バリアントを、制作データに直接足す（作る画面は、まだない） */
function addVariant(
  snap: ProjectSnapshot,
  id: string,
  base: string,
  init: Partial<
    Pick<PrefabEntityDef, "states" | "prefabOverrides" | "instanceSystems" | "name">
  > = {},
): string {
  const root = `${id}_root`;
  snap.prefabs = [...(snap.prefabs ?? []), { id, name: id, root, systems: [], keep: [] }];
  snap.prefabEntities = [
    ...(snap.prefabEntities ?? []),
    {
      id: root,
      prefab: id,
      name: init.name ?? id,
      parent: null,
      order: 0,
      states: init.states ?? {},
      instanceOf: { prefab: base },
      ...(init.prefabOverrides ? { prefabOverrides: init.prefabOverrides } : {}),
      ...(init.instanceSystems ? { instanceSystems: init.instanceSystems } : {}),
    },
  ];
  return root;
}

function place(
  snap: ProjectSnapshot,
  id: string,
  prefab: string,
  init: Partial<Pick<EntityDef, "states" | "prefabOverrides">> = {},
): void {
  snap.entities.push({
    id,
    name: id,
    parent: null,
    output: OUT,
    order: snap.entities.length,
    states: init.states ?? { [T]: { position: [5, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } },
    instanceOf: { prefab },
    ...(init.prefabOverrides ? { prefabOverrides: init.prefabOverrides } : {}),
  });
}

const hpOverride = (link: string, hp: number): PrefabEntityOverride => ({
  states: { [link]: { hp } },
});

describe("バリアントの展開", () => {
  it("上書きした値で展開し、元から来た Entity は、元のプレハブの中と同じ ID で並ぶ", () => {
    const { snap, target, core, tip, link, sys } = fixture();
    const top = addVariant(snap, "hard", target, {
      prefabOverrides: { [core]: hpOverride(link, 300) },
    });
    place(snap, "a", "hard");
    const out = expandPrefabs(snap);
    expect(out.entities.map((e) => e.id).sort()).toEqual(["a", `a/${core}`, `a/${tip}`].sort());
    const byId = new Map(out.entities.map((e) => [e.id, e]));
    expect(byId.get(`a/${core}`)?.states[link]).toEqual({ to: "a", hp: 300 });
    expect(byId.get(`a/${core}`)?.parent).toBe("a");
    expect(byId.get(`a/${tip}`)?.parent).toBe(`a/${core}`);
    // いちばん上は、元の KokoState を受け継ぐ。場所・向き・大きさは、置いたインスタンスのもの
    expect(byId.get("a")?.states[BUILTIN.Mesh]?.shape).toBe("box");
    expect(byId.get("a")?.states[T]?.position).toEqual([5, 0, 0]);
    expect(byId.get("a")?.instanceOf).toBeUndefined();
    // 由来：いちばん上はバリアント、元から来た Entity は元のプレハブ
    expect(byId.get("a")?.origin).toEqual({ instance: "a", prefab: "hard", entity: top });
    expect(byId.get(`a/${core}`)?.origin).toEqual({ instance: "a", prefab: target, entity: core });
    // 元の System と「維持」の印も、足し合わされる
    const output = out.outputs.find((o) => o.id === OUT);
    expect(output?.systems).toEqual([{ id: sys, enabled: true }]);
    expect(output?.keep).toEqual([{ entity: `a/${core}`, koko: link, field: "hp" }]);
  });

  it("元を直すとバリアントに届き、上書きした値は残る", () => {
    const { doc, target, root, core, link } = fixture();
    const build = () => {
      const snap = doc.snapshot();
      addVariant(snap, "hard", target, { prefabOverrides: { [core]: hpOverride(link, 300) } });
      place(snap, "a", "hard");
      return new Map(expandPrefabs(snap).entities.map((e) => [e.id, e]));
    };
    doc.setField(root, BUILTIN.Mesh, "shape", "sphere");
    doc.setField(core, link, "hp", 150);
    doc.setField(core, T, "position", [0, 2, 0]);
    const added = doc.addPrefabEntity({ prefab: target, name: "足した" });
    const byId = build();
    expect(byId.get("a")?.states[BUILTIN.Mesh]?.shape).toBe("sphere");
    expect(byId.get(`a/${core}`)?.states[T]?.position).toEqual([0, 2, 0]);
    expect(byId.get(`a/${core}`)?.states[link]?.hp).toBe(300);
    expect(byId.has(`a/${added}`)).toBe(true);
  });

  it("重ねる順は、元 → バリアント → インスタンス。3 段でも同じ", () => {
    const { snap, target, core, link, tag } = fixture();
    addVariant(snap, "hard", target, {
      prefabOverrides: {
        [core]: { states: { [link]: { hp: 300 }, [T]: { position: [1, 1, 1] } } },
        "": { addedStates: { [tag]: { label: "固い" } } },
      },
    });
    const redTop = addVariant(snap, "red", "hard", {
      states: { [BUILTIN.Mesh]: { shape: "cylinder" } },
      prefabOverrides: { [core]: hpOverride(link, 400) },
    });
    snap.prefabEntities?.push({
      id: "deco",
      prefab: "red",
      name: "飾り",
      parent: redTop,
      order: 0,
      states: { [T]: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } },
    });
    place(snap, "a", "red");
    place(snap, "b", "red", { prefabOverrides: { [core]: hpOverride(link, 500) } });
    place(snap, "c", "hard");
    const byId = new Map(expandPrefabs(snap).entities.map((e) => [e.id, e]));
    expect(byId.get(`c/${core}`)?.states[link]?.hp).toBe(300);
    expect(byId.get(`a/${core}`)?.states[link]?.hp).toBe(400);
    expect(byId.get(`b/${core}`)?.states[link]?.hp).toBe(500);
    // 「固い的」の上書きは、「赤い的」が変えていなければ届く
    expect(byId.get(`a/${core}`)?.states[T]?.position).toEqual([1, 1, 1]);
    expect(byId.get("a")?.states[tag]).toEqual({ label: "固い" });
    expect(byId.get("a")?.states[BUILTIN.Mesh]?.shape).toBe("cylinder");
    expect(byId.get("c")?.states[BUILTIN.Mesh]?.shape).toBe("box");
    // バリアントで足した子は、元から来た Entity と同じ並びに入る
    expect(byId.get("a/deco")).toMatchObject({ parent: "a", name: "飾り" });
    expect(byId.get("a/deco")?.origin).toEqual({ instance: "a", prefab: "red", entity: "deco" });
    expect(byId.get("a")?.origin).toEqual({ instance: "a", prefab: "red", entity: redTop });
    expect(byId.has("c/deco")).toBe(false);
  });

  it("いちばん上の Transform は、持たなければ元のもの、持てばバリアントのもの", () => {
    const { snap, target } = fixture();
    addVariant(snap, "plain", target);
    addVariant(snap, "big", target, { states: { [T]: { scale: [3, 3, 3] } } });
    // Transform を持たないインスタンス（Prefab.spawn のひな形と同じ形）
    place(snap, "a", "plain", { states: {} });
    place(snap, "b", "big", { states: {} });
    place(snap, "c", "big");
    const byId = new Map(expandPrefabs(snap).entities.map((e) => [e.id, e]));
    expect(byId.get("a")?.states[T]?.scale).toEqual([2, 2, 2]);
    expect(byId.get("b")?.states[T]?.scale).toEqual([3, 3, 3]);
    expect(byId.get("b")?.states[T]?.position).toEqual([0, 0, 0]);
    // 置いたインスタンスでは、インスタンスのもの
    expect(byId.get("c")?.states[T]?.scale).toEqual([1, 1, 1]);
  });

  it("いちばん上の上書きで親を「いちばん上」にすると、いちばん上に付く。足した子の下へも動かせる", () => {
    const { snap, target, core, tip } = fixture();
    const top = addVariant(snap, "flat", target, { prefabOverrides: { [tip]: { parent: null } } });
    const movedTop = addVariant(snap, "moved", target, {
      prefabOverrides: { [tip]: { parent: "deco" } },
    });
    snap.prefabEntities?.push({
      id: "deco",
      prefab: "moved",
      name: "飾り",
      parent: `${movedTop}/${core}`,
      order: 0,
      states: {},
    });
    place(snap, "a", "flat");
    place(snap, "b", "moved");
    const byId = new Map(expandPrefabs(snap).entities.map((e) => [e.id, e]));
    expect(byId.get(`a/${tip}`)?.parent).toBe("a");
    expect(byId.get("b/deco")?.parent).toBe(`b/${core}`);
    expect(byId.get(`b/${tip}`)?.parent).toBe("b/deco");
    // 開いて直すときも同じ
    const edit = new Map(expandPrefabForEdit(snap, "flat")?.entities.map((e) => [e.id, e]));
    expect(edit.get(`${top}/${tip}`)?.parent).toBe(top);
  });

  it("System は、バリアント → 元 → 子の Entity → いちばん上で足したもの、の順", () => {
    const { snap, target, sys, hard } = fixture();
    const top = addVariant(snap, "hard", target, {
      instanceSystems: [{ id: "sys_top", enabled: true }],
    });
    const def = snap.prefabs?.find((p) => p.id === "hard");
    if (def) def.systems = [{ id: hard, enabled: true }];
    snap.prefabs?.push({
      id: "part",
      name: "部品",
      root: "part_root",
      systems: [{ id: "sys_part", enabled: true }],
      keep: [],
    });
    snap.prefabEntities?.push(
      { id: "part_root", prefab: "part", name: "部品", parent: null, order: 0, states: {} },
      {
        id: "kid",
        prefab: "hard",
        name: "部品",
        parent: top,
        order: 0,
        states: {},
        instanceOf: { prefab: "part" },
      },
    );
    place(snap, "a", "hard");
    expect(
      expandPrefabs(snap)
        .outputs.find((o) => o.id === OUT)
        ?.systems.map((s) => s.id),
    ).toEqual([hard, sys, "sys_part", "sys_top"]);
  });

  it("近道をしたときと、すべてをたどったときで、結果が同じ", () => {
    const { snap, target, core, tip, link } = fixture();
    const top = addVariant(snap, "hard", target, {
      prefabOverrides: { [core]: hpOverride(link, 300), [tip]: { parent: null } },
    });
    snap.prefabEntities?.push({
      id: "deco",
      prefab: "hard",
      name: "飾り",
      parent: `${top}/${core}`,
      order: 0,
      states: {},
    });
    addVariant(snap, "red", "hard", { prefabOverrides: { deco: { name: "赤い飾り" } } });
    place(snap, "a", "red", { prefabOverrides: { [tip]: { parent: "a/deco" } } });
    place(snap, "b", "hard");
    expect(expandPrefabs(snap)).toEqual(expandPrefabs(snap, { thorough: true }));
    expect(expandPrefabForEdit(snap, "red")).toEqual(
      expandPrefabForEdit(snap, "red", { thorough: true }),
    );
    expect(expandPrefabs(snap).entities.find((e) => e.id === "a/deco")?.name).toBe("赤い飾り");
  });

  it("取っておく入れ物：元を直すとバリアントを作り直し、関係ないプレハブでは作り直さない", () => {
    const { snap, target, core, link } = fixture();
    addVariant(snap, "hard", target, { prefabOverrides: { [core]: hpOverride(link, 300) } });
    snap.prefabs?.push({ id: "other", name: "別", root: "other_root", systems: [], keep: [] });
    snap.prefabEntities?.push({
      id: "other_root",
      prefab: "other",
      name: "別",
      parent: null,
      order: 0,
      states: {},
    });
    place(snap, "a", "hard");
    const cache = new PrefabExpansionCache();
    expandPrefabs(snap, { cache });
    const first = cache.builds;
    expandPrefabs(structuredClone(snap), { cache });
    expect(cache.builds).toBe(first);
    const unrelated = structuredClone(snap);
    const other = unrelated.prefabEntities?.find((e) => e.id === "other_root");
    if (other) other.name = "別の名前";
    expandPrefabs(unrelated, { cache });
    expect(cache.builds).toBe(first);
    const changed = structuredClone(snap);
    const inner = changed.prefabEntities?.find((e) => e.id === core);
    if (inner) inner.states[T] = { ...inner.states[T], position: [9, 9, 9] };
    const out = expandPrefabs(changed, { cache });
    // 元と、バリアント
    expect(cache.builds).toBe(first + 2);
    expect(out.entities.find((e) => e.id === `a/${core}`)?.states[T]?.position).toEqual([9, 9, 9]);
  });

  it("開いて直すときは、元から来た Entity が「いちばん上の ID / ルートからの ID」で出る", () => {
    const { snap, target, root, core, tip, link, sys } = fixture();
    const top = addVariant(snap, "hard", target, {
      prefabOverrides: { [core]: hpOverride(link, 300) },
    });
    snap.prefabEntities?.push({
      id: "deco",
      prefab: "hard",
      name: "飾り",
      parent: `${top}/${core}`,
      order: 0,
      states: {},
    });
    const view = expandPrefabForEdit(snap, "hard");
    const byId = new Map(view?.entities.map((e) => [e.id, e]));
    expect([...byId.keys()].sort()).toEqual(
      [top, `${top}/${core}`, `${top}/${tip}`, "deco"].sort(),
    );
    expect(byId.get(top)).toMatchObject({ parent: null, output: "hard" });
    // 元のいちばん上の Transform と KokoState が見える
    expect(byId.get(top)?.states[T]?.scale).toEqual([2, 2, 2]);
    expect(byId.get(top)?.states[BUILTIN.Mesh]?.shape).toBe("box");
    expect(byId.get(top)?.origin).toEqual({ instance: top, prefab: target, entity: root });
    expect(byId.get(`${top}/${core}`)?.states[link]).toEqual({ to: top, hp: 300 });
    expect(byId.get("deco")?.parent).toBe(`${top}/${core}`);
    expect(byId.get("deco")?.origin).toBeUndefined();
    expect(view?.outputs[0]?.systems).toEqual([{ id: sys, enabled: true }]);
    expect(view?.outputs[0]?.keep).toEqual([{ entity: `${top}/${core}`, koko: link, field: "hp" }]);
  });
});

describe("バリアントの上書きを見分ける", () => {
  it("3 段のバリアントのインスタンスで、元の元から来た KokoState の値を変えると、上書きに数える", () => {
    const { snap, target, link, tag } = fixture();
    addVariant(snap, "hard", target, {
      prefabOverrides: { "": { addedStates: { [tag]: { label: "固い" } } } },
    });
    addVariant(snap, "red", "hard");
    place(snap, "a", "red", {
      states: {
        [T]: { position: [5, 0, 0] },
        // 「的」で付けた KokoState と、「固い的」で足した KokoState の値を変えた。Link は、インスタンスで足した
        [BUILTIN.Mesh]: { shape: "sphere" },
        [link]: { hp: 1 },
      },
      prefabOverrides: { "": { addedStates: { [tag]: { label: "赤い" } } } },
    });
    expect(getPrefabOverride(snap, "a")).toEqual({
      states: { [BUILTIN.Mesh]: { shape: "sphere" }, [tag]: { label: "赤い" } },
    });
  });

  it("4 段のバリアントを開いたときも、いちばん上で元の元から来た値を変えると、上書きに数える", () => {
    const { snap, target } = fixture();
    addVariant(snap, "v1", target);
    addVariant(snap, "v2", "v1");
    const top = addVariant(snap, "v3", "v2", {
      states: { [BUILTIN.Mesh]: { shape: "sphere" } },
    });
    expect(getPrefabOverride(snap, top)).toEqual({
      states: { [BUILTIN.Mesh]: { shape: "sphere" } },
    });
  });

  it("バリアントが元から来た Entity に足した KokoState は、インスタンスから見ると、プレハブの値", () => {
    const { snap, target, core, tag } = fixture();
    addVariant(snap, "hard", target, {
      prefabOverrides: { [core]: { addedStates: { [tag]: { label: "固い" } } } },
    });
    place(snap, "a", "hard", {
      prefabOverrides: { [core]: { addedStates: { [tag]: { label: "置いた" } } } },
    });
    expect(getPrefabOverride(snap, `a/${core}`)).toEqual({
      states: { [tag]: { label: "置いた" } },
    });
  });
});

describe("バリアントの問題", () => {
  it("元のプレハブがないと、いちばん上と足した子だけが残り、問題として出る", () => {
    const { snap, target } = fixture();
    const top = addVariant(snap, "hard", target);
    snap.prefabEntities?.push({
      id: "deco",
      prefab: "hard",
      name: "飾り",
      parent: top,
      order: 0,
      states: {},
    });
    place(snap, "a", "hard", { states: {} });
    snap.prefabs = snap.prefabs?.filter((p) => p.id !== target);
    snap.prefabEntities = snap.prefabEntities?.filter((e) => e.prefab !== target);
    const out = expandPrefabs(snap);
    expect(out.entities.map((e) => e.id).sort()).toEqual(["a", "a/deco"]);
    // Transform は、初めの値で補う
    expect(out.entities.find((e) => e.id === "a")?.states[T]).toEqual({
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    });
    const edit = expandPrefabForEdit(snap, "hard");
    expect(edit?.entities.map((e) => e.id).sort()).toEqual([top, "deco"].sort());
    expect(edit?.entities.find((e) => e.id === top)?.states[T]?.scale).toEqual([1, 1, 1]);
    expect(prefabProblems(snap)).toEqual([
      { kind: "missing", owner: { kind: "prefab", id: "hard" }, entity: top, prefab: target },
    ]);
    expect(
      checkProjectReferences(snap)
        .filter((d) => d.code === "missing-prefab")
        .map((d) => d.subject),
    ).toEqual([{ kind: "prefab", id: "hard" }]);
  });

  it("自分を含むバリアントを、問題として出し、展開は止まる", () => {
    const { snap, target, root } = fixture();
    const top = addVariant(snap, "hard", target);
    // 「的」の中に、「固い的」のインスタンスを置いた形（的 → 固い的 → 的）
    snap.prefabEntities?.push({
      id: "loop",
      prefab: target,
      name: "輪",
      parent: root,
      order: 9,
      states: {},
      instanceOf: { prefab: "hard" },
    });
    place(snap, "a", "hard");
    expect(prefabUsePath(snap, target, "hard")).toEqual([target, "hard"]);
    expect(prefabUsePath(snap, "hard", target)).toEqual(["hard", target]);
    const problems = prefabProblems(snap).filter((p) => p.kind === "cycle");
    expect(problems.map((p) => [p.owner.id, p.entity]).sort()).toEqual(
      [
        ["hard", top],
        [target, "loop"],
      ].sort(),
    );
    expect(() => expandPrefabs(snap)).not.toThrow();
    expect(() => expandPrefabForEdit(snap, "hard")).not.toThrow();
    // 元どうしが輪になっている形（v1 → v2 → v1）
    const { snap: other, target: base } = fixture();
    const first = addVariant(other, "v1", base);
    addVariant(other, "v2", "v1");
    const link = other.prefabEntities?.find((e) => e.id === first);
    if (link) link.instanceOf = { prefab: "v2" };
    place(other, "a", "v1");
    expect(prefabProblems(other).filter((p) => p.kind === "cycle")).toHaveLength(2);
    expect(() => expandPrefabs(other)).not.toThrow();
  });

  it("輪を作る置き方を断る：元のプレハブの中に、バリアントのインスタンスは置けない", () => {
    const { doc, target } = fixture();
    const hard = doc.addPrefab("固い的");
    const def = doc.prefab(hard);
    if (!def) throw new Error("プレハブがありません");
    doc.restorePrefab(def, [
      {
        id: def.root,
        prefab: hard,
        name: "固い的",
        parent: null,
        order: 0,
        states: {},
        instanceOf: { prefab: target },
      },
    ]);
    const before = doc.snapshot();
    expect(() =>
      doc.addPrefabEntity({ prefab: target, name: "輪", instanceOf: { prefab: hard } }),
    ).toThrow("自分自身");
    expect(() => doc.addInstance({ ownerPrefab: target, prefab: hard })).toThrow();
    expect(doc.snapshot()).toEqual(before);
    // 関係のないプレハブの中には、置ける
    const box = doc.addPrefab("箱");
    expect(() => doc.addInstance({ ownerPrefab: box, prefab: hard })).not.toThrow();
  });
});

describe("バリアントを作る・開いて直す", () => {
  it("createVariant：元と同じフォルダに、Transform を持たない、いちばん上だけのプレハブを作る", () => {
    const { doc, target, core, link } = fixture();
    const folder = doc.addFolder("部品", null);
    doc.moveResource(target, folder);
    const first = doc.createVariant(target);
    const second = doc.createVariant(target);
    const named = doc.createVariant(target, "固い的");
    expect(doc.prefab(first)?.name).toBe("的のバリアント");
    expect(doc.prefab(second)?.name).toBe("的のバリアント 2");
    expect(doc.prefab(named)?.name).toBe("固い的");
    expect(doc.folderOf(first)).toBe(folder);
    const top = doc.prefab(first)?.root ?? "";
    expect(doc.prefabEntities(first)).toEqual([
      expect.objectContaining({
        id: top,
        name: "的のバリアント",
        parent: null,
        states: {},
        instanceOf: { prefab: target },
      }),
    ]);
    // 同じ場所の名前とは重ねられない
    expect(() => doc.createVariant(target, "固い的")).toThrow();
    expect(() => doc.createVariant("nai")).toThrow();
    // バリアントから、さらにバリアントを作れる
    const red = doc.createVariant(named, "赤い的");
    doc.setField(`${doc.prefab(named)?.root}/${core}`, link, "hp", 300);
    const snap = doc.snapshot();
    place(snap, "a", red);
    expect(expandPrefabs(snap).entities.find((e) => e.id === `a/${core}`)?.states[link]?.hp).toBe(
      300,
    );
  });

  it("開いて直す：元から来たフィールドを変えると、いちばん上の上書きに入り、一つずつ戻せる", () => {
    const { doc, target, core, link } = fixture();
    const hard = doc.createVariant(target, "固い的");
    const top = doc.prefab(hard)?.root ?? "";
    doc.setField(`${top}/${core}`, link, "hp", 300);
    doc.setField(top, BUILTIN.Mesh, "shape", "sphere");
    expect(doc.prefabEntity(top)?.prefabOverrides).toEqual({
      [core]: { states: { [link]: { hp: 300 } } },
      "": { states: { [BUILTIN.Mesh]: { shape: "sphere" } } },
    });
    expect(getPrefabOverride(doc.snapshot(), `${top}/${core}`)).toEqual({
      states: { [link]: { hp: 300 } },
    });
    // 元から来た Entity と KokoState は、消せない
    expect(() => doc.removeEntity(`${top}/${core}`)).toThrow();
    expect(() => doc.removeState(top, BUILTIN.Mesh)).toThrow();
    doc.revertPrefabField(`${top}/${core}`, link, "hp");
    doc.revertPrefabField(top, BUILTIN.Mesh, "shape");
    expect(getPrefabOverride(doc.snapshot(), top)).toBeUndefined();
    expect(getPrefabOverride(doc.snapshot(), `${top}/${core}`)).toBeUndefined();
  });

  it("いちばん上の Transform は、バリアントでは上書きに数え、一つずつ戻せる", () => {
    const { doc, target } = fixture();
    const hard = doc.createVariant(target, "固い的");
    const top = doc.prefab(hard)?.root ?? "";
    const scaleOf = () =>
      expandPrefabForEdit(doc.snapshot(), hard)?.entities.find((e) => e.id === top)?.states[T]
        ?.scale;
    expect(scaleOf()).toEqual([2, 2, 2]);
    doc.setField(top, T, "scale", [3, 3, 3]);
    expect(doc.prefabEntity(top)?.states).toEqual({ [T]: { scale: [3, 3, 3] } });
    expect(scaleOf()).toEqual([3, 3, 3]);
    expect(getPrefabOverride(doc.snapshot(), top)).toEqual({
      states: { [T]: { scale: [3, 3, 3] } },
    });
    // 元と同じ値にすると、上書きではなくなる
    doc.setField(top, T, "scale", [2, 2, 2]);
    expect(getPrefabOverride(doc.snapshot(), top)).toBeUndefined();
    doc.setField(top, T, "scale", [4, 4, 4]);
    doc.revertPrefabField(top, T, "scale");
    expect(getPrefabOverride(doc.snapshot(), top)).toBeUndefined();
    expect(scaleOf()).toEqual([2, 2, 2]);
  });

  it("置いたインスタンス・入れ子のインスタンスの Transform は、今までどおり上書きに数えない", () => {
    const { doc, target } = fixture();
    const hard = doc.createVariant(target, "固い的");
    const placed = doc.addInstance({ output: OUT, prefab: hard });
    doc.setField(placed, T, "scale", [9, 9, 9]);
    expect(getPrefabOverride(doc.snapshot(), placed)).toBeUndefined();
    const box = doc.addPrefab("箱");
    const nested = doc.addInstance({ ownerPrefab: box, prefab: hard });
    doc.setField(nested, T, "scale", [9, 9, 9]);
    expect(getPrefabOverride(doc.snapshot(), nested)).toBeUndefined();
    expect(doc.prefabEntity(nested)?.states[T]?.scale).toEqual([9, 9, 9]);
  });

  it("バリアントを置くと、展開したいちばん上から、向きと大きさを写す", () => {
    const { doc, target } = fixture();
    const plain = doc.createVariant(target, "そのまま");
    const big = doc.createVariant(target, "大きい");
    doc.setField(doc.prefab(big)?.root ?? "", T, "scale", [3, 3, 3]);
    const a = doc.addInstance({ output: OUT, prefab: plain, position: [1, 2, 3] });
    const b = doc.addInstance({ output: OUT, prefab: big });
    expect(doc.entity(a)?.states[T]).toEqual({
      position: [1, 2, 3],
      rotation: [0, 0, 0],
      scale: [2, 2, 2],
    });
    expect(doc.entity(b)?.states[T]?.scale).toEqual([3, 3, 3]);
  });

  it("バリアントのインスタンスのいちばん上：元から来た・バリアントで足した・インスタンスで足した KokoState を見分ける", () => {
    const { doc, target, link, tag } = fixture();
    const hard = doc.createVariant(target, "固い的");
    const top = doc.prefab(hard)?.root ?? "";
    doc.addState(top, tag, { label: "固い" });
    const a = doc.addInstance({ output: OUT, prefab: hard });
    expect(Object.keys(prefabSourceStates(doc.snapshot(), a) ?? {}).sort()).toEqual(
      [T, BUILTIN.Mesh, tag].sort(),
    );
    // 置いただけでは、変えた所はない
    expect(getPrefabOverride(doc.snapshot(), a)).toBeUndefined();
    doc.addState(a, link, { hp: 1 });
    expect(prefabSourceStates(doc.snapshot(), a)?.[link]).toBeUndefined();
    // 元から来た KokoState と、バリアントで足した KokoState は、インスタンスでは外せない
    expect(() => doc.removeState(a, BUILTIN.Mesh)).toThrow();
    expect(() => doc.removeState(a, tag)).toThrow();
    expect(() => doc.removeState(a, link)).not.toThrow();
    doc.setField(a, tag, "label", "置いた");
    expect(getPrefabOverride(doc.snapshot(), a)).toEqual({
      states: { [tag]: { label: "置いた" } },
    });
  });

  it("パラメータ：元から来た Entity は、ルートからの ID で指し、元のパラメータを受け継ぐ", () => {
    const { doc, target, core, link } = fixture();
    const base = doc.prefab(target);
    if (!base) throw new Error("プレハブがありません");
    doc.updatePrefab({
      ...base,
      params: {
        p1: { name: "Hp", entity: core, koko: link, field: "hp", required: true, order: 0 },
      },
    });
    const hard = doc.createVariant(target, "固い的");
    const def = doc.prefab(hard);
    if (!def) throw new Error("プレハブがありません");
    const deco = doc.addPrefabEntity({ prefab: hard, name: "飾り", states: { [link]: {} } });
    const snap = doc.snapshot();
    // 開いたときの ID と、保存する ID の行き来
    expect(paramEntityPath(def, def.root)).toBe("");
    expect(paramEntityPath(def, `${def.root}/${core}`)).toBe(core);
    expect(paramEntityPath(def, deco)).toBe(deco);
    expect(paramEntityId(def, "", snap)).toBe(def.root);
    expect(paramEntityId(def, core, snap)).toBe(`${def.root}/${core}`);
    expect(paramEntityId(def, deco, snap)).toBe(deco);
    expect(paramEntityId(base, core, snap)).toBe(core);
    // 受け継いだパラメータも、バリアントを開いた Entity で引ける
    const defs = new Map(
      doc
        .registry()
        .all()
        .map((k) => [k.id, k]),
    );
    const resolve = prefabParamResolver(snap, defs, hard);
    expect(resolve({ entity: core, koko: link, field: "hp" })).toMatchObject({
      entityId: `${def.root}/${core}`,
      value: 100,
    });
    expect(resolve({ entity: deco, koko: link, field: "hp" })?.entityId).toBe(deco);
    expect(prefabTypeInfo(snap, defs, hard)?.params.map((p) => [p.name, p.owner])).toEqual([
      ["Hp", target],
    ]);
    // 元と同じ名前は、初めの名前に選ばない
    expect(newParamName(def, "Hp", ["Hp"])).toBe("Hp2");
    // バリアントは、必須のパラメータを受け継ぐだけなので、足りないとは見なさない
    expect(prefabParamProblems(snap, defs)).toEqual([]);
  });

  it("「維持」の印：元の印は受け継ぎ、バリアントでも、元から来たフィールドに付けられる", () => {
    const { doc, target, core, link } = fixture();
    const hard = doc.createVariant(target, "固い的");
    const def = doc.prefab(hard);
    if (!def) throw new Error("プレハブがありません");
    // 開いたときは、元の印が「いちばん上の ID / ルートからの ID」で見える（画面は、これを固定で出す）
    expect(expandPrefabForEdit(doc.snapshot(), hard)?.outputs[0]?.keep).toEqual([
      { entity: `${def.root}/${core}`, koko: link, field: "hp" },
    ]);
    doc.updatePrefab({
      ...def,
      keep: [{ entity: `${def.root}/${core}`, koko: link, field: "to" }],
    });
    const a = doc.addInstance({ output: OUT, prefab: hard });
    const keep = expandPrefabs(doc.snapshot()).outputs.find((o) => o.id === OUT)?.keep ?? [];
    expect(keep).toEqual(
      expect.arrayContaining([
        { entity: `${a}/${core}`, koko: link, field: "hp" },
        { entity: `${a}/${core}`, koko: link, field: "to" },
      ]),
    );
  });

  it("元を消すと、バリアントは残り、数えられる", () => {
    const { doc, target } = fixture();
    const hard = doc.createVariant(target, "固い的");
    doc.createVariant(hard, "赤い的");
    expect(variantsOf(doc.snapshot(), target).map((p) => p.name)).toEqual(["固い的"]);
    expect(variantBaseOf(doc.snapshot(), hard)).toBe(target);
    expect(variantBaseOf(doc.snapshot(), target)).toBeUndefined();
    doc.removePrefab(target);
    expect(doc.prefab(hard)).toBeDefined();
    expect(prefabProblems(doc.snapshot()).map((p) => p.kind)).toEqual(["missing"]);
  });
});

describe("インスタンスで変えたことから、バリアントを作る（バリアントとして保存）", () => {
  /** 展開した Entity を、名前で引ける形にする（足した Entity は ID が変わるので、ID では比べない） */
  const shape = (doc: ProjectDoc, strip: (id: string) => string = (id) => id) =>
    Object.fromEntries(
      expandPrefabs(doc.snapshot())
        .entities.filter((e) => e.output === OUT)
        .map((e) => [
          e.name,
          {
            parent: e.parent === null ? null : strip(e.parent),
            states: JSON.parse(
              JSON.stringify(e.states, (_k, v) => (typeof v === "string" ? strip(v) : v)),
            ),
          },
        ]),
    );

  function changed() {
    const f = fixture();
    const { doc, target, core, link, tag, hard } = f;
    const a = doc.addInstance({ output: OUT, prefab: target, position: [5, 0, 0] });
    doc.renameEntity(a, "固い的");
    doc.setField(`${a}/${core}`, link, "hp", 500);
    doc.setField(a, BUILTIN.Mesh, "shape", "sphere");
    doc.addState(a, tag, { label: "固い" });
    const child = doc.addEntity({
      output: OUT,
      name: "飾り",
      parent: `${a}/${core}`,
      states: { [link]: { to: `${a}/${core}`, hp: 1 } },
    });
    doc.setInstanceSystems(a, [{ id: hard, enabled: true }]);
    const out = doc.output(OUT);
    if (!out) throw new Error("アウトプットがありません");
    doc.updateOutput({ ...out, keep: [{ entity: `${a}/${core}`, koko: link, field: "to" }] });
    return { ...f, a, child };
  }

  it("上書き・足した KokoState・足した Entity・System・「維持」がバリアントへ移り、見た目は変わらない", () => {
    const { doc, target, core, link, tag, hard, a, child } = changed();
    const before = shape(doc, (id) => (id === child ? "飾りのID" : id));
    expect(doc.variantNameForInstance(a)).toBe("固い的");
    const plan = doc.saveInstanceAsVariant(a, "固い的");
    const variant = plan.variant;
    if (!variant) throw new Error("バリアントがありません");
    const moved = plan.moved[0]?.to ?? "";
    expect(doc.prefab(variant.id)).toMatchObject({
      name: "固い的",
      root: variant.root,
      systems: [{ id: hard, enabled: true }],
      keep: [{ entity: `${variant.root}/${core}`, koko: link, field: "to" }],
    });
    expect(doc.folderOf(variant.id)).toBe(doc.folderOf(target));
    // 元から来た Entity への上書きは、頭のないキーで、いちばん上の上書きに入る
    const top = doc.prefabEntity(variant.root);
    expect(top).toMatchObject({
      instanceOf: { prefab: target },
      states: { [tag]: { label: "固い" } },
      prefabOverrides: {
        [core]: { states: { [link]: { hp: 500 } } },
        "": { states: { [BUILTIN.Mesh]: { shape: "sphere" } } },
      },
    });
    expect(top?.states[T]).toBeUndefined();
    // 足した Entity は、新しい ID でバリアントの中へ移り、元から来た親を「いちばん上の ID / ルートからの ID」で指す
    expect(doc.prefabEntity(moved)).toMatchObject({
      prefab: variant.id,
      name: "飾り",
      parent: `${variant.root}/${core}`,
      states: { [link]: { to: `${variant.root}/${core}`, hp: 1 } },
    });
    expect(doc.entity(child)).toBeUndefined();
    // インスタンスは、上書きのないバリアントのインスタンスになる。置き方と名前は残る
    const self = doc.entity(a);
    expect(self).toMatchObject({ name: "固い的", instanceOf: { prefab: variant.id } });
    expect(self?.states[T]?.position).toEqual([5, 0, 0]);
    expect(self?.prefabOverrides ?? {}).toEqual({});
    expect(self?.instanceSystems ?? []).toEqual([]);
    expect(getPrefabOverride(doc.snapshot(), a)).toBeUndefined();
    expect(doc.output(OUT)?.keep).toEqual([]);
    expect(prefabProblems(doc.snapshot())).toEqual([]);
    expect(shape(doc, (id) => (id === `${a}/${moved}` ? "飾りのID" : id))).toEqual(before);
    // 元のプレハブは変わらない
    expect(doc.prefabEntities(target).find((e) => e.id === core)?.states[link]?.hp).toBe(100);
  });

  it("名前：重なるなら「<元の名前>のバリアント」。同じ場所の名前とバリアントのいちばん上は断る", () => {
    const { doc, target, core, link } = fixture();
    const a = doc.addInstance({ output: OUT, prefab: target });
    doc.setField(`${a}/${core}`, link, "hp", 500);
    // 名前を変えずに置いたインスタンスは、元と同じ名前
    expect(doc.variantNameForInstance(a)).toBe("的のバリアント");
    const before = doc.snapshot();
    expect(doc.planSaveInstanceAsVariant(a, "的")).toEqual({
      ok: false,
      reason: "同じ場所に「的」という名前があります",
    });
    expect(doc.planSaveInstanceAsVariant(a, " ")).toMatchObject({ ok: false });
    const hard = doc.createVariant(target, "固い的");
    expect(doc.planSaveInstanceAsVariant(doc.prefab(hard)?.root ?? "", "別の的")).toMatchObject({
      ok: false,
    });
    expect(doc.snapshot().entities).toEqual(before.entities);
    // 確認中に作り直しても、同じ ID を使う
    const first = doc.planSaveInstanceAsVariant(a, "強い的");
    if (!first.ok) throw new Error(first.reason);
    const again = doc.planSaveInstanceAsVariant(a, "強い的", { ids: first.plan.ids });
    if (!again.ok) throw new Error(again.reason);
    expect(again.plan.variant).toEqual(first.plan.variant);
    expect(again.plan.after).toEqual(first.plan.after);
  });

  it("プレハブの中のインスタンスからも作れ、効いていない上書きはインスタンスに残る", () => {
    const { doc, target, core, link, tag } = fixture();
    const box = doc.addPrefab("箱");
    const nested = doc.addInstance({ ownerPrefab: box, prefab: target });
    doc.setField(`${nested}/${core}`, link, "hp", 700);
    // プレハブ側にない KokoState への上書き（効いていない）を、制作データに直接足す
    const snap = doc.snapshot();
    const raw = snap.prefabEntities?.find((e) => e.id === nested);
    if (!raw) throw new Error("インスタンスがありません");
    raw.prefabOverrides = {
      ...raw.prefabOverrides,
      [core]: { states: { [link]: { hp: 700 }, [tag]: { label: "古い" } } },
    };
    doc.load(snap);
    const plan = doc.saveInstanceAsVariant(nested, "箱の的");
    const variant = plan.variant;
    if (!variant) throw new Error("バリアントがありません");
    expect(doc.prefabEntity(variant.root)?.prefabOverrides).toEqual({
      [core]: { states: { [link]: { hp: 700 } } },
    });
    expect(doc.prefabEntity(nested)).toMatchObject({
      prefab: box,
      instanceOf: { prefab: variant.id },
      prefabOverrides: { [core]: { states: { [tag]: { label: "古い" } } } },
    });
    const a = doc.addInstance({ output: OUT, prefab: box });
    expect(
      expandPrefabs(doc.snapshot()).entities.find((e) => e.id === `${a}/${nested}/${core}`)?.states[
        link
      ]?.hp,
    ).toBe(700);
  });

  it("置いたバリアントのインスタンスからの「プレハブに適用」：バリアントのいちばん上の上書きへ移る", () => {
    const { doc, target, core, link, tag } = fixture();
    const hard = doc.createVariant(target, "固い的");
    const top = doc.prefab(hard)?.root ?? "";
    doc.setField(`${top}/${core}`, link, "hp", 300);
    doc.addState(top, tag, { label: "固い" });
    const deco = doc.addPrefabEntity({ prefab: hard, name: "飾り", states: { [link]: {} } });
    const a = doc.addInstance({ output: OUT, prefab: hard });
    doc.setField(`${a}/${core}`, link, "hp", 500);
    doc.setField(a, BUILTIN.Mesh, "shape", "sphere");
    doc.setField(a, tag, "label", "とても固い");
    doc.setField(`${a}/${deco}`, link, "hp", 9);
    const before = shape(doc);
    doc.applyPrefabInstance(a);
    expect(doc.prefabEntity(top)).toMatchObject({
      // バリアントが自分で足した KokoState への上書きは、その値になる
      states: { [tag]: { label: "とても固い" } },
      prefabOverrides: {
        [core]: { states: { [link]: { hp: 500 } } },
        "": { states: { [BUILTIN.Mesh]: { shape: "sphere" } } },
      },
    });
    // バリアントが自分で持つ Entity への変更は、その Entity に入る
    expect(doc.prefabEntity(deco)?.states[link]?.hp).toBe(9);
    expect(getPrefabOverride(doc.snapshot(), a)).toBeUndefined();
    expect(getPrefabOverride(doc.snapshot(), `${a}/${core}`)).toBeUndefined();
    expect(shape(doc)).toEqual(before);
    // 元のプレハブは変わらない
    expect(doc.prefabEntities(target).find((e) => e.id === core)?.states[link]?.hp).toBe(100);
  });

  it("ライブラリではない元でも、インスタンスのいちばん上の名前・置き方はバリアントへ移さない", () => {
    const { doc, target } = fixture();
    const a = doc.addInstance({ output: OUT, prefab: target, position: [1, 2, 3] });
    doc.renameEntity(a, "名前を変えた的");
    doc.setField(a, T, "scale", [7, 7, 7]);
    const plan = doc.saveInstanceAsVariant(a, "名前を変えた的");
    const top = doc.prefabEntity(plan.variant?.root ?? "");
    expect(top?.name).toBe("名前を変えた的");
    expect(top?.states).toEqual({});
    expect(top?.prefabOverrides ?? {}).toEqual({});
    expect(doc.entity(a)?.states[T]).toMatchObject({ position: [1, 2, 3], scale: [7, 7, 7] });
  });
});

/**
 * アウトプットに見えている Entity を、名前で引ける形にする（見た目が変わらないことを比べる）。
 * ID は付け替わるので、Entity を指す値は「ID」にそろえ、フィールドの並びは問わない。
 */
function shownByName(doc: ProjectDoc): Record<string, unknown> {
  const tidy = (v: unknown): unknown =>
    typeof v === "string"
      ? v.replace(/^ent_[0-9a-f]+(\/ent_[0-9a-f]+)*$/, "ID")
      : Array.isArray(v)
        ? v.map(tidy)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v)
                .sort(([x], [y]) => (x < y ? -1 : 1))
                .map(([k, x]) => [k, tidy(x)]),
            )
          : v;
  return Object.fromEntries(
    expandPrefabs(doc.snapshot())
      .entities.filter((e) => e.output === OUT)
      .map((e) => [e.name, tidy(e.states)]),
  );
}

describe("元へ書き戻す（バリアントのいちばん上での「プレハブに適用」）", () => {
  /** 固い的：芯の hp 300・大きさ 3・Tag・飾り（芯の下。芯を指す）・System・「維持」・パラメータを持つバリアント */
  function hardTarget() {
    const f = fixture();
    const { doc, target, core, link, tag, hard: hardSystem } = f;
    const hard = doc.createVariant(target, "固い的");
    const top = doc.prefab(hard)?.root ?? "";
    doc.setField(`${top}/${core}`, link, "hp", 300);
    doc.setField(top, T, "scale", [3, 3, 3]);
    doc.addState(top, tag, { label: "固い" });
    const deco = doc.addPrefabEntity({
      prefab: hard,
      name: "飾り",
      parent: `${top}/${core}`,
      states: { [link]: { to: `${top}/${core}`, hp: 1 } },
    });
    const def = doc.prefab(hard);
    if (!def) throw new Error("プレハブがありません");
    doc.updatePrefab({
      ...def,
      systems: [{ id: hardSystem, enabled: true }],
      keep: [
        { entity: `${top}/${core}`, koko: link, field: "to" },
        { entity: deco, koko: link, field: "hp" },
      ],
      params: {
        p_deco: {
          name: "DecoHp",
          entity: deco,
          koko: link,
          field: "hp",
          required: false,
          order: 0,
        },
        p_core: {
          name: "CoreHp",
          entity: core,
          koko: link,
          field: "hp",
          required: false,
          order: 1,
        },
      },
    });
    return { ...f, hardPrefab: hard, top, deco };
  }
  const byName = (doc: ProjectDoc, _instance?: string) => shownByName(doc);

  it("上書き・Transform・足した子・System・「維持」が元へ移り、バリアントに差がなくなる", () => {
    const { doc, target, root, core, link, tag, sys, hard, hardPrefab, top, deco } = hardTarget();
    const a = doc.addInstance({ output: OUT, prefab: hardPrefab });
    doc.setField(`${a}/${deco}`, link, "hp", 7);
    const red = doc.createVariant(hardPrefab, "赤い的");
    const redTop = doc.prefab(red)?.root ?? "";
    doc.setField(`${redTop}/${deco}`, link, "hp", 8);
    const b = doc.addInstance({ output: OUT, prefab: red });
    doc.setField(`${b}/${deco}`, link, "hp", 9);
    const before = { a: byName(doc, a), b: byName(doc, b) };

    const result = doc.planApplyPrefabInstance(top);
    if (!result.ok) throw new Error(result.reason);
    // 書き戻しが届く所：書き戻す元のバリアントと、その先は数えない
    expect(result.plan.reach).toEqual({ instances: 0, variants: [] });
    const plan = doc.applyPrefabInstance(top);
    const moved = plan.moved[0]?.to ?? "";
    expect(plan.moved).toEqual([
      { from: deco, to: moved, expanded: `${top}/${moved}`, name: "飾り" },
    ]);

    // 元のプレハブへ移る
    const base = doc.prefabEntities(target);
    expect(base.find((e) => e.id === core)?.states[link]?.hp).toBe(300);
    expect(base.find((e) => e.id === root)?.states).toMatchObject({
      [T]: { scale: [3, 3, 3] },
      [tag]: { label: "固い" },
    });
    expect(base.find((e) => e.id === moved)).toMatchObject({
      name: "飾り",
      parent: core,
      states: { [link]: { to: core, hp: 1 } },
    });
    expect(doc.prefab(target)).toMatchObject({
      systems: [
        { id: sys, enabled: true },
        { id: hard, enabled: true },
      ],
      keep: expect.arrayContaining([
        { entity: core, koko: link, field: "hp" },
        { entity: core, koko: link, field: "to" },
        { entity: moved, koko: link, field: "hp" },
      ]),
    });
    // バリアントには、差が残らない。パラメータは残り、指す先が付け替わる
    expect(doc.prefabEntities(hardPrefab).map((e) => e.id)).toEqual([top]);
    expect(getPrefabOverride(doc.snapshot(), top)).toBeUndefined();
    expect(getPrefabOverride(doc.snapshot(), `${top}/${core}`)).toBeUndefined();
    expect(doc.prefab(hardPrefab)).toMatchObject({
      systems: [],
      keep: [],
      params: {
        p_deco: { name: "DecoHp", entity: moved },
        p_core: { name: "CoreHp", entity: core },
      },
    });
    expect(doc.prefab(target)?.params).toBeUndefined();
    const defs = new Map(
      doc
        .registry()
        .all()
        .map((k) => [k.id, k]),
    );
    expect(prefabParamProblems(doc.snapshot(), defs)).toEqual([]);
    // バリアントのインスタンス・先のバリアント・そのインスタンスの上書きのキーが付け替わり、見た目は変わらない
    expect(doc.entity(a)?.prefabOverrides).toEqual({ [moved]: { states: { [link]: { hp: 7 } } } });
    expect(doc.prefabEntity(redTop)?.prefabOverrides).toEqual({
      [moved]: { states: { [link]: { hp: 8 } } },
    });
    expect(doc.entity(b)?.prefabOverrides).toEqual({ [moved]: { states: { [link]: { hp: 9 } } } });
    expect({ a: byName(doc, a), b: byName(doc, b) }).toEqual(before);
    expect(prefabProblems(doc.snapshot())).toEqual([]);
  });

  it("3 段：書き戻した上書きは、元（バリアント）のいちばん上の上書きに入る", () => {
    const { doc, target, core, link, hardPrefab, top } = hardTarget();
    const red = doc.createVariant(hardPrefab, "赤い的");
    const redTop = doc.prefab(red)?.root ?? "";
    doc.setField(`${redTop}/${core}`, link, "hp", 900);
    doc.setField(redTop, T, "scale", [5, 5, 5]);
    const a = doc.addInstance({ output: OUT, prefab: red });
    const before = byName(doc, a);
    doc.applyPrefabInstance(redTop);
    expect(doc.prefabEntity(top)?.prefabOverrides?.[core]).toEqual({
      states: { [link]: { hp: 900 } },
    });
    expect(doc.prefabEntity(top)?.states[T]).toEqual({ scale: [5, 5, 5] });
    expect(getPrefabOverride(doc.snapshot(), redTop)).toBeUndefined();
    expect(doc.prefabEntities(target).find((e) => e.id === core)?.states[link]?.hp).toBe(100);
    // 置いたインスタンスは、置いたときの大きさを持つ（置き方）ので、見た目は変わらない
    expect(byName(doc, a)).toEqual(before);
  });

  it("prefabUsers：アウトプットとプレハブの中のインスタンス、何段先のバリアントとそのインスタンスを数える", () => {
    const { doc, target, hardPrefab } = hardTarget();
    const red = doc.createVariant(hardPrefab, "赤い的");
    const blue = doc.createVariant(target, "青い的");
    const first = doc.addInstance({ output: OUT, prefab: target });
    doc.addInstance({ output: OUT, prefab: hardPrefab });
    doc.addInstance({ output: OUT, prefab: red });
    const box = doc.addPrefab("箱");
    doc.addInstance({ ownerPrefab: box, prefab: blue });
    const snap = doc.snapshot();
    const names = (u: ReturnType<typeof prefabUsers>) => u.variants.map((p) => p.name).sort();
    const all = prefabUsers(snap, target);
    expect(all.instances).toBe(4);
    expect(names(all)).toEqual(["固い的", "赤い的", "青い的"]);
    // 適用するインスタンス自身は数えない
    expect(prefabUsers(snap, target, { entity: first }).instances).toBe(3);
    // 書き戻す元のバリアントと、そのインスタンス・その先は数えない
    const fromHard = prefabUsers(snap, target, { prefab: hardPrefab });
    expect(fromHard.instances).toBe(2);
    expect(names(fromHard)).toEqual(["青い的"]);
    // 輪になっていても止まる
    const loop = structuredClone(snap);
    const baseRoot = loop.prefabEntities?.find((e) => e.id === loop.prefabs?.[0]?.root);
    if (baseRoot) baseRoot.instanceOf = { prefab: red };
    expect(() => prefabUsers(loop, target)).not.toThrow();
  });

  it("ライブラリではないふつうのインスタンスの適用にも、届く所が付く", () => {
    const { doc, target, core, link, hardPrefab } = hardTarget();
    const a = doc.addInstance({ output: OUT, prefab: target });
    doc.addInstance({ output: OUT, prefab: target });
    doc.setField(`${a}/${core}`, link, "hp", 1);
    const result = doc.planApplyPrefabInstance(a);
    if (!result.ok) throw new Error(result.reason);
    expect(result.plan.reach).toEqual({ instances: 1, variants: ["固い的"] });
    expect(hardPrefab).toBeDefined();
  });
});

describe("つながりを切る・バリアントのインスタンスを戻す", () => {
  const byName = (doc: ProjectDoc, _instance?: string) => shownByName(doc);
  function hardTarget() {
    const f = fixture();
    const { doc, target, core, link, tag, hard: hardSystem } = f;
    const base = doc.prefab(target);
    if (!base) throw new Error("プレハブがありません");
    doc.updatePrefab({
      ...base,
      params: {
        p_hp: { name: "Hp", entity: core, koko: link, field: "hp", required: true, order: 0 },
      },
    });
    const hard = doc.createVariant(target, "固い的");
    const top = doc.prefab(hard)?.root ?? "";
    doc.setField(`${top}/${core}`, link, "hp", 300);
    doc.setField(top, T, "scale", [3, 3, 3]);
    doc.addState(top, tag, { label: "固い" });
    const deco = doc.addPrefabEntity({
      prefab: hard,
      name: "飾り",
      parent: `${top}/${core}`,
      states: { [link]: { to: `${top}/${core}`, hp: 1 } },
    });
    const def = doc.prefab(hard);
    if (!def) throw new Error("プレハブがありません");
    doc.updatePrefab({
      ...def,
      systems: [{ id: hardSystem, enabled: true }],
      params: {
        p_deco: {
          name: "DecoHp",
          entity: deco,
          koko: link,
          field: "hp",
          required: false,
          order: 0,
        },
      },
    });
    return { ...f, hardPrefab: hard, top, deco };
  }
  const defsOf = (doc: ProjectDoc) =>
    new Map(
      doc
        .registry()
        .all()
        .map((k) => [k.id, k]),
    );

  it("いちばん上で切る：ふつうのプレハブになり、見た目・パラメータの名前と型は変わらない", () => {
    const { doc, target, core, link, sys, hard, hardPrefab, top, deco } = hardTarget();
    const a = doc.addInstance({ output: OUT, prefab: hardPrefab });
    doc.setField(`${a}/${core}`, link, "hp", 500);
    doc.setField(`${a}/${deco}`, link, "hp", 5);
    const before = byName(doc, a);
    const params = prefabTypeInfo(doc.snapshot(), defsOf(doc), hardPrefab)?.params.map((p) => [
      p.name,
      p.required,
    ]);
    const plan = doc.unpackPrefabInstance(top);
    expect(plan.cut).toMatchObject({ base: target, baseName: "的", fields: 0 });
    expect(plan.cut?.still).toBeUndefined();
    const newCore = plan.moved.find((m) => m.name === "芯")?.to ?? "";
    expect(doc.prefabEntity(top)?.instanceOf).toBeUndefined();
    expect(variantBaseOf(doc.snapshot(), hardPrefab)).toBeUndefined();
    expect(prefabChain(doc.snapshot(), hardPrefab)).toEqual([hardPrefab]);
    expect(doc.prefabEntity(newCore)).toMatchObject({ prefab: hardPrefab, name: "芯" });
    expect(doc.prefabEntity(newCore)?.states[link]).toMatchObject({ hp: 300, to: top });
    expect(doc.prefabEntity(deco)).toMatchObject({ parent: newCore });
    expect(doc.prefabEntity(deco)?.states[link]?.to).toBe(newCore);
    expect(doc.prefabEntity(top)?.states[T]?.scale).toEqual([3, 3, 3]);
    expect(doc.prefab(hardPrefab)?.systems).toEqual([
      { id: hard, enabled: true },
      { id: sys, enabled: true },
    ]);
    expect(doc.prefab(hardPrefab)?.keep).toEqual([{ entity: newCore, koko: link, field: "hp" }]);
    // 元から受け継いでいたパラメータは、写されて、新しい ID を指す
    expect(doc.prefab(hardPrefab)?.params).toMatchObject({
      p_hp: { name: "Hp", entity: newCore, required: true, order: 0 },
      p_deco: { name: "DecoHp", entity: deco, order: 1 },
    });
    expect(
      prefabTypeInfo(doc.snapshot(), defsOf(doc), hardPrefab)?.params.map((p) => [
        p.name,
        p.required,
      ]),
    ).toEqual(params);
    // 置いたインスタンスの上書きのキーも付け替わる
    expect(doc.entity(a)?.prefabOverrides).toEqual({
      [newCore]: { states: { [link]: { hp: 500 } } },
      [deco]: { states: { [link]: { hp: 5 } } },
    });
    expect(byName(doc, a)).toEqual(before);
    expect(prefabProblems(doc.snapshot())).toEqual([]);
    // 元のプレハブは変わらない
    expect(doc.prefabEntities(target).find((e) => e.id === core)?.states[link]?.hp).toBe(100);
  });

  it("3 段で切る：元の元のバリアントになり、元の元のパラメータは受け継いだまま", () => {
    const { doc, target, core, link, hardPrefab, top, deco } = hardTarget();
    const red = doc.createVariant(hardPrefab, "赤い的");
    const redTop = doc.prefab(red)?.root ?? "";
    doc.setField(`${redTop}/${core}`, link, "hp", 900);
    doc.setField(`${redTop}/${deco}`, link, "hp", 90);
    const a = doc.addInstance({ output: OUT, prefab: red });
    const before = byName(doc, a);
    const plan = doc.unpackPrefabInstance(redTop);
    expect(plan.cut).toMatchObject({ baseName: "固い的", still: "的" });
    const newDeco = plan.moved.find((m) => m.name === "飾り")?.to ?? "";
    expect(prefabChain(doc.snapshot(), red)).toEqual([red, target]);
    expect(doc.prefabEntity(redTop)).toMatchObject({
      instanceOf: { prefab: target },
      // 「固い的」のいちばん上の上書きに、「赤い的」の上書きを重ねたもの
      prefabOverrides: { [core]: { states: { [link]: { hp: 900 } } } },
    });
    expect(doc.prefabEntity(redTop)?.states[T]).toEqual({ scale: [3, 3, 3] });
    expect(doc.prefabEntity(newDeco)).toMatchObject({
      prefab: red,
      parent: `${redTop}/${core}`,
      states: { [link]: { to: `${redTop}/${core}`, hp: 90 } },
    });
    // 「固い的」のパラメータ（一段分）は写し、「的」のパラメータは受け継ぐ
    expect(doc.prefab(red)?.params).toMatchObject({ p_deco: { name: "DecoHp", entity: newDeco } });
    expect(
      prefabTypeInfo(doc.snapshot(), defsOf(doc), red)?.params.map((p) => [p.name, p.owner]),
    ).toEqual([
      ["Hp", target],
      ["DecoHp", red],
    ]);
    expect(byName(doc, a)).toEqual(before);
    // 「固い的」は変わらない
    expect(
      doc
        .prefabEntities(hardPrefab)
        .map((e) => e.id)
        .sort(),
    ).toEqual([top, deco].sort());
    expect(prefabProblems(doc.snapshot())).toEqual([]);
  });

  it("置いたバリアントのインスタンスを戻す：元のインスタンスになり、足した子はふつうの Entity になる", () => {
    for (const where of ["output", "prefab"] as const) {
      const { doc, target, core, link, tag, sys, hard, hardPrefab, deco } = hardTarget();
      const box = doc.addPrefab(`箱 ${where}`);
      const a =
        where === "output"
          ? doc.addInstance({ output: OUT, prefab: hardPrefab, position: [4, 0, 0] })
          : doc.addInstance({ ownerPrefab: box, prefab: hardPrefab, position: [4, 0, 0] });
      doc.setField(`${a}/${core}`, link, "to", `${a}/${deco}`);
      doc.setField(`${a}/${deco}`, link, "hp", 5);
      doc.setField(a, tag, "label", "置いた");
      const shownIn = where === "output" ? a : doc.addInstance({ output: OUT, prefab: box });
      const at = where === "output" ? a : `${shownIn}/${a}`;
      const before = byName(doc, at);
      const plan = doc.unpackPrefabInstance(a);
      expect(plan.cut).toBeUndefined();
      const newDeco = plan.moved.find((m) => m.name === "飾り")?.to ?? "";
      const self = where === "output" ? doc.entity(a) : doc.prefabEntity(a);
      expect(self).toMatchObject({
        instanceOf: { prefab: target },
        // バリアントのいちばん上の上書きに、インスタンスの上書きを重ねたもの
        prefabOverrides: { [core]: { states: { [link]: { hp: 300, to: newDeco } } } },
        // バリアントで足した KokoState は、インスタンスで足したものになる
        states: { [tag]: { label: "置いた" } },
        unpackedSystems: [{ id: hard, enabled: true }],
      });
      expect(self?.states[T]).toMatchObject({ position: [4, 0, 0], scale: [3, 3, 3] });
      const child = where === "output" ? doc.entity(newDeco) : doc.prefabEntity(newDeco);
      expect(child).toMatchObject({
        name: "飾り",
        parent: `${a}/${core}`,
        states: { [link]: { to: `${a}/${core}`, hp: 5 } },
      });
      expect(child?.instanceOf).toBeUndefined();
      expect(byName(doc, at)).toEqual(before);
      // 元の System も、バリアントの System も動く
      const systems = expandPrefabs(doc.snapshot()).outputs.find((o) => o.id === OUT)?.systems;
      expect(systems?.map((s) => s.id)).toEqual(expect.arrayContaining([sys, hard]));
      expect(prefabProblems(doc.snapshot())).toEqual([]);
      // バリアントは変わらない
      expect(doc.prefabEntities(hardPrefab).length).toBe(2);
    }
  });
});

describe("型の当てはまり（ADR 0082）：画面で作ったバリアント", () => {
  it("インスタンス型にはいつも当てはまり、プレハブ型には、必須のパラメータを足していなければ当てはまる", () => {
    const { doc, target, core, link } = fixture();
    const hard = doc.createVariant(target, "固い的");
    const defs = () =>
      new Map(
        doc
          .registry()
          .all()
          .map((k) => [k.id, k]),
      );
    const info = (id: string) => {
      const found = prefabTypeInfo(doc.snapshot(), defs(), id);
      if (!found) throw new Error("プレハブがありません");
      return found;
    };
    expect(prefabFitsType(info(hard), info(target))).toBe(true);
    expect(prefabInstanceFitsType(info(hard), info(target))).toBe(true);
    // 元の型は、バリアントの型に当てはまらない
    expect(prefabFitsType(info(target), info(hard))).toBe(false);
    const def = doc.prefab(hard);
    if (!def) throw new Error("プレハブがありません");
    const param = { name: "Hp", entity: core, koko: link, field: "hp", order: 0 };
    doc.updatePrefab({ ...def, params: { p: { ...param, required: false } } });
    expect(prefabFitsType(info(hard), info(target))).toBe(true);
    doc.updatePrefab({ ...def, params: { p: { ...param, required: true } } });
    expect(prefabFitsType(info(hard), info(target))).toBe(false);
    expect(prefabInstanceFitsType(info(hard), info(target))).toBe(true);
  });
});

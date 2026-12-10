import {
  type FieldSchemas,
  type FieldValue,
  hasRefs,
  type KokoStateDef,
  type KokoStateValues,
  mapRefs,
  schemaOfField,
  stringifyValue,
  visitRefs,
} from "@tukurium/eks";
import { BUILTIN, BUILTIN_KOKOSTATES } from "./builtins";
import { isPackageResourceId } from "./packageDependency";
import {
  expandPrefabForEdit,
  expandPrefabs,
  type PrefabOwner,
  prefabProblems,
  prefabTopStates,
  prefabUsers,
  splitPrefabOverride,
} from "./prefab";
import { paramEntityId, paramEntityPath } from "./prefabParams";
import { prefabChain, prefabFitsType, prefabTypeInfo } from "./prefabTypes";
import { normalizeName, validateName } from "./resourcePath";
import {
  type EntityBase,
  type EntityDef,
  type KeepMark,
  newId,
  type OutputSystem,
  type PrefabEntityDef,
  type PrefabEntityOverride,
  type ProjectSnapshot,
} from "./schema";

export interface PrefabInstanceOptions {
  schemas?: FieldSchemas;
  kokostates?: readonly KokoStateDef[];
  /** 確認中に計画を作り直しても、同じ Entity に同じ ID を使う。 */
  ids?: Readonly<Record<string, string>>;
}

/** 確認画面と実行が同じ計画を使う。before/after は実行時のフィールド単位の差分にも使う。 */
export interface PrefabInstancePlan {
  entity: string;
  prefab: string;
  prefabName: string;
  owner: PrefabOwner;
  changes: { entity: string; name: string; kind: string; detail: string }[];
  moved: { from: string; to: string; expanded: string; name: string }[];
  rewrites: {
    entity: string;
    entityName: string;
    koko: string;
    field: string;
    targets: { from: string; to: string }[];
  }[];
  keepMoved: { from: KeepMark; to: KeepMark }[];
  warnings: string[];
  ids: Record<string, string>;
  /** 「バリアントとして保存」で作るバリアント（ADR 0085）。ふつうの適用・戻すでは、ない */
  variant?: { id: string; root: string; name: string; base: string; baseName: string };
  /** 適用・書き戻しが届く所（適用するインスタンス自身と、書き戻す元のバリアントは数えない） */
  reach?: { instances: number; variants: string[] };
  /**
   * バリアントのいちばん上で、元とのつながりを切るとき：切る元（base）。still は、切ったあとも当てはまる、元の元の名前。
   * fields は、プレハブ型のフィールドのうち、書いた型に当てはまらなくなる所の数
   */
  cut?: { base: string; baseName: string; still?: string; fields: number };
  before: ProjectSnapshot;
  after: ProjectSnapshot;
}
export type PrefabInstanceResult =
  | { ok: true; plan: PrefabInstancePlan }
  | { ok: false; reason: string };

type States = Record<string, KokoStateValues>;
const copy = <T>(v: T): T => structuredClone(v);
const join = (a: string, b: string) => (b ? `${a}/${b}` : a);
const keepKey = (k: KeepMark) => JSON.stringify([k.entity, k.koko, k.field]);
const mergeKeep = (a: KeepMark[], b: KeepMark[]) => [
  ...new Map([...a, ...b].map((k) => [keepKey(k), k])).values(),
];
function mergeSystems(a: readonly OutputSystem[], b: readonly OutputSystem[]): OutputSystem[] {
  const result = a.map(copy);
  for (const s of b) {
    const old = result.find((x) => x.id === s.id);
    if (old) old.enabled ||= s.enabled;
    else result.push(copy(s));
  }
  return result;
}
function mergeStates(a: States = {}, b: States = {}): States {
  const result = copy(a);
  for (const [k, fields] of Object.entries(b)) result[k] = { ...result[k], ...copy(fields) };
  return result;
}
function mergePatch(a: PrefabEntityOverride = {}, b: PrefabEntityOverride): PrefabEntityOverride {
  return {
    ...a,
    ...b,
    ...(a.states || b.states ? { states: mergeStates(a.states, b.states) } : {}),
    ...(a.addedStates || b.addedStates
      ? { addedStates: mergeStates(a.addedStates, b.addedStates) }
      : {}),
  };
}

/** 完全一致か、入れ子を含む ID の頭だけを置き換える。文字列の途中は変えない。 */
function idMapper(ids: ReadonlyMap<string, string>) {
  const entries = [...ids].sort(([a], [b]) => b.length - a.length);
  return (id: string): string => {
    for (const [from, to] of entries)
      if (id === from || id.startsWith(`${from}/`)) return to + id.slice(from.length);
    return id;
  };
}

/** プレハブ内の ID 変更は、それを使う各インスタンスの道にも届く。 */
function mappingsForOwner(snap: ProjectSnapshot, owner: PrefabOwner, local: Map<string, string>) {
  const all = new Map(local);
  if (owner.kind !== "prefab") return all;
  const instances = [...snap.entities, ...(snap.prefabEntities ?? [])];
  const visit = (prefabId: string, changes: Map<string, string>, stack: Set<string>) => {
    if (stack.has(prefabId)) return;
    const root = snap.prefabs?.find((p) => p.id === prefabId)?.root;
    const nextStack = new Set([...stack, prefabId]);
    for (const instance of instances) {
      // バリアントのいちばん上（プレハブのいちばん上のインスタンス）にも届ける。その上書きのキーと、
      // バリアントを使う所の道を、同じように付け替える（ADR 0085）
      if (instance.instanceOf?.prefab !== prefabId) continue;
      const at = (id: string) =>
        root && (id === root || id.startsWith(`${root}/`))
          ? instance.id + id.slice(root.length)
          : join(instance.id, id);
      const lifted = new Map([...changes].map(([from, to]) => [at(from), at(to)]));
      for (const [from, to] of lifted) all.set(from, to);
      if ("prefab" in instance) visit(instance.prefab, lifted, nextStack);
    }
  };
  visit(owner.id, local, new Set());
  return all;
}

function refMapper(snap: ProjectSnapshot, options: PrefabInstanceOptions) {
  const defs = new Map(
    [...BUILTIN_KOKOSTATES, ...snap.kokostates, ...(options.kokostates ?? [])].map((k) => [
      k.id,
      k,
    ]),
  );
  return (
    states: States,
    map: (id: string) => string,
    onRef?: (koko: string, field: string, from: string, to: string) => void,
  ): States => {
    const result = copy(states);
    for (const [koko, fields] of Object.entries(result))
      for (const field of defs.get(koko)?.fields ?? []) {
        const schema = schemaOfField(options.schemas, koko, field);
        if (!schema || !hasRefs(schema) || !Object.hasOwn(fields, field.id)) continue;
        fields[field.id] = mapRefs(schema, fields[field.id], (target, id) => {
          if (target !== "entity") return undefined;
          const to = map(id);
          onRef?.(koko, field.id, id, to);
          return to === id ? undefined : to;
        }) as FieldValue;
      }
    return result;
  };
}

function remapEntity(
  e: EntityBase,
  map: (id: string) => string,
  refs: ReturnType<typeof refMapper>,
) {
  e.parent = e.parent === null ? null : map(e.parent);
  e.states = refs(e.states, map);
  if (e.prefabOverrides)
    e.prefabOverrides = Object.fromEntries(
      Object.entries(e.prefabOverrides).map(([path, p]) => [
        path,
        {
          ...p,
          ...(p.parent === undefined ? {} : { parent: p.parent === null ? null : map(p.parent) }),
          ...(p.states ? { states: refs(p.states, map) } : {}),
          ...(p.addedStates ? { addedStates: refs(p.addedStates, map) } : {}),
        },
      ]),
    );
}

/** 入れ子への上書きは、入れ子インスタンスに持たせる。参照先プレハブへは踏み込まない。 */
function patchAt(entities: EntityBase[], root: string, path: string, patch: PrefabEntityOverride) {
  const [head, ...tail] = path.split("/");
  const e = entities.find((x) => x.id === (path ? head : root));
  if (!e) {
    // 適用先のいちばん上が、元のプレハブのインスタンス（バリアント。ADR 0085）で、元から来た Entity への変更：
    // いちばん上の上書きに、頭のないキー（ルートからの ID）で持たせる
    const top = entities.find((x) => x.id === root);
    if (!top?.instanceOf) throw new Error(`変更先の Entity がありません: ${path}`);
    top.prefabOverrides = {
      ...top.prefabOverrides,
      [path]: mergePatch(top.prefabOverrides?.[path], patch),
    };
    return;
  }
  if (tail.length) {
    if (!e.instanceOf) throw new Error(`入れ子のインスタンスがありません: ${head}`);
    const key = tail.join("/");
    e.prefabOverrides = {
      ...e.prefabOverrides,
      [key]: mergePatch(e.prefabOverrides?.[key], patch),
    };
    return;
  }
  if (patch.name !== undefined) e.name = patch.name;
  if (patch.parent !== undefined) e.parent = patch.parent;
  if (patch.order !== undefined) e.order = patch.order;
  if (e.instanceOf) {
    // 入れ子のルートは、置き方と追加 KokoState だけを自身に持つ。
    for (const [koko, values] of Object.entries(patch.states ?? {})) {
      if (koko === BUILTIN.Transform) e.states[koko] = { ...e.states[koko], ...copy(values) };
      else
        e.prefabOverrides = {
          ...e.prefabOverrides,
          "": mergePatch(e.prefabOverrides?.[""], { states: { [koko]: values } }),
        };
    }
    e.states = mergeStates(e.states, patch.addedStates);
  } else e.states = mergeStates(mergeStates(e.states, patch.addedStates), patch.states);
}

function prepare(
  snap: ProjectSnapshot,
  id: string,
  options: PrefabInstanceOptions,
  apply: boolean,
) {
  const all: (EntityDef | PrefabEntityDef)[] = [...snap.entities, ...(snap.prefabEntities ?? [])];
  const source = all.find((e) => e.id === id);
  if (!source?.instanceOf) throw new Error("インスタンスのいちばん上の Entity を選んでください");
  if (apply && isPackageResourceId(source.instanceOf.prefab))
    throw new Error("ライブラリのプレハブには適用できません");
  const prefab = snap.prefabs?.find((p) => p.id === source.instanceOf?.prefab);
  const definition = snap.prefabEntities?.filter((e) => e.prefab === prefab?.id) ?? [];
  if (!prefab || !definition.some((e) => e.id === prefab.root))
    throw new Error("プレハブがありません。中身を確かめてから操作してください");
  const owner: PrefabOwner =
    "output" in source
      ? { kind: "output", id: source.output }
      : { kind: "prefab", id: source.prefab };
  // バリアント（ADR 0085）のいちばん上：適用は元への書き戻し、戻すは元とのつながりを切ること
  const variantTop =
    owner.kind === "prefab" && snap.prefabs?.find((p) => p.id === owner.id)?.root === id;
  if (owner.kind === "output" && snap.outputs.find((o) => o.id === owner.id)?.kind === "library")
    throw new Error("ライブラリの中の Entity は変えられません");
  const view =
    owner.kind === "output"
      ? expandPrefabs(snap, { schemas: options.schemas, kokostates: options.kokostates })
      : expandPrefabForEdit(snap, owner.id, {
          schemas: options.schemas,
          kokostates: options.kokostates,
        });
  if (!view) throw new Error("編集しているプレハブがありません");
  if (
    prefabProblems(snap).some(
      (p) => p.kind === "cycle" && (p.prefab === prefab.id || p.owner.id === prefab.id),
    )
  )
    throw new Error("プレハブが自分を含むため、操作できません");
  const peers = all.filter((e) =>
    owner.kind === "output"
      ? "output" in e && e.output === owner.id
      : "prefab" in e && e.prefab === owner.id,
  );
  const inside = new Set(
    view.entities.filter((e) => e.id === id || e.id.startsWith(`${id}/`)).map((e) => e.id),
  );
  const added: (EntityDef | PrefabEntityDef)[] = [];
  let progress = true;
  while (progress) {
    progress = false;
    for (const e of peers) {
      if (inside.has(e.id) || e.parent === null) continue;
      const effective = view.entities.find((x) => x.id === e.id);
      if (!inside.has(effective?.parent ?? e.parent)) continue;
      added.push(e);
      for (const x of view.entities)
        if (x.id === e.id || x.id.startsWith(`${e.id}/`)) inside.add(x.id);
      progress = true;
    }
  }
  const after = copy(snap);
  const taken = new Set(all.map((e) => e.id));
  const ids: Record<string, string> = {};
  const fresh = (old: string) => {
    const next = options.ids?.[old] ?? newId("ent");
    if (taken.has(next) || !next || next.includes("/"))
      throw new Error("確認中の新しい ID が使われました。確認を開き直してください");
    taken.add(next);
    ids[old] = next;
    return next;
  };
  const plan: PrefabInstancePlan = {
    entity: id,
    prefab: prefab.id,
    prefabName: prefab.name,
    owner,
    changes: [],
    moved: [],
    rewrites: [],
    keepMoved: [],
    warnings: [],
    ids,
    before: snap,
    after,
  };
  return {
    source,
    prefab,
    definition,
    owner,
    view,
    peers,
    inside,
    added,
    after,
    fresh,
    plan,
    variantTop,
    refs: refMapper(snap, options),
  };
}

function finishRefs(
  plan: PrefabInstancePlan,
  map: (id: string) => string,
  refs: ReturnType<typeof refMapper>,
) {
  for (const e of [...plan.after.entities, ...(plan.after.prefabEntities ?? [])]) {
    const targets = new Map<string, { from: string; to: string }[]>();
    const track = (k: string, f: string, from: string, to: string) => {
      if (from === to) return;
      const key = JSON.stringify([k, f]);
      const list = targets.get(key) ?? [];
      if (!list.some((x) => x.from === from)) list.push({ from, to });
      targets.set(key, list);
    };
    const tracked: ReturnType<typeof refMapper> = (states, mapper) => refs(states, mapper, track);
    remapEntity(e, map, tracked);
    if (e.prefabOverrides) {
      const overrides: Record<string, PrefabEntityOverride> = {};
      for (const [path, patch] of Object.entries(e.prefabOverrides)) {
        const target = map(join(e.id, path));
        const nextPath =
          target === e.id
            ? ""
            : target.startsWith(`${e.id}/`)
              ? target.slice(e.id.length + 1)
              : path;
        overrides[nextPath] = mergePatch(overrides[nextPath], patch);
      }
      e.prefabOverrides = overrides;
    }
    for (const [key, values] of targets) {
      const [koko, field] = JSON.parse(key) as [string, string];
      plan.rewrites.push({ entity: e.id, entityName: e.name, koko, field, targets: values });
    }
  }
  for (const o of plan.after.outputs)
    o.keep = mergeKeep(
      [],
      o.keep.map((k) => ({ ...k, entity: map(k.entity) })),
    );
  for (const p of plan.after.prefabs ?? [])
    p.keep = mergeKeep(
      [],
      p.keep.map((k) => ({ ...k, entity: map(k.entity) })),
    );
  // パラメータの指す Entity（ルートからの ID）。持ち主のプレハブと、そのバリアントのものを付け替える
  const ownerPrefab =
    plan.owner.kind === "prefab"
      ? plan.before.prefabs?.find((p) => p.id === plan.owner.id)
      : undefined;
  if (ownerPrefab)
    for (const p of plan.after.prefabs ?? []) {
      if (!p.params || isPackageResourceId(p.id)) continue;
      if (!prefabChain(plan.before, p.id).includes(ownerPrefab.id)) continue;
      for (const [pid, param] of Object.entries(p.params)) {
        const to = paramEntityPath(
          ownerPrefab,
          map(paramEntityId(ownerPrefab, param.entity, plan.before)),
        );
        if (to !== param.entity) p.params[pid] = { ...param, entity: to };
      }
    }
  for (const system of plan.before.systems) {
    const changed = plan.moved.filter((m) => system.code.includes(m.from));
    if (changed.length)
      plan.warnings.push(
        `System「${system.name}」に ID が変わる Entity（${changed.map((m) => m.name).join("、")}）の ID が書かれています。スクリプトは書き換えません。`,
      );
  }
}

export function planApplyPrefabInstance(
  snap: ProjectSnapshot,
  id: string,
  options: PrefabInstanceOptions = {},
): PrefabInstanceResult {
  try {
    const {
      source,
      prefab,
      definition,
      owner,
      view,
      inside,
      added,
      after,
      fresh,
      plan,
      refs,
      variantTop,
    } = prepare(snap, id, options, true);
    const mappings = new Map<string, string>([[id, prefab.root]]);
    // 適用先がバリアント（ADR 0085）のとき、元から来た Entity は、バリアントを開いたときと同じく
    // 「いちばん上の ID / ルートからの ID」で指す（バリアントが自分で持つ Entity は、そのままの ID）
    const ownIds = new Set(definition.map((e) => e.id));
    const toVariant = definition.some((e) => e.id === prefab.root && e.instanceOf);
    const baseStates = toVariant ? prefabTopStates(snap, prefab.id) : {};
    for (const e of view.entities)
      if (e.id.startsWith(`${id}/`)) {
        const rel = e.id.slice(id.length + 1);
        const own = !toVariant || ownIds.has(rel.split("/")[0] ?? rel);
        mappings.set(e.id, own ? rel : join(prefab.root, rel));
      }
    for (const e of added) {
      const to = fresh(e.id);
      mappings.set(e.id, to);
      plan.moved.push({ from: e.id, to, expanded: join(id, to), name: e.name });
    }
    const toPrefab = idMapper(mappings);
    const outside = new Set<string>();
    const insideRefs = (states: States) =>
      refs(states, toPrefab, (_koko, _field, from, to) => {
        if (from === to && !inside.has(from)) outside.add(from);
      });
    const targets = after.prefabEntities?.filter((e) => e.prefab === prefab.id) ?? [];
    // 確認の画面には、ID ではなく名前で出す（名前が分からないときだけ ID）
    const kokoDefs = [...BUILTIN_KOKOSTATES, ...snap.kokostates, ...(options.kokostates ?? [])];
    const kokoName = (koko: string) => kokoDefs.find((k) => k.id === koko)?.name ?? koko;
    const systemName = (system: string) =>
      snap.systems.find((s) => s.id === system)?.name ?? system;
    // プレハブ側で外した KokoState への上書きは、効いていないので適用しない。インスタンスに残す
    const changed: [string, PrefabEntityOverride][] = [];
    const stale: Record<string, PrefabEntityOverride> = {};
    for (const [path, patch] of Object.entries(source.prefabOverrides ?? {})) {
      const parts = splitPrefabOverride(
        patch,
        view.entities.find((e) => e.id === join(id, path)),
      );
      if (parts.effective) changed.push([path, parts.effective]);
      if (parts.stale) stale[path] = parts.stale;
    }
    for (const [path, patch] of changed) {
      const eid = join(id, path);
      if (!view.entities.some((e) => e.id === eid))
        throw new Error(`変更先の Entity がプレハブにありません: ${path}`);
      if (patch.parent !== undefined) {
        const effective = view.entities.find((e) => e.id === eid);
        const parent = effective?.parent;
        if (parent !== null && parent !== undefined && !inside.has(parent))
          throw new Error(
            `「${effective?.name ?? path}」の親がインスタンスの外にあります。中の Entity に付け替えてから適用してください`,
          );
      }
      const mapped = copy(patch);
      if (mapped.parent !== undefined)
        mapped.parent =
          mapped.parent === null
            ? prefab.root
            : toPrefab(view.entities.find((e) => e.id === eid)?.parent ?? mapped.parent);
      if (mapped.states) mapped.states = insideRefs(mapped.states);
      if (mapped.addedStates) mapped.addedStates = insideRefs(mapped.addedStates);
      if (!path) {
        delete mapped.name;
        delete mapped.parent;
        delete mapped.order;
        if (mapped.states) delete mapped.states[BUILTIN.Transform];
        if (mapped.addedStates) delete mapped.addedStates[BUILTIN.Transform];
      }
      patchAt(targets, prefab.root, path, mapped);
      const shown = view.entities.find((e) => e.id === eid);
      const name = shown?.name ?? path;
      for (const key of ["name", "parent", "order"] as const)
        if (mapped[key] !== undefined) {
          const label = { name: "名前", parent: "親", order: "並び順" }[key];
          // 親は、付け替えた先の Entity の名前で出す
          const parentName =
            key === "parent" ? view.entities.find((e) => e.id === shown?.parent)?.name : undefined;
          plan.changes.push({
            entity: eid,
            name,
            kind: key,
            detail:
              parentName !== undefined
                ? `${label}: 「${parentName}」`
                : `${label}: ${stringifyValue(mapped[key])}`,
          });
        }
      for (const group of ["states", "addedStates"] as const)
        for (const [koko, fields] of Object.entries(mapped[group] ?? {})) {
          const def = [
            ...BUILTIN_KOKOSTATES,
            ...snap.kokostates,
            ...(options.kokostates ?? []),
          ].find((k) => k.id === koko);
          if (group === "addedStates")
            plan.changes.push({
              entity: eid,
              name,
              kind: `state:${koko}`,
              detail: `追加した KokoState: ${def?.name ?? koko}`,
            });
          for (const [field, value] of Object.entries(fields))
            plan.changes.push({
              entity: eid,
              name,
              kind: `${koko}:${field}`,
              detail: `${def?.name ?? koko}.${def?.fields.find((f) => f.id === field)?.name ?? field}: ${stringifyValue(value)}`,
            });
        }
    }
    const root = targets.find((e) => e.id === prefab.root);
    if (!root) throw new Error("プレハブのいちばん上の Entity がありません");
    // 元のプレハブだけから来る KokoState（バリアントのいちばん上が、自分で足したものは含めない）
    const baseOnly = toVariant
      ? prefabTopStates(snap, root.instanceOf?.prefab ?? "")
      : ({} as States);
    if (variantTop) {
      // バリアントのいちばん上の Transform は、バリアントで変えた所なので、元のいちばん上へ書き戻す
      const moved = source.states[BUILTIN.Transform] ?? {};
      if (Object.keys(moved).length > 0)
        root.states[BUILTIN.Transform] = { ...root.states[BUILTIN.Transform], ...copy(moved) };
      const def = kokoDefs.find((k) => k.id === BUILTIN.Transform);
      for (const [field, value] of Object.entries(moved))
        plan.changes.push({
          entity: id,
          name: source.name,
          kind: `${BUILTIN.Transform}:${field}`,
          detail: `${def?.name ?? "Transform"}.${def?.fields.find((f) => f.id === field)?.name ?? field}: ${stringifyValue(value)}`,
        });
    }
    const additions = copy(source.states);
    delete additions[BUILTIN.Transform];
    if (toVariant) {
      // 元から来た KokoState は、バリアントのいちばん上が自分で持たない。インスタンスが持つ値は、上書きとして移す
      const ownedByVariant = (koko: string) =>
        Object.hasOwn(root.states, koko) && !Object.hasOwn(baseOnly, koko);
      for (const [koko, values] of Object.entries(additions)) {
        if (!Object.hasOwn(baseStates, koko) || ownedByVariant(koko)) continue;
        delete additions[koko];
        if (Object.keys(values).length > 0)
          patchAt(targets, prefab.root, "", { states: insideRefs({ [koko]: values }) });
      }
    }
    const changedAdditions = Object.keys(additions).filter(
      (koko) => Object.keys(additions[koko] ?? {}).length > 0 || !Object.hasOwn(root.states, koko),
    );
    root.states = mergeStates(root.states, insideRefs(additions));
    // 自前の KokoState と上書きが重なるときも、画面で見えている上書きが最後に勝つ。
    const rootOverrides = copy(changed.find(([path]) => path === "")?.[1].states ?? {});
    delete rootOverrides[BUILTIN.Transform];
    // バリアントのいちばん上では、元から来た KokoState への上書きは、いちばん上の上書きに入っている（patchAt）
    if (toVariant)
      for (const koko of Object.keys(rootOverrides))
        if (Object.hasOwn(baseOnly, koko)) delete rootOverrides[koko];
    root.states = mergeStates(root.states, insideRefs(rootOverrides));
    if (toVariant) {
      // バリアントが自分で足した KokoState への上書きは、その KokoState の値にする
      const top = root.prefabOverrides?.[""];
      for (const koko of Object.keys(rootOverrides)) delete top?.states?.[koko];
      if (top?.states && Object.keys(top.states).length === 0) delete top.states;
      if (top && Object.keys(top).length === 0) delete root.prefabOverrides?.[""];
      if (root.prefabOverrides && Object.keys(root.prefabOverrides).length === 0)
        delete root.prefabOverrides;
    }
    for (const koko of changedAdditions)
      plan.changes.push({
        entity: id,
        name: source.name,
        kind: "state",
        detail: `追加した KokoState: ${kokoName(koko)}`,
      });
    for (const e of added) {
      const next = copy(e) as EntityDef & PrefabEntityDef;
      next.id = mappings.get(e.id) as string;
      delete (next as Partial<EntityDef>).output;
      next.prefab = prefab.id;
      remapEntity(next, toPrefab, (states) => insideRefs(states));
      next.parent = toPrefab(view.entities.find((x) => x.id === e.id)?.parent ?? e.parent ?? id);
      after.prefabEntities?.push(next);
      plan.changes.push({ entity: e.id, name: e.name, kind: "entity", detail: "追加した Entity" });
    }
    after.entities = after.entities.filter((e) => !added.some((a) => a.id === e.id));
    after.prefabEntities = after.prefabEntities?.filter(
      (e) => e.prefab === prefab.id || !added.some((a) => a.id === e.id),
    );
    const dest = after.prefabs?.find((p) => p.id === prefab.id);
    if (!dest) throw new Error("プレハブがありません");
    // バリアントの System（プレハブの詳細で足したもの）も、元の System の並びの後ろへ移す
    const variant = variantTop ? after.prefabs?.find((p) => p.id === owner.id) : undefined;
    const variantSystems = variant?.systems ?? [];
    if (variant) variant.systems = [];
    dest.systems = mergeSystems(
      mergeSystems(dest.systems, variantSystems),
      source.instanceSystems ?? [],
    );
    for (const s of [
      ...variantSystems,
      ...(source.instanceSystems ?? []).filter((x) => !variantSystems.some((v) => v.id === x.id)),
    ])
      plan.changes.push({
        entity: id,
        name: source.name,
        kind: "system",
        detail: `追加した System: ${systemName(s.id)}`,
      });
    const own =
      owner.kind === "output"
        ? after.outputs.find((o) => o.id === owner.id)
        : after.prefabs?.find((p) => p.id === owner.id);
    if (own) {
      const keep: KeepMark[] = [];
      for (const k of own.keep) {
        if (
          !inside.has(k.entity) ||
          (k.entity === id && k.koko === BUILTIN.Transform && !variantTop)
        ) {
          keep.push(k);
          continue;
        }
        const to = { ...k, entity: toPrefab(k.entity) };
        plan.keepMoved.push({ from: copy(k), to });
        dest.keep = mergeKeep(dest.keep, [to]);
      }
      own.keep = keep;
    }
    const self = [...after.entities, ...(after.prefabEntities ?? [])].find((e) => e.id === id);
    if (!self) throw new Error("インスタンスがありません");
    const transform = source.states[BUILTIN.Transform];
    // KokoState の入れ物は残す。別の人が同じ入れ物の別フィールドへ書いた値を消さない。
    self.states = Object.fromEntries(Object.keys(source.states).map((koko) => [koko, {}]));
    // 置いたインスタンスの Transform は、置き方なので残す。バリアントのいちばん上のものは、書き戻したので空にする
    if (transform && !variantTop) self.states[BUILTIN.Transform] = copy(transform);
    if (Object.keys(stale).length > 0) self.prefabOverrides = copy(stale);
    else delete self.prefabOverrides;
    delete self.instanceSystems;
    const external = idMapper(
      mappingsForOwner(snap, owner, new Map(plan.moved.map((m) => [m.from, m.expanded]))),
    );
    finishRefs(plan, external, refs);
    const reach = prefabUsers(snap, prefab.id, variantTop ? { prefab: owner.id } : { entity: id });
    plan.reach = { instances: reach.instances, variants: reach.variants.map((p) => p.name) };
    for (const target of outside)
      plan.warnings.push(
        `プレハブの外（${target}）を指す参照は残します。別のアウトプットでは参照先がない場合があります。`,
      );
    if (prefabProblems(after).some((p) => p.kind === "cycle" && p.owner.id === prefab.id))
      throw new Error("適用するとプレハブが自分を含むため、適用できません");
    return { ok: true, plan };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

export function planUnpackPrefabInstance(
  snap: ProjectSnapshot,
  id: string,
  options: PrefabInstanceOptions = {},
): PrefabInstanceResult {
  try {
    const { source, prefab, definition, owner, view, after, fresh, plan, refs, variantTop } =
      prepare(snap, id, options, false);
    const mappings = new Map<string, string>([[prefab.root, id]]);
    for (const e of definition) if (e.id !== prefab.root) mappings.set(e.id, fresh(e.id));
    const local = idMapper(mappings);
    const expandedMappings = new Map(
      [...mappings].map(([from, to]) => [from === prefab.root ? id : join(id, from), to]),
    );
    const expanded = idMapper(expandedMappings);
    const nodes: (EntityDef | PrefabEntityDef)[] = definition.map((e) => {
      const next = copy(e) as EntityDef & PrefabEntityDef;
      next.id = mappings.get(e.id) as string;
      if (owner.kind === "output") {
        delete (next as Partial<PrefabEntityDef>).prefab;
        next.output = owner.id;
      } else next.prefab = owner.id;
      remapEntity(next, local, refs);
      return next;
    });
    const self = nodes.find((e) => e.id === id);
    const root = definition.find((e) => e.id === prefab.root);
    const shown = view.entities.find((e) => e.id === id);
    if (!self || !root || !shown) throw new Error("インスタンスの中身がありません");
    // 実体にするのは、一段だけ（ADR 0076 の 11）。プレハブのいちばん上が、元のプレハブのインスタンス（バリアント。
    // ADR 0085）なら、元から来た中身は実体にせず、この Entity は、元のプレハブのインスタンスとして残る
    const link = root.instanceOf;
    const base = link ? snap.prefabs?.find((p) => p.id === link.prefab) : undefined;
    const inherited = { states: self.states, overrides: self.prefabOverrides };
    Object.assign(self, copy(source), {
      states: link
        ? mergeStates(inherited.states, refs(source.states, expanded))
        : refs(shown.states, expanded),
      instanceSystems: mergeSystems(root.instanceSystems ?? [], source.instanceSystems ?? []),
      // バリアントのいちばん上で切るときは、元の System を、バリアントの System に移す（下で行う）
      unpackedSystems: mergeSystems(
        mergeSystems(variantTop ? [] : prefab.systems, root.unpackedSystems ?? []),
        source.unpackedSystems ?? [],
      ),
    });
    if (link) {
      self.instanceOf = copy(link);
      if (inherited.overrides) self.prefabOverrides = copy(inherited.overrides);
      else delete self.prefabOverrides;
    } else {
      delete self.instanceOf;
      delete self.prefabOverrides;
    }
    if (!self.unpackedSystems?.length) delete self.unpackedSystems;
    if (!self.instanceSystems?.length) delete self.instanceSystems;
    // 元のプレハブだけから来る KokoState（切る段のプレハブが、自分で足したものは含めない）
    const baseOnly: States = link ? prefabTopStates(snap, link.prefab) : {};
    for (const [path, patch] of Object.entries(source.prefabOverrides ?? {})) {
      if (!path) {
        // いちばん上への上書き。元のインスタンスとして残らないなら、展開した値（shown）に入っている
        if (!link) continue;
        const stay: States = {};
        const own: States = {};
        for (const [koko, values] of Object.entries(refs(copy(patch.states ?? {}), expanded)))
          (Object.hasOwn(baseOnly, koko) ? stay : own)[koko] = values;
        self.states = mergeStates(
          mergeStates(self.states, refs(copy(patch.addedStates ?? {}), expanded)),
          own,
        );
        if (Object.keys(stay).length > 0)
          self.prefabOverrides = {
            ...self.prefabOverrides,
            "": mergePatch(self.prefabOverrides?.[""], { states: stay }),
          };
        continue;
      }
      const [head, ...tail] = path.split("/");
      const target = mappings.get(head ?? "");
      // 実体にした Entity への上書きではない：元のプレハブから来た Entity への上書き。そのまま、上書きとして残す
      const stays = target === undefined;
      if (stays && !link) continue;
      // ふつうの Entity になる所では、効いていない上書き（プレハブ側で外した KokoState へのもの）を
      // 実体にしない。入れ子のインスタンスへの上書きは、そのインスタンスの上書きとして、そのまま移す
      const nested = stays || tail.length > 0 || nodes.some((n) => n.id === target && n.instanceOf);
      const kept = nested
        ? patch
        : splitPrefabOverride(
            patch,
            view.entities.find((e) => e.id === join(id, path)),
          ).effective;
      if (!kept) continue;
      const mapped = copy(kept);
      if (mapped.parent !== undefined)
        mapped.parent = mapped.parent === null ? (stays ? null : id) : expanded(mapped.parent);
      if (mapped.states) mapped.states = refs(mapped.states, expanded);
      if (mapped.addedStates) mapped.addedStates = refs(mapped.addedStates, expanded);
      patchAt(nodes, id, stays ? path : join(target, tail.join("/")), mapped);
    }
    for (const e of nodes)
      if (e.id !== id) {
        const old = definition.find((d) => mappings.get(d.id) === e.id);
        if (old)
          plan.moved.push({ from: join(id, old.id), to: e.id, expanded: e.id, name: e.name });
      }
    if (owner.kind === "output")
      after.entities = [...after.entities.filter((e) => e.id !== id), ...(nodes as EntityDef[])];
    else
      after.prefabEntities = [
        ...(after.prefabEntities ?? []).filter((e) => e.id !== id),
        ...(nodes as PrefabEntityDef[]),
      ];
    const own =
      owner.kind === "output"
        ? after.outputs.find((o) => o.id === owner.id)
        : after.prefabs?.find((p) => p.id === owner.id);
    if (own)
      for (const k of prefab.keep) {
        const to = { ...k, entity: local(k.entity) };
        plan.keepMoved.push({ from: copy(k), to });
        own.keep = mergeKeep(own.keep, [to]);
      }
    const variant = variantTop ? after.prefabs?.find((p) => p.id === owner.id) : undefined;
    if (variant) {
      // バリアントのいちばん上で切る：元の System と、一段分のパラメータを、バリアントに写して残す
      variant.systems = mergeSystems(variant.systems, prefab.systems);
      if (!link) {
        // ふつうのプレハブになる。いちばん上の Entity で足した System も、プレハブの System にまとめる
        variant.systems = mergeSystems(
          mergeSystems(variant.systems, self.instanceSystems ?? []),
          self.unpackedSystems ?? [],
        );
        delete self.instanceSystems;
        delete self.unpackedSystems;
      }
      const copied = Object.entries(prefab.params ?? {});
      if (copied.length > 0) {
        // 指す Entity は、あとで新しい ID に付け替える（finishRefs）。名前・必須・説明・並び順は、そのまま
        const shift = Math.max(-1, ...copied.map(([, p]) => p.order)) + 1;
        const params: NonNullable<typeof variant.params> = {};
        for (const [pid, p] of copied) params[variant.params?.[pid] ? newId("pp") : pid] = copy(p);
        for (const [pid, p] of Object.entries(variant.params ?? {}))
          params[pid] = { ...p, order: p.order + shift };
        variant.params = params;
      }
    }
    finishRefs(plan, idMapper(mappingsForOwner(snap, owner, expandedMappings)), refs);
    if (variantTop)
      plan.cut = {
        base: prefab.id,
        baseName: prefab.name,
        ...(base ? { still: base.name } : {}),
        fields: brokenPrefabFields(snap, after, options),
      };
    plan.changes.push({
      entity: id,
      name: source.name,
      kind: "unpack",
      detail: variantTop
        ? base
          ? `元のプレハブ「${prefab.name}」とのつながりを切り、「${base.name}」のバリアントにする`
          : `元のプレハブ「${prefab.name}」とのつながりを切り、ふつうのプレハブにする`
        : base
          ? `「${prefab.name}」とのつながりを切り、「${base.name}」のインスタンスにする`
          : "プレハブとのつながりを切る（中のインスタンスは残す）",
    });
    return { ok: true, plan };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** プレハブ型のフィールド（ADR 0082）のうち、計画のあとで、書いた型に当てはまらなくなる所の数 */
function brokenPrefabFields(
  before: ProjectSnapshot,
  after: ProjectSnapshot,
  options: PrefabInstanceOptions,
): number {
  const defs = new Map(
    [...BUILTIN_KOKOSTATES, ...before.kokostates, ...(options.kokostates ?? [])].map((k) => [
      k.id,
      k,
    ]),
  );
  const fits = (snap: ProjectSnapshot, value: string, type: string) => {
    const found = prefabTypeInfo(snap, defs, value);
    const wanted = prefabTypeInfo(snap, defs, type);
    return !!found && !!wanted && prefabFitsType(found, wanted);
  };
  let count = 0;
  const scan = (states: States | undefined) => {
    for (const [koko, values] of Object.entries(states ?? {}))
      for (const field of defs.get(koko)?.fields ?? []) {
        const schema = schemaOfField(options.schemas, koko, field);
        if (!schema || !Object.hasOwn(values, field.id)) continue;
        visitRefs(schema, values[field.id], (target, value, ref) => {
          if (target !== "prefab" || !ref?.prefab) return;
          if (fits(before, value, ref.prefab) && !fits(after, value, ref.prefab)) count++;
        });
      }
  };
  for (const e of [...before.entities, ...(before.prefabEntities ?? [])]) {
    scan(e.states);
    for (const patch of Object.values(e.prefabOverrides ?? {})) {
      scan(patch.states);
      scan(patch.addedStates);
    }
  }
  return count;
}

/** 「バリアントとして保存」の名前の初めの値：インスタンスの名前。ほかのプレハブと重なるなら「<元の名前>のバリアント」 */
export function variantNameForInstance(snap: ProjectSnapshot, id: string): string {
  const source = [...snap.entities, ...(snap.prefabEntities ?? [])].find((e) => e.id === id);
  const base = snap.prefabs?.find((p) => p.id === source?.instanceOf?.prefab);
  const taken = new Set((snap.prefabs ?? []).map((p) => normalizeName(p.name)));
  const own = source?.name.trim() ?? "";
  if (own && validateName(own) === null && !taken.has(normalizeName(own))) return own;
  const fallback = `${base?.name ?? "プレハブ"}のバリアント`;
  for (let n = 1; ; n++) {
    const name = n === 1 ? fallback : `${fallback} ${n}`;
    if (!taken.has(normalizeName(name))) return name;
  }
}

/**
 * インスタンスで変えたことから、バリアントを作る（「バリアントとして保存」。ADR 0085）。
 * 一つの計画で、(1) 元のプレハブの空のバリアントを作り、(2) インスタンスをバリアントにつなぎ替え、
 * (3) インスタンスで変えたことを、バリアントへ適用する。インスタンスは、上書きのないバリアントのインスタンスになる。
 * 名前の重なり（同じフォルダの中）は、実行する側（ProjectDoc）が確かめる。
 */
export function planSaveInstanceAsVariant(
  snap: ProjectSnapshot,
  id: string,
  name: string,
  options: PrefabInstanceOptions = {},
): PrefabInstanceResult {
  const all = [...snap.entities, ...(snap.prefabEntities ?? [])];
  const source = all.find((e) => e.id === id);
  if (!source?.instanceOf)
    return { ok: false, reason: "インスタンスのいちばん上の Entity を選んでください" };
  const base = snap.prefabs?.find((p) => p.id === source.instanceOf?.prefab);
  if (!base || !snap.prefabEntities?.some((e) => e.id === base.root))
    return { ok: false, reason: "プレハブがありません。中身を確かめてから操作してください" };
  if ("prefab" in source && snap.prefabs?.find((p) => p.id === source.prefab)?.root === id)
    return {
      ok: false,
      reason:
        "バリアントのいちばん上からは、バリアントとして保存できません。元のプレハブの「バリアントを作る」で作ってください",
    };
  const finalName = name.trim();
  if (validateName(finalName) !== null)
    return { ok: false, reason: `名前「${finalName}」は使えません` };
  const taken = new Set([...all.map((e) => e.id), ...(snap.prefabs ?? []).map((p) => p.id)]);
  const pick = (key: string, prefix: string) => {
    const next = options.ids?.[key] ?? newId(prefix);
    if (taken.has(next) || !next || next.includes("/")) return undefined;
    taken.add(next);
    return next;
  };
  const variant = pick("variant:prefab", "pf");
  const root = pick("variant:root", "ent");
  if (!variant || !root)
    return { ok: false, reason: "確認中の新しい ID が使われました。確認を開き直してください" };
  // (1) 空のバリアントを作り、(2) インスタンスをつなぎ替えた制作データ。上書きのキーは同じなので、見た目は変わらない
  const linked = copy(snap);
  linked.prefabs = [
    ...(linked.prefabs ?? []),
    { id: variant, name: finalName, root, systems: [], keep: [] },
  ];
  linked.prefabEntities = [
    ...(linked.prefabEntities ?? []),
    {
      id: root,
      name: finalName,
      parent: null,
      prefab: variant,
      order: 0,
      states: {},
      instanceOf: { prefab: base.id },
    },
  ];
  const self = [...linked.entities, ...linked.prefabEntities].find((e) => e.id === id);
  if (self) self.instanceOf = { ...self.instanceOf, prefab: variant };
  // (3) バリアントへ適用する
  const result = planApplyPrefabInstance(linked, id, options);
  if (!result.ok) return result;
  return {
    ok: true,
    plan: {
      ...result.plan,
      before: snap,
      ids: { ...result.plan.ids, "variant:prefab": variant, "variant:root": root },
      variant: { id: variant, root, name: finalName, base: base.id, baseName: base.name },
    },
  };
}

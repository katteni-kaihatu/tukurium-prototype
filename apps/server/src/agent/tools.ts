import {
  acceptsUndefined,
  decodeValue,
  emptyValueOf,
  type FieldDef,
  type FieldValue,
  isPlainObject,
  type KokoStateDef,
  knownSchema,
  type PrefabImport,
  stringifyValue,
  type ValueSchema,
  type Vec3,
  validateValue,
  type World,
} from "@tukurium/eks";
import {
  type AssetKind,
  BASIC_FIELD_TYPES,
  BUILTIN,
  checkFieldValues,
  checkProjectReferences,
  checkProjectStructure,
  compileSystem,
  type Diagnostic,
  type EntityDef,
  expandPrefabForEdit,
  expandPrefabs,
  getPrefabOverride,
  gunAndTargetSample,
  isBuiltin,
  isPackageResourceId,
  KOKO_ROLES,
  newId,
  newPrefabImportName,
  type PackageDependency,
  type PackageResolution,
  type PrefabDef,
  type PrefabEntityDef,
  type PrefabInstancePlan,
  type PrefabOrigin,
  type PrefabParam,
  type ProjectDoc,
  type ProjectSnapshot,
  packageKokoStates,
  paramEntityId,
  paramEntityPath,
  prefabInstanceAddress,
  prefabParamList,
  prefabParamResolver,
  prefabTypeInfo,
  REF_TARGET_LABEL,
  RESOURCE_FIELD_KIND,
  ResourcePathIndex,
  reachablePackages,
  resolutionMap,
  validateName,
  variantBaseOf,
  variantsOf,
} from "@tukurium/repo-model";
import {
  buildWorld,
  hostApiDeclarations,
  type LogEntry,
  Simulation,
  worldTransform,
} from "@tukurium/runtime";
import {
  ASSET_TYPES,
  type AssetStore,
  assetBytesMatch,
  MAX_ASSET_BYTES,
} from "../assets/assetStore";
import type { RepoService } from "../repos/service";
import { fieldSchemasOf, HOST_DECLARATIONS, sharedTypeChecker } from "../typecheck";
import type { AgentClient } from "./AgentClient";

/**
 * MCP の道具の中身（ADR 0054）。エージェントが開いたワークスペースの ProjectDoc を、人の画面と
 * 同じ操作で変える。ここでは MCP に依存しない（mcp.ts が道具として並べる）。
 * KokoState・欄・System・アウトプットは、ID でも名前でも指せる。
 */

/** 一覧から選べる型の名前（`BASIC_FIELD_TYPES`）。型は、これか TypeScript の型の文で書く */
export const FIELD_TYPES = BASIC_FIELD_TYPES.map((t) => t.key);

const MAX_SIM_SECONDS = 20;
const MAX_LISTED_ENTITIES = 200;
const MAX_ENTITY_OPS = 200;
const MAX_NEW_ENTITIES = 400;

export class AgentError extends Error {}

const loadedPackages = new WeakMap<ProjectDoc, readonly PackageResolution[]>();

/** ライブラリの定義は読み取り用にだけ持ち、共同編集中の保存データには加えない。 */
export function setProjectPackages(project: ProjectDoc, pool: readonly PackageResolution[]): void {
  const ready = reachablePackages(project.dependencies(), pool);
  project.setPackageKokoStates(packageKokoStates(ready));
  project.setPackagePrefabs(ready);
  loadedPackages.set(project, pool);
}

function projectSchemas(project: ProjectDoc) {
  return project.prefabFieldSchemas(
    fieldSchemasOf(
      project.snapshot(),
      resolutionMap(project.dependencies(), loadedPackages.get(project)),
    ),
  );
}

function readableSnapshot(project: ProjectDoc) {
  return project.snapshotWithPackages(projectSchemas(project));
}

export function projectOf(agent: AgentClient): { project: ProjectDoc; workspaceId: string } {
  const w = agent.workspace;
  if (!w) throw new AgentError("ワークスペースを開いていません。open_workspace で開いてください");
  return { project: w.project, workspaceId: w.id };
}

export function writable(agent: AgentClient): ProjectDoc {
  const w = agent.workspace;
  if (!w) throw new AgentError("ワークスペースを開いていません。open_workspace で開いてください");
  if (w.role === "viewer")
    throw new AgentError("このワークスペースは閲覧だけです（共同編集の権限がありません）");
  return w.project;
}

const norm = (s: string) => s.normalize("NFC").toLowerCase();

/** ID か名前で一つに決める。見つからない・曖昧ならエラー */
function pick<T extends { id: string; name: string }>(list: T[], ref: string, what: string): T {
  const byId = list.find((x) => x.id === ref);
  if (byId) return byId;
  const hits = list.filter((x) => norm(x.name) === norm(ref));
  if (hits.length === 1 && hits[0]) return hits[0];
  if (hits.length > 1)
    throw new AgentError(
      `${what}「${ref}」が複数あります。ID で指してください: ${hits.map((h) => h.id).join(", ")}`,
    );
  throw new AgentError(`${what}「${ref}」が見つかりません`);
}

export function kokoOf(project: ProjectDoc, ref: string): KokoStateDef {
  return pick(project.registry().all(), ref, "KokoState");
}

function fieldOf(def: KokoStateDef, ref: string): FieldDef {
  return pick(def.fields, ref, `${def.name} のフィールド`);
}

function outputOf(project: ProjectDoc, ref: string | undefined) {
  const outputs = project.outputs();
  if (!ref) {
    const first = outputs[0];
    if (!first) throw new AgentError("アウトプットがありません");
    return first;
  }
  return pick(outputs, ref, "アウトプット");
}

type ReadableEntity = (EntityDef | PrefabEntityDef) & { origin?: PrefabOrigin };

/** 人の Hierarchy と同じ展開結果を読む。実体が持つリンクも残し、編集は ProjectDoc に渡す。 */
function readableEntities(project: ProjectDoc): ReadableEntity[] {
  const schemas = projectSchemas(project);
  const snapshot = project.snapshotWithPackages(schemas);
  const options = {
    schemas,
    kokostates: project.registry().all(),
  };
  const merge = (e: ReadableEntity): ReadableEntity => ({ ...project.findEntity(e.id), ...e });
  const result = expandPrefabs(snapshot, options).entities.map(merge);
  for (const prefab of snapshot.prefabs ?? []) {
    for (const { output: _output, ...e } of expandPrefabForEdit(snapshot, prefab.id, options)
      ?.entities ?? [])
      result.push(merge({ ...e, prefab: prefab.id }));
  }
  return result;
}

function entityOf(project: ProjectDoc, ref: string): ReadableEntity {
  const entities = readableEntities(project);
  return (
    entities.find((e) => e.id === ref) ?? project.findEntity(ref) ?? pick(entities, ref, "Entity")
  );
}

function prefabOf(project: ProjectDoc, ref: string) {
  return project.prefab(ref) ?? pick(readableSnapshot(project).prefabs ?? [], ref, "プレハブ");
}

function editableEntity(project: ProjectDoc, ref: string) {
  const entity = entityOf(project, ref);
  if ("prefab" in entity && isPackageResourceId(entity.prefab))
    throw new AgentError("ライブラリのプレハブの中身は変えられません");
  return entity;
}

/** ID か、一意な名前でリソースを一つに決める */
function resolveNamed(list: { id: string; name: string }[], value: string, what: string): string {
  if (list.some((x) => x.id === value)) return value;
  const hits = list.filter((x) => norm(x.name) === norm(value));
  if (hits.length === 1 && hits[0]) return hits[0].id;
  if (hits.length > 1)
    throw new AgentError(
      `${what}「${value}」が複数あります。ID で指してください: ${hits.map((h) => h.id).join(", ")}`,
    );
  throw new AgentError(`${what}「${value}」が見つかりません`);
}

function assetsOf(project: ProjectDoc, kind: AssetKind) {
  return (readableSnapshot(project).assets ?? []).filter((a) => a.kind === kind);
}

/** 画像の素材を、ID か一意な名前で決める */
function imageOf(project: ProjectDoc, value: string, what: string): string {
  return resolveNamed(assetsOf(project, "image"), value, what);
}

/**
 * フィールドのスキーマ。Tukurium が用意する型は、型の文から分かる。ほかの型（リスト・レコードなど）は、
 * TypeScript で作る（初めて要るときだけ。ADR 0065）。型エラーで作れないフィールドは undefined。
 */
function schemaFor(project: ProjectDoc, kokoId: string, field: FieldDef): ValueSchema | undefined {
  return projectSchemas(project)[kokoId]?.[field.id] ?? knownSchema(field.type);
}

/**
 * JSON から来た値を、型（スキーマ）に沿って読み替える（入れ子の中も）。
 * - 参照（Entity・Material・素材）は、ID でも一意な名前でも指せる。名前は ID にする
 * - KokoState の参照・フィールドの参照は、Entity・KokoState・フィールドを、ID でも名前でも書ける
 * - JSON には undefined がないので、「なし」にできる所では、null も「なし」として受け取る
 * 元の値は書き換えない。
 */
function resolveNames(
  project: ProjectDoc,
  schema: ValueSchema,
  value: unknown,
  what: string,
): unknown {
  if (value === null && acceptsUndefined(schema)) return undefined;
  switch (schema.kind) {
    case "ref": {
      if (typeof value !== "string") return value;
      const label = `${what}の${REF_TARGET_LABEL[schema.target]}`;
      if (schema.target === "entity") return entityOf(project, value).id;
      if (schema.target === "material")
        return resolveNamed(readableSnapshot(project).materials, value, label);
      // プレハブ型のフィールド（ADR 0082）：プレハブの名前か ID で指す
      if (schema.target === "prefab")
        return resolveNamed(readableSnapshot(project).prefabs ?? [], value, label);
      const kind = RESOURCE_FIELD_KIND[schema.target] as AssetKind;
      return resolveNamed(assetsOf(project, kind), value, label);
    }
    case "kokoRef":
    case "fieldRef": {
      if (
        !isPlainObject(value) ||
        typeof value.entity !== "string" ||
        typeof value.koko !== "string"
      )
        return value;
      const def = kokoOf(project, value.koko);
      const out: Record<string, unknown> = {
        ...value,
        entity: entityOf(project, value.entity).id,
        koko: def.id,
      };
      if (schema.kind === "fieldRef" && typeof value.field === "string")
        out.field = fieldOf(def, value.field).id;
      return out;
    }
    case "union": {
      // 読み替えたあとで型に合う、最初の選択肢で読む（文字と参照が並ぶ型では、先に書いた方）
      let failed: unknown;
      for (const option of schema.options) {
        try {
          const read = resolveNames(project, option, value, what);
          if (validateValue(option, read) === null) return read;
        } catch (e) {
          failed ??= e;
        }
      }
      // どれにも合わない：名前が見つからなかったのなら、それを理由として返す
      if (failed) throw failed;
      return value;
    }
    case "tuple":
      return Array.isArray(value)
        ? value.map((v, i) => {
            const item = schema.items[i];
            return item ? resolveNames(project, item, v, what) : v;
          })
        : value;
    case "list":
      return Array.isArray(value)
        ? value.map((v) => resolveNames(project, schema.item, v, what))
        : value;
    case "record": {
      if (!isPlainObject(value)) return value;
      const out: Record<string, unknown> = { ...value };
      for (const f of schema.fields)
        if (Object.hasOwn(value, f.name))
          out[f.name] = resolveNames(project, f.schema, value[f.name], what);
      return out;
    }
    case "map": {
      if (!isPlainObject(value)) return value;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value))
        out[key] = resolveNames(project, schema.value, value[key], what);
      return out;
    }
    case "Map":
      return value instanceof Map
        ? new Map(
            [...value].map(([k, v]) => [
              resolveNames(project, schema.key, k, what),
              resolveNames(project, schema.value, v, what),
            ]),
          )
        : value;
    case "Set":
      return value instanceof Set
        ? new Set([...value].map((v) => resolveNames(project, schema.item, v, what)))
        : value;
    default:
      return value;
  }
}

/**
 * フィールドの型（スキーマ）に合わせて値を確かめる（JSON から来るので、形を直せるものは直す）。
 * 値は、保存する形（タグ付きの JSON。ADR 0065）で受け取る。参照の「なし」は `{"$t":"undefined"}`。
 * JSON には undefined がないので、参照と「なし」にできる型では、null も「なし」として受け取る。
 * 参照（Entity・Material・素材・KokoState・フィールド）は、入れ子の中でも、ID でも一意な名前でも指せる。
 * given：まだ制作データにないフィールド（作っている途中の定義）のスキーマ。
 */
function coerce(
  project: ProjectDoc,
  kokoId: string,
  field: FieldDef,
  raw: unknown,
  given?: { schema: ValueSchema | undefined },
): FieldValue {
  const bad = (why?: string) =>
    new AgentError(
      `フィールド「${field.name}」（${field.type}）に使えない値です: ${stringifyValue(raw)}${why ? `（${why}）` : ""}`,
    );
  let value: unknown;
  try {
    value = decodeValue(raw);
  } catch {
    throw bad();
  }
  const schema = given ? given.schema : schemaFor(project, kokoId, field);
  // 型エラーで形が分からないフィールドは、値の形式で表せる値ならそのまま入れる（ADR 0065）
  if (!schema) return value as FieldValue;
  value = resolveNames(project, schema, value, `フィールド「${field.name}」`);
  if (schema.kind === "color" && typeof value === "string") value = value.toLowerCase();
  const why = validateValue(schema, value, { finite: isBuiltin(kokoId) });
  if (why) throw bad(why);
  return value as FieldValue;
}

/** { KokoState: { 欄: 値 } } を ID の形にする */
function toStates(
  project: ProjectDoc,
  states: Record<string, Record<string, unknown>>,
): Record<string, Record<string, FieldValue>> {
  const out: Record<string, Record<string, FieldValue>> = {};
  for (const [kokoRef, values] of Object.entries(states)) {
    const def = kokoOf(project, kokoRef);
    const v: Record<string, FieldValue> = {};
    for (const [fieldRef, raw] of Object.entries(values ?? {})) {
      const f = fieldOf(def, fieldRef);
      v[f.id] = coerce(project, def.id, f, raw);
    }
    out[def.id] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 見る

export function overview(project: ProjectDoc) {
  const snap = readableSnapshot(project);
  const index = ResourcePathIndex.fromSnapshot(snap);
  const registry = project.registry();
  const nameOf = (id: string) => registry.get(id)?.name ?? id;
  const entities = readableEntities(project);
  const paramsOfPrefab = paramsViewer(project);
  return {
    name: snap.name,
    outputs: snap.outputs.map((o) => ({
      id: o.id,
      name: o.name,
      kind: o.kind,
      systems: o.systems.map((s) => ({
        id: s.id,
        name: project.system(s.id)?.name ?? s.id,
        enabled: s.enabled,
      })),
      entities: entities
        .filter((e) => "output" in e && e.output === o.id)
        .map((e) => ({
          id: e.id,
          name: e.name,
          parent: e.parent,
          kokostates: Object.keys(e.states).map(nameOf),
          ...(e.origin ? { origin: e.origin } : {}),
        })),
    })),
    kokostates: snap.kokostates.map((k) => ({
      id: k.id,
      name: k.name,
      path: index.pathOf(k.id),
      fields: k.fields.map((f) => ({ id: f.id, name: f.name, type: f.type, default: f.default })),
      // 使う型の定義（フィールドの型の文から、その型を名前で使える）
      ...(k.typeDefs?.length
        ? { typeDefs: k.typeDefs.map((id) => project.typeDef(id)?.name ?? id) }
        : {}),
      // フィールドの型の文で使うために import するプレハブ（名前 → プレハブ）
      ...(k.prefabImports?.length
        ? {
            prefabImports: k.prefabImports.map((i) => ({
              name: i.name,
              prefab: i.prefab,
              prefabName: project.prefab(i.prefab)?.name ?? i.prefab,
            })),
          }
        : {}),
    })),
    typeDefs: (snap.types ?? []).map((t) => ({ id: t.id, name: t.name, path: index.pathOf(t.id) })),
    builtinKokostates: registry
      .all()
      .filter((k) => k.builtin)
      .map((k) => ({
        id: k.id,
        name: k.name,
        fields: k.fields.map((f) => `${f.name}: ${f.type}`),
      })),
    systems: snap.systems.map((s) => ({ id: s.id, name: s.name, path: index.pathOf(s.id) })),
    materials: snap.materials,
    assets: (snap.assets ?? []).map((a) => ({ id: a.id, name: a.name, kind: a.kind })),
    prefabs: (snap.prefabs ?? []).map((p) => ({
      ...p,
      ...paramsOfPrefab(p),
      path: index.pathOf(p.id),
      entities: entities
        .filter((e) => "prefab" in e && e.prefab === p.id)
        .map((e) => ({
          id: e.id,
          name: e.name,
          parent: e.parent,
          kokostates: Object.keys(e.states).map(nameOf),
          ...(e.instanceOf ? { instanceOf: e.instanceOf } : {}),
        })),
    })),
    dependencies: snap.dependencies ?? [],
  };
}

export function entityDetail(project: ProjectDoc, ref: string) {
  const e = entityOf(project, ref);
  const registry = project.registry();
  return {
    id: e.id,
    name: e.name,
    ...("output" in e ? { output: e.output } : { prefab: e.prefab }),
    parent: e.parent,
    ...(e.instanceOf ? { instanceOf: e.instanceOf } : {}),
    ...(e.origin
      ? { origin: e.origin, overrides: getPrefabOverride(readableSnapshot(project), e.id, e) ?? {} }
      : {}),
    ...(e.instanceSystems ? { instanceSystems: e.instanceSystems } : {}),
    states: Object.fromEntries(
      Object.entries(e.states).map(([koko, values]) => {
        const def = registry.get(koko);
        return [
          def?.name ?? koko,
          Object.fromEntries(
            (def?.fields ?? []).map((f) => [f.name, f.id in values ? values[f.id] : f.default]),
          ),
        ];
      }),
    ),
  };
}

export function systemDetail(project: ProjectDoc, ref: string) {
  const s = pick(readableSnapshot(project).systems, ref, "System");
  return { id: s.id, name: s.name, code: s.code };
}

/** 制作データの親子から、実行時と同じ行列で世界座標を求める（配置の親は含めない） */
function worldPosition(world: World, id: string, fallback: unknown): Vec3 {
  if (!world.has(id)) return vec3Of(fallback);
  const pose = worldTransform(world, id);
  return [pose.position.x, pose.position.y, pose.position.z];
}

function vec3Of(value: unknown): Vec3 {
  if (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n))
  )
    return value as Vec3;
  return [0, 0, 0];
}

/**
 * Entity をまとめて読む。渡した条件はすべて満たすものだけ。
 * 件数の上限を超えても黙って切らず、truncated と全体の件数を返す。
 */
export function getEntities(
  project: ProjectDoc,
  args: {
    entities?: string[];
    name?: string;
    kokostate?: string;
    material?: string;
    parent?: string | null;
  },
) {
  let list = readableEntities(project).filter((e): e is EntityDef => "output" in e);
  if (args.entities) {
    const ids = new Set(args.entities.map((r) => entityOf(project, r).id));
    list = list.filter((e) => ids.has(e.id));
  }
  if (args.name) {
    const n = norm(args.name);
    list = list.filter((e) => norm(e.name).includes(n));
  }
  if (args.kokostate) {
    const koko = kokoOf(project, args.kokostate).id;
    list = list.filter((e) => koko in e.states);
  }
  if (args.material) {
    const mat = resolveNamed(readableSnapshot(project).materials, args.material, "Material");
    list = list.filter((e) => e.states[BUILTIN.Mesh]?.material === mat);
  }
  if (args.parent !== undefined) {
    const parent = args.parent === null ? null : entityOf(project, args.parent).id;
    list = list.filter((e) => e.parent === parent);
  }
  const total = list.length;
  const page = list.slice(0, MAX_LISTED_ENTITIES);
  const worlds = new Map<string, World>();
  const worldOf = (output: string) => {
    let world = worlds.get(output);
    if (!world) {
      world = buildWorld(readableSnapshot(project), output, project.registry(), {
        schemas: projectSchemas(project),
      }).world;
      worlds.set(output, world);
    }
    return world;
  };
  return {
    total,
    truncated: total > page.length,
    entities: page.map((e) => ({
      ...entityDetail(project, e.id),
      worldPosition: worldPosition(worldOf(e.output), e.id, e.states[BUILTIN.Transform]?.position),
    })),
  };
}

// ---------------------------------------------------------------------------
// 作る・変える

export interface NamedRef {
  id: string;
  name: string;
}

export function prefabDetail(project: ProjectDoc, ref: string) {
  const prefab = prefabOf(project, ref);
  // バリアント（ADR 0085）：元のプレハブと、元から受け継いだ System（バリアントでは外せない）
  const snap = readableSnapshot(project);
  const baseId = variantBaseOf(snap, prefab.id);
  const base = baseId ? snap.prefabs?.find((p) => p.id === baseId) : undefined;
  const inheritedSystems = baseId
    ? (expandPrefabForEdit(snap, baseId)?.outputs[0]?.systems ?? [])
    : [];
  const variants = variantsOf(snap, prefab.id);
  return {
    ...prefab,
    ...(baseId ? { variantOf: { id: baseId, name: base?.name ?? "（消えたプレハブ）" } } : {}),
    ...(inheritedSystems.length > 0 ? { inheritedSystems } : {}),
    ...(variants.length > 0 ? { variants: variants.map((v) => ({ id: v.id, name: v.name })) } : {}),
    ...paramsViewer(project)(prefab),
    entities: readableEntities(project)
      .filter((e) => "prefab" in e && e.prefab === prefab.id)
      .map((e) => entityDetail(project, e.id)),
  };
}

/**
 * プレハブのパラメータ（ADR 0082）を、読める形にする。entity は、get_prefab の中の Entity の ID
 * （いちばん上の Entity なら、その ID）。指す先が消えているものは missing を付ける。
 * バリアント（ADR 0085）が元のプレハブから受け継いだものは、先に並べ、inheritedFrom（元のプレハブの名前）を付ける。
 */
function paramsViewer(project: ProjectDoc): (prefab: PrefabDef) => { params?: unknown[] } {
  // 制作データと KokoState の一覧は、一度だけ読む（get_project では、プレハブの数だけ呼ぶため）
  let ctx:
    | { snap: ReturnType<typeof readableSnapshot>; defs: Map<string, KokoStateDef> }
    | undefined;
  return (prefab) => {
    const list = prefabParamList(prefab);
    const variant = (project.prefabEntity(prefab.root) ?? undefined)?.instanceOf !== undefined;
    if (list.length === 0 && !variant) return {};
    ctx ??= {
      snap: readableSnapshot(project),
      defs: new Map(
        project
          .registry()
          .all()
          .map((k) => [k.id, k]),
      ),
    };
    const resolve = prefabParamResolver(ctx.snap, ctx.defs, prefab.id);
    const snap = ctx.snap;
    const inherited = variant
      ? (prefabTypeInfo(snap, ctx.defs, prefab.id)?.params ?? [])
          .filter((p) => p.owner !== prefab.id)
          .map((p, order) => ({
            ...p,
            id: `${p.owner}:${p.name}`,
            order,
            inheritedFrom: snap.prefabs?.find((x) => x.id === p.owner)?.name ?? p.owner,
          }))
      : [];
    if (inherited.length + list.length === 0) return {};
    return paramsOf(prefab, [...inherited, ...list], resolve, snap);
  };
}

function paramsOf(
  prefab: PrefabDef,
  list: (ReturnType<typeof prefabParamList>[number] & { inheritedFrom?: string })[],
  resolve: ReturnType<typeof prefabParamResolver>,
  snap: ProjectSnapshot,
): { params: unknown[] } {
  return {
    params: list.map((p) => {
      const t = resolve(p);
      return {
        name: p.name,
        entity: paramEntityId(prefab, p.entity, snap),
        ...(t
          ? {
              entityName: t.entityName,
              kokostate: t.koko.name,
              field: t.field.name,
              type: t.field.type,
            }
          : { kokostate: p.koko, field: p.field, missing: true }),
        required: p.required,
        ...(p.description ? { description: p.description } : {}),
        ...(p.inheritedFrom ? { inheritedFrom: p.inheritedFrom } : {}),
      };
    }),
  };
}

interface ParamSpec {
  name: string;
  /** プレハブの中の Entity の ID か名前。省くと、いちばん上の Entity */
  entity?: string;
  kokostate: string;
  field: string;
  required?: boolean;
  description?: string;
}

/**
 * パラメータの全部を、プレハブの params にする。同じ名前のパラメータは ID を引き継ぐ。
 * 指す Entity・KokoState・フィールドが、プレハブの中にないものは拒む。
 */
function toParams(
  project: ProjectDoc,
  prefab: PrefabDef,
  specs: ParamSpec[],
): Record<string, PrefabParam> {
  const snap = readableSnapshot(project);
  const entities = expandPrefabForEdit(snap, prefab.id)?.entities ?? [];
  const prev = prefabParamList(prefab);
  // バリアントは、元のプレハブのパラメータを受け継ぐ。同じ名前は使えない（ADR 0085）
  const inherited = new Set(
    (
      prefabTypeInfo(
        snap,
        new Map(
          project
            .registry()
            .all()
            .map((k) => [k.id, k]),
        ),
        prefab.id,
      )?.params ?? []
    )
      .filter((p) => p.owner !== prefab.id)
      .map((p) => p.name),
  );
  const seen = new Set<string>();
  const out: Record<string, PrefabParam> = {};
  specs.forEach((spec, order) => {
    const name = spec.name.trim();
    if (name === "") throw new AgentError("パラメータの名前が空です");
    if (inherited.has(name))
      throw new AgentError(
        `パラメータ「${name}」は、元のプレハブから受け継いでいます。バリアントの params には、バリアントで足すものだけを書いてください`,
      );
    if (seen.has(name)) throw new AgentError(`同じ名前のパラメータ「${name}」が二つあります`);
    seen.add(name);
    const entity =
      spec.entity === undefined
        ? entities.find((e) => e.id === prefab.root)
        : (entities.find((e) => e.id === spec.entity) ??
          pick(entities, spec.entity, "プレハブの中の Entity"));
    if (!entity) throw new AgentError("プレハブのいちばん上の Entity が見つかりません");
    const koko = kokoOf(project, spec.kokostate);
    if (!(koko.id in entity.states))
      throw new AgentError(`「${entity.name}」は KokoState「${koko.name}」を持っていません`);
    const field = fieldOf(koko, spec.field);
    const id =
      prev.find((p) => p.name === name)?.id ??
      `pp_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    out[id] = {
      name,
      entity: paramEntityPath(prefab, entity.id),
      koko: koko.id,
      field: field.id,
      required: spec.required ?? false,
      order,
      ...(spec.description ? { description: spec.description } : {}),
    };
  });
  return out;
}

function withParams(prefab: PrefabDef, params: Record<string, PrefabParam>): PrefabDef {
  const { params: _old, ...rest } = prefab;
  return Object.keys(params).length > 0 ? { ...rest, params } : rest;
}

/**
 * 置いたインスタンスに、パラメータの値を名前で入れる（そのインスタンスの上書きになる）。
 * いちばん上の Transform を指すパラメータは、インスタンスの置き方そのものを変える。
 */
export function setPrefabParams(
  project: ProjectDoc,
  args: { instance: string; values: Record<string, unknown> },
) {
  const instance = editableEntity(project, args.instance);
  const prefabId = instance.instanceOf?.prefab;
  if (!prefabId) throw new AgentError(`「${instance.name}」はプレハブのインスタンスではありません`);
  const prefab = prefabOf(project, prefabId);
  const list = prefabParamList(prefab);
  const writes = Object.entries(args.values).map(([name, raw]) => {
    const p = list.find((x) => x.name === name) ?? list.find((x) => norm(x.name) === norm(name));
    if (!p)
      throw new AgentError(
        `プレハブ「${prefab.name}」にパラメータ「${name}」がありません（${list.map((x) => x.name).join("、") || "パラメータなし"}）`,
      );
    const koko = kokoOf(project, p.koko);
    const field = koko.fields.find((f) => f.id === p.field);
    if (!field) throw new AgentError(`パラメータ「${p.name}」の指すフィールドがありません`);
    const entity = p.entity === "" ? instance.id : `${instance.id}/${p.entity}`;
    return { entity, koko: koko.id, field: field.id, value: coerce(project, koko.id, field, raw) };
  });
  project.transact(() => {
    for (const w of writes) project.setField(w.entity, w.koko, w.field, w.value);
  });
  return entityDetail(project, instance.id);
}

function prefabSystems(project: ProjectDoc, systems: { system: string; enabled?: boolean }[]) {
  return systems.map((s) => ({
    id: pick(readableSnapshot(project).systems, s.system, "System").id,
    enabled: s.enabled !== false,
  }));
}

function checkPrefabName(project: ProjectDoc, name: string, self?: string) {
  if (validateName(name) !== null) throw new AgentError("プレハブの名前に使えない文字があります");
  const index = ResourcePathIndex.fromSnapshot(project.snapshot());
  const parent = self ? (index.entry(self)?.parent ?? null) : null;
  const conflict = index
    .all()
    .some(
      (entry) => entry.id !== self && entry.parent === parent && norm(entry.name) === norm(name),
    );
  if (conflict) throw new AgentError(`同じ場所に「${name}」があります`);
}

export function createPrefab(
  project: ProjectDoc,
  args: {
    name: string;
    editIn?: "here" | "isolated";
    systems?: { system: string; enabled?: boolean }[];
  },
) {
  checkPrefabName(project, args.name);
  const systems = prefabSystems(project, args.systems ?? []);
  let id = "";
  project.transact(() => {
    id = project.addPrefab(args.name);
    const prefab = project.prefab(id);
    if (prefab)
      project.updatePrefab({ ...prefab, systems, ...(args.editIn ? { editIn: args.editIn } : {}) });
  });

  return prefabDetail(project, id);
}

export function updatePrefab(
  project: ProjectDoc,
  args: {
    prefab: string;
    name?: string;
    editIn?: "here" | "isolated";
    systems?: { system: string; enabled?: boolean }[];
    params?: ParamSpec[];
  },
) {
  const prefab = prefabOf(project, args.prefab);
  if (isPackageResourceId(prefab.id))
    throw new AgentError("ライブラリのプレハブの中身は変えられません");
  if (args.name !== undefined) checkPrefabName(project, args.name, prefab.id);
  const systems = args.systems ? prefabSystems(project, args.systems) : prefab.systems;
  const next = args.params ? withParams(prefab, toParams(project, prefab, args.params)) : prefab;
  project.transact(() => {
    if (args.name !== undefined) project.renamePrefab(prefab.id, args.name);
    project.updatePrefab({
      ...next,
      name: args.name ?? prefab.name,
      systems,
      editIn: args.editIn ?? prefab.editIn,
    });
  });
  return prefabDetail(project, prefab.id);
}

export function makePrefabFromEntity(
  project: ProjectDoc,
  args: { entity: string; name?: string; systems?: string[] },
) {
  const entity = editableEntity(project, args.entity);
  if (args.name !== undefined) checkPrefabName(project, args.name);
  const systems = args.systems?.map((s) => pick(readableSnapshot(project).systems, s, "System").id);
  const plan = project.makePrefabFromEntity(entity.id, {
    name: args.name,
    systems,
    schemas: projectSchemas(project),
  });
  return {
    prefab: prefabDetail(project, plan.prefab.id),
    owner: plan.owner,
    moved: plan.moved,
    rewrites: plan.rewrites,
    outsideRefs: plan.outsideRefs,
    scriptMentions: plan.scriptMentions,
  };
}

export function placePrefab(
  project: ProjectDoc,
  args: {
    prefab: string;
    output?: string;
    ownerPrefab?: string;
    name?: string;
    parent?: string;
    position?: Vec3;
    rotation?: Vec3;
    scale?: Vec3;
  },
): NamedRef {
  const prefab = prefabOf(project, args.prefab);
  if (args.ownerPrefab && args.output)
    throw new AgentError("output と ownerPrefab は同時に指定できません");
  const owner = args.ownerPrefab
    ? prefabOf(project, args.ownerPrefab)
    : outputOf(project, args.output);
  if (args.ownerPrefab && isPackageResourceId(owner.id))
    throw new AgentError("ライブラリのプレハブの中身は変えられません");
  const parent = args.parent ? entityOf(project, args.parent) : null;
  if (
    parent &&
    (args.ownerPrefab
      ? !("prefab" in parent) || parent.prefab !== owner.id
      : !("output" in parent) || parent.output !== owner.id)
  )
    throw new AgentError("親は同じアウトプットかプレハブの Entity にしてください");
  let id = "";
  project.transact(() => {
    id = project.addInstance({
      prefab: prefab.id,
      ...(args.ownerPrefab ? { ownerPrefab: owner.id } : { output: owner.id }),
      name: args.name,
      parent: parent?.id,
      position: args.position,
    });
    if (args.rotation) project.setField(id, BUILTIN.Transform, "rotation", args.rotation);
    if (args.scale) project.setField(id, BUILTIN.Transform, "scale", args.scale);
  });
  return { id, name: args.name ?? prefab.name };
}

export function createEntity(
  project: ProjectDoc,
  args: {
    name: string;
    output?: string;
    prefab?: string;
    parent?: string | null;
    states?: Record<string, Record<string, unknown>>;
  },
): NamedRef {
  if (args.prefab && args.output) throw new AgentError("output と prefab は同時に指定できません");
  const parent = args.parent ? entityOf(project, args.parent) : null;
  const states = toStates(project, args.states ?? {});
  let id: string;
  if (args.prefab) {
    const prefab = prefabOf(project, args.prefab);
    if (isPackageResourceId(prefab.id))
      throw new AgentError("ライブラリのプレハブの中身は変えられません");
    if (parent && (!("prefab" in parent) || parent.prefab !== prefab.id))
      throw new AgentError("親は同じプレハブの Entity にしてください");
    id = project.addPrefabEntity({
      prefab: prefab.id,
      name: args.name,
      parent: parent?.id,
      states,
    });
  } else {
    const output = outputOf(project, args.output);
    if (parent && (!("output" in parent) || parent.output !== output.id))
      throw new AgentError("親は同じアウトプットの Entity にしてください");
    id = project.addEntity({ output: output.id, name: args.name, parent: parent?.id, states });
  }
  return { id, name: args.name };
}

export function updateEntity(
  project: ProjectDoc,
  args: {
    entity: string;
    name?: string;
    parent?: string | null;
    states?: Record<string, Record<string, unknown>>;
    removeStates?: string[];
    index?: number;
  },
): NamedRef {
  const e = editableEntity(project, args.entity);
  const states = toStates(project, args.states ?? {});
  const remove = (args.removeStates ?? []).map((r) => kokoOf(project, r).id);
  const parent =
    args.parent === undefined
      ? undefined
      : args.parent === null
        ? null
        : entityOf(project, args.parent).id;
  project.transact(() => {
    if (args.index !== undefined)
      project.placeEntity(e.id, parent === undefined ? e.parent : parent, args.index);
    else if (parent !== undefined) project.setParent(e.id, parent);
    if (args.name !== undefined) project.renameEntity(e.id, args.name);
    for (const [koko, values] of Object.entries(states)) {
      if (!(koko in e.states)) project.addState(e.id, koko, values);
      else for (const [f, v] of Object.entries(values)) project.setField(e.id, koko, f, v);
    }
    for (const koko of remove) project.removeState(e.id, koko);
  });
  return { id: e.id, name: args.name ?? e.name };
}

export function deleteEntity(project: ProjectDoc, ref: string): NamedRef {
  const e = editableEntity(project, ref);
  project.removeEntity(e.id);
  return { id: e.id, name: e.name };
}

/** 同じ実体の操作を使い、インスタンスと、その中の Entity をそれぞれの形で複製する。 */
export function duplicateEntity(
  project: ProjectDoc,
  args: {
    entity: string;
    name?: string;
    withChildren?: boolean;
    position?: Vec3;
    rotation?: Vec3;
    scale?: Vec3;
  },
) {
  const e = editableEntity(project, args.entity);
  const schemas = projectSchemas(project);
  let copied = "";
  project.transact(() => {
    copied = project.duplicateEntity(e.id, args.withChildren !== false, schemas) ?? "";
    if (!copied) throw new AgentError("Entity を複製できませんでした");
    if (args.name !== undefined) project.renameEntity(copied, args.name);
    if (args.position || args.rotation || args.scale) project.addState(copied, BUILTIN.Transform);
    for (const field of ["position", "rotation", "scale"] as const)
      if (args[field]) project.setField(copied, BUILTIN.Transform, field, args[field]);
  });
  return entityDetail(project, copied);
}

export function setInstanceSystems(
  project: ProjectDoc,
  args: { entity: string; systems: { system: string; enabled?: boolean }[] },
) {
  const e = editableEntity(project, args.entity);
  project.setInstanceSystems(e.id, prefabSystems(project, args.systems));
  return entityDetail(project, e.id);
}

export function revertPrefabChange(
  project: ProjectDoc,
  args: {
    entity: string;
    kind: "field" | "state" | "name" | "parent" | "order" | "systems";
    kokostate?: string;
    field?: string;
  },
) {
  const e = editableEntity(project, args.entity);
  if (!prefabInstanceAddress(readableSnapshot(project), e.id))
    throw new AgentError("インスタンスの Entity を選んでください");
  if (args.kind === "field" || args.kind === "state") {
    if (!args.kokostate) throw new AgentError("KokoState を指定してください");
    const koko = kokoOf(project, args.kokostate);
    if (args.kind === "field") {
      if (!args.field) throw new AgentError("フィールドを指定してください");
      project.revertPrefabField(e.id, koko.id, fieldOf(koko, args.field).id);
    } else project.revertPrefabEntity(e.id, "state", koko.id);
  } else if (args.kind === "systems") project.setInstanceSystems(e.id, []);
  else project.revertPrefabEntity(e.id, args.kind);
  return entityDetail(project, e.id);
}

function showPrefabInstancePlan(plan: PrefabInstancePlan) {
  return {
    entity: plan.entity,
    prefab: plan.prefab,
    prefabName: plan.prefabName,
    owner: plan.owner,
    // 適用・書き戻しが届いた所（ほかのインスタンスの数と、バリアントの名前）
    ...(plan.reach ? { reach: plan.reach } : {}),
    // バリアントのいちばん上で、元とのつながりを切ったとき：切った元と、型に当てはまらなくなったフィールドの数
    ...(plan.cut ? { cut: plan.cut } : {}),
    changes: plan.changes,
    moved: plan.moved,
    rewrites: plan.rewrites,
    keepMoved: plan.keepMoved,
    warnings: plan.warnings,
  };
}

export function applyPrefabInstance(project: ProjectDoc, ref: string) {
  const e = editableEntity(project, ref);
  return showPrefabInstancePlan(
    project.applyPrefabInstance(e.id, { schemas: projectSchemas(project) }),
  );
}

export function unpackPrefabInstance(project: ProjectDoc, ref: string) {
  const e = editableEntity(project, ref);
  return showPrefabInstancePlan(
    project.unpackPrefabInstance(e.id, { schemas: projectSchemas(project) }),
  );
}

/** バリアントを作る（ADR 0085）：元のプレハブと同じ中身で、一部だけを変えられるプレハブ */
export function createVariant(project: ProjectDoc, args: { prefab: string; name?: string }) {
  const base = prefabOf(project, args.prefab);
  return prefabDetail(project, project.createVariant(base.id, args.name));
}

/** インスタンスで変えたことから、バリアントを作る。インスタンスは、作ったバリアントのインスタンスになる */
export function saveInstanceAsVariant(
  project: ProjectDoc,
  args: { entity: string; name?: string },
) {
  const e = editableEntity(project, args.entity);
  const plan = project.saveInstanceAsVariant(
    e.id,
    args.name ?? project.variantNameForInstance(e.id),
    { schemas: projectSchemas(project) },
  );
  return {
    ...showPrefabInstancePlan(plan),
    variant: plan.variant ? prefabDetail(project, plan.variant.id) : undefined,
  };
}

interface FieldSpec {
  name: string;
  description?: string;
  /** 一覧の名前（`FIELD_TYPES`）か、TypeScript の型の文 */
  type: string;
  default?: unknown;
}

/**
 * フィールドの定義を作る。同じ名前のフィールドがあれば、その ID を引き継ぐ（値が切れないように）。
 * 初期値を省いたときは、一覧の型ならその初期値、TypeScript で書いた型なら空の値（「なし」にできる型は
 * undefined、リストは空、数は 0 など）にする。
 */
function toFields(
  project: ProjectDoc,
  kokoId: string,
  specs: FieldSpec[],
  prev: FieldDef[] = [],
  typeDefs?: string[],
  prefabImports?: PrefabImport[],
): FieldDef[] {
  const bases = specs.map((s) => {
    const id =
      prev.find((p) => norm(p.name) === norm(s.name))?.id ??
      `f_${s.name.replace(/[^A-Za-z0-9_]/g, "") || "field"}_${Math.random().toString(36).slice(2, 6)}`;
    const basic = BASIC_FIELD_TYPES.find((t) => t.key === s.type);
    const base: FieldDef = {
      id,
      name: s.name,
      ...(s.description !== undefined ? { description: s.description } : {}),
      type: basic?.type ?? s.type,
      default: structuredClone(basic?.default),
    };
    return { spec: s, basic, base };
  });
  // TypeScript で書いた型のスキーマは、新しいフィールドを入れた仮の定義から、まとめて作る
  // （ほかの KokoState の名前と、使う型の定義の型を、型の文から使えるように）
  let probed: Record<string, ValueSchema> | undefined;
  const schemaOf = (base: FieldDef): ValueSchema | undefined => {
    const known = knownSchema(base.type);
    if (known) return known;
    if (!probed) {
      const probe = project.snapshot();
      probe.kokostates = probe.kokostates.map((k) =>
        k.id === kokoId
          ? {
              ...k,
              fields: bases.map((b) => b.base),
              ...(typeDefs ? { typeDefs } : {}),
              ...(prefabImports ? { prefabImports } : {}),
            }
          : k,
      );
      probed = fieldSchemasOf(probe, new Map())[kokoId] ?? {};
    }
    return probed[base.id];
  };
  return bases.map(({ spec, basic, base }) => {
    if (spec.default !== undefined)
      return {
        ...base,
        default: coerce(project, kokoId, base, spec.default, { schema: schemaOf(base) }),
      };
    if (basic) return base;
    const schema = schemaOf(base);
    return { ...base, default: schema ? emptyValueOf(schema) : undefined };
  });
}

/** 型の定義を、ID か名前で指した一覧を、ID の一覧にする */
function typeDefIds(project: ProjectDoc, refs: string[]): string[] {
  const all = project.typeDefs();
  return [...new Set(refs.map((ref) => pick(all, ref, "型の定義").id))];
}

interface PrefabImportSpec {
  /** プレハブの ID か名前 */
  prefab: string;
  /** 型の文で使う名前。省くと、プレハブの名前から決める */
  name?: string;
}

/**
 * import するプレハブの全部を、KokoState の prefabImports にする（ADR 0082）。
 * 同じプレハブを前から import していれば、その名前を引き継ぐ。
 */
function toPrefabImports(
  project: ProjectDoc,
  kokoId: string,
  specs: PrefabImportSpec[],
  prev: readonly PrefabImport[] = [],
): PrefabImport[] {
  const kokoNames = project
    .registry()
    .all()
    .filter((k) => k.id !== kokoId)
    .map((k) => k.name);
  const prefabs = specs.map((spec) => prefabOf(project, spec.prefab));
  const explicit = specs.map((spec) => spec.name?.trim() || undefined);
  // 名前を指定したものを先に取っておき、省いたものには、それと重ならない名前を付ける
  const taken = explicit.flatMap((name) => (name ? [{ name }] : []));
  const out: PrefabImport[] = [];
  prefabs.forEach((prefab, i) => {
    if (out.some((x) => x.prefab === prefab.id))
      throw new AgentError(`プレハブ「${prefab.name}」を二度 import しています`);
    const kept = prev.find((x) => x.prefab === prefab.id)?.name;
    let name = explicit[i];
    if (!name) {
      // 前の名前は、ほかで指定した名前と重ならなければ引き継ぐ（KokoState と重なるときは、下で拒む）
      name =
        kept && !taken.some((x) => x.name === kept)
          ? kept
          : newPrefabImportName(kokoNames, taken, prefab.name);
      taken.push({ name });
    }
    if (!/^[A-Za-z_$][\w$]*$/.test(name))
      throw new AgentError(`import の名前「${name}」は型の名前に使えません（英字で始まる英数字）`);
    if (out.some((x) => x.name === name) || kokoNames.includes(name))
      throw new AgentError(`import の名前「${name}」は、ほかの import か KokoState と重なります`);
    out.push({ prefab: prefab.id, name });
  });
  return out;
}

export function createKokoState(
  project: ProjectDoc,
  args: {
    name: string;
    fields: FieldSpec[];
    role?: string;
    typeDefs?: string[];
    prefabImports?: PrefabImportSpec[];
    description?: string;
  },
): NamedRef {
  const typeDefs = args.typeDefs ? typeDefIds(project, args.typeDefs) : undefined;
  const id = project.addKokoState(args.name);
  const def = project.kokostate(id);
  if (!def) throw new AgentError("KokoState を作れませんでした");
  try {
    const prefabImports = args.prefabImports
      ? toPrefabImports(project, id, args.prefabImports)
      : undefined;
    project.updateKokoState({
      ...def,
      fields: toFields(project, id, args.fields, [], typeDefs, prefabImports),
      ...(prefabImports?.length ? { prefabImports } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.role ? { role: args.role } : {}),
      ...(typeDefs?.length ? { typeDefs } : {}),
    });
  } catch (e) {
    // 初期値が型に合わないなどで作れなかったら、空の KokoState を残さない
    project.removeKokoState(id);
    throw e;
  }
  return { id, name: args.name };
}

export function updateKokoState(
  project: ProjectDoc,
  args: {
    kokostate: string;
    name?: string;
    description?: string;
    fields?: FieldSpec[];
    role?: string;
    typeDefs?: string[];
    prefabImports?: PrefabImportSpec[];
  },
): NamedRef {
  const def = kokoOf(project, args.kokostate);
  if (def.builtin) throw new AgentError("Built-in の KokoState は変えられません");
  if (isPackageResourceId(def.id)) throw new AgentError("ライブラリの KokoState は変えられません");
  const name = args.name ?? def.name;
  const typeDefs = args.typeDefs ? typeDefIds(project, args.typeDefs) : def.typeDefs;
  const prefabImports = args.prefabImports
    ? toPrefabImports(project, def.id, args.prefabImports, def.prefabImports)
    : def.prefabImports;
  const { typeDefs: _old, prefabImports: _oldImports, ...rest } = def;
  project.updateKokoState({
    ...rest,
    name,
    ...(args.description !== undefined ? { description: args.description } : {}),
    fields: args.fields
      ? toFields(project, def.id, args.fields, def.fields, typeDefs, prefabImports)
      : def.fields,
    ...(args.role !== undefined ? { role: args.role } : {}),
    ...(typeDefs?.length ? { typeDefs } : {}),
    ...(prefabImports?.length ? { prefabImports } : {}),
  });
  return { id: def.id, name };
}

// 型の定義（ADR 0065）：名前を付けた型を TypeScript で書き、KokoState のフィールドの型から使う

export function typeDefDetail(project: ProjectDoc, ref: string) {
  const t = pick(project.typeDefs(), ref, "型の定義");
  return {
    id: t.id,
    name: t.name,
    code: project.code(t.id)?.toString() ?? "",
    usedBy: project
      .kokostates()
      .filter((k) => k.typeDefs?.includes(t.id))
      .map((k) => k.name),
  };
}

export function createTypeDef(project: ProjectDoc, args: { name: string; code: string }): NamedRef {
  return { id: project.addTypeDef(args.name, args.code), name: args.name };
}

export function updateTypeDef(
  project: ProjectDoc,
  args: { typedef: string; code?: string; name?: string },
): NamedRef {
  const t = pick(project.typeDefs(), args.typedef, "型の定義");
  project.transact(() => {
    if (args.name !== undefined) project.renameTypeDef(t.id, args.name);
    if (args.code !== undefined) {
      const text = project.code(t.id);
      if (!text) throw new AgentError("型の定義のコードが見つかりません");
      text.delete(0, text.length);
      text.insert(0, args.code);
    }
  });
  return { id: t.id, name: args.name ?? t.name };
}

export function createSystem(
  project: ProjectDoc,
  args: { name: string; code: string; output?: string; enable?: boolean },
): NamedRef {
  const id = project.addSystem(args.name, args.code);
  if (args.enable !== false) {
    const output = outputOf(project, args.output);
    project.updateOutput({ ...output, systems: [...output.systems, { id, enabled: true }] });
  }
  return { id, name: args.name };
}

export function updateSystem(
  project: ProjectDoc,
  args: { system: string; code?: string; name?: string },
): NamedRef {
  const s = pick(project.systems(), args.system, "System");
  project.transact(() => {
    if (args.name !== undefined) project.renameSystem(s.id, args.name);
    if (args.code !== undefined) {
      const text = project.code(s.id);
      if (!text) throw new AgentError("System のコードが見つかりません");
      text.delete(0, text.length);
      text.insert(0, args.code);
    }
  });
  return { id: s.id, name: args.name ?? s.name };
}

export function setOutputSystems(
  project: ProjectDoc,
  args: { output?: string; systems: { system: string; enabled?: boolean }[] },
): NamedRef {
  const output = outputOf(project, args.output);
  const systems = args.systems.map((s) => ({
    id: pick(readableSnapshot(project).systems, s.system, "System").id,
    enabled: s.enabled !== false,
  }));
  project.updateOutput({ ...output, systems });
  return { id: output.id, name: output.name };
}

export function createMaterial(
  project: ProjectDoc,
  args: { name: string; color?: string; roughness?: number; metalness?: number; map?: string },
): NamedRef {
  const map = args.map ? imageOf(project, args.map, "Material の画像") : undefined;
  const id = project.addMaterial(args.name, {
    ...(args.color ? { color: args.color } : {}),
    ...(args.roughness !== undefined ? { roughness: args.roughness } : {}),
    ...(args.metalness !== undefined ? { metalness: args.metalness } : {}),
    ...(map ? { map } : {}),
  });
  return { id, name: args.name };
}

export function updateMaterial(
  project: ProjectDoc,
  args: {
    material: string;
    name?: string;
    color?: string;
    roughness?: number;
    metalness?: number;
    map?: string | null;
  },
): NamedRef {
  const m = pick(project.materials(), args.material, "Material");
  const name = args.name ?? m.name;
  const map =
    args.map === undefined
      ? (m.map ?? null)
      : args.map === null
        ? null
        : imageOf(project, args.map, "Material の画像");
  project.updateMaterial({
    ...m,
    name,
    color: args.color ?? m.color,
    roughness: args.roughness ?? m.roughness,
    metalness: args.metalness ?? m.metalness,
    map,
  });
  return { id: m.id, name };
}

/** 素材を人と同じ置き場へ入れ、制作データの一覧に加える */
export async function importAsset(
  project: ProjectDoc,
  store: AssetStore,
  args: { name: string; contentType: string; data: string },
): Promise<NamedRef & { kind: AssetKind; contentType: string; size: number }> {
  const contentType = args.contentType.split(";")[0]?.trim() ?? "";
  const kind = ASSET_TYPES[contentType];
  if (!kind) throw new AgentError("GLB・PNG・JPEG・WebP・MP3・OGG・WAV のみ受け付けます");
  const bytes = Buffer.from(args.data, "base64");
  if (bytes.length === 0) throw new AgentError("素材の中身が空です");
  if (bytes.length > MAX_ASSET_BYTES) throw new AgentError("素材は 20MB までです");
  if (!assetBytesMatch(contentType, bytes))
    throw new AgentError("ファイルの中身が、指定した種類と違います");
  const name = args.name.trim();
  if (!name) throw new AgentError("素材の名前が空です");
  const id = await store.put(bytes, contentType);
  project.addAsset({ id, name, kind, contentType });
  return { id, name, kind, contentType, size: bytes.length };
}

type StatesIn = Record<string, Record<string, unknown>>;

export type EntityOp =
  | {
      op: "create";
      ref?: string;
      name: string;
      output?: string;
      parent?: string | null;
      states?: StatesIn;
    }
  | {
      op: "update";
      entity: string;
      name?: string;
      parent?: string | null;
      states?: StatesIn;
      removeStates?: string[];
    }
  | { op: "delete"; entity: string }
  | {
      op: "duplicate";
      entity: string;
      copies: {
        ref?: string;
        name?: string;
        position?: Vec3;
        rotation?: Vec3;
        scale?: Vec3;
      }[];
    };

export type ApplyItem =
  | { ok: true; op: "create" | "update" | "delete"; id: string; name: string; ref?: string }
  | {
      ok: true;
      op: "duplicate";
      id: string;
      name: string;
      copies: {
        id: string;
        name: string;
        entities: { id: string; name: string; parent: string | null }[];
      }[];
    }
  | { ok: false; op: EntityOp["op"]; error: string };

interface VEnt {
  id: string;
  name: string;
  parent: string | null;
  output: string;
  states: Record<string, Record<string, FieldValue>>;
  alive: boolean;
}

type Step =
  | {
      kind: "create";
      id: string;
      name: string;
      output: string;
      parent: string | null;
      states: Record<string, Record<string, FieldValue>>;
    }
  | {
      kind: "update";
      id: string;
      name?: string;
      parent?: string | null;
      states: Record<string, Record<string, FieldValue>>;
      remove: string[];
    }
  | { kind: "delete"; id: string };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function resolveLive(
  live: Map<string, VEnt>,
  refs: Map<string, string>,
  failedRefs: Set<string>,
  token: string,
): VEnt {
  if (failedRefs.has(token))
    throw new AgentError(`「${token}」は、先の操作が失敗したため使えません`);
  const refId = refs.get(token);
  if (refId) {
    const hit = live.get(refId);
    if (hit?.alive) return hit;
    throw new AgentError(`「${token}」は、先の操作が失敗したため使えません`);
  }
  const byId = live.get(token);
  if (byId?.alive) return byId;
  const hits = [...live.values()].filter((e) => e.alive && norm(e.name) === norm(token));
  if (hits.length === 1 && hits[0]) return hits[0];
  if (hits.length > 1)
    throw new AgentError(
      `Entity「${token}」が複数あります。ID で指してください: ${hits.map((h) => h.id).join(", ")}`,
    );
  throw new AgentError(`Entity「${token}」が見つかりません`);
}

function claimRef(ref: string | undefined, refs: Map<string, string>, failedRefs: Set<string>) {
  if (!ref) return;
  if (refs.has(ref) || failedRefs.has(ref))
    throw new AgentError(`別名「${ref}」はすでに使っています`);
}

function parentCycle(live: Map<string, VEnt>, id: string, parent: string | null): boolean {
  const seen = new Set<string>();
  let p = parent;
  while (p) {
    if (p === id) return true;
    if (seen.has(p)) return false;
    seen.add(p);
    const ent = live.get(p);
    if (!ent?.alive) return false;
    p = ent.parent;
  }
  return false;
}

/** 生きている子孫（自分は含まない）。幅優先 */
function liveDescendants(live: Map<string, VEnt>, id: string): VEnt[] {
  const root = live.get(id);
  if (!root?.alive) return [];
  const out: VEnt[] = [];
  const queue = [root];
  const seen = new Set<string>([id]);
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    for (const e of live.values()) {
      if (!e.alive || e.parent !== cur.id || seen.has(e.id)) continue;
      seen.add(e.id);
      out.push(e);
      queue.push(e);
    }
  }
  return out;
}

function killTree(live: Map<string, VEnt>, id: string) {
  for (const child of liveDescendants(live, id)) child.alive = false;
  const root = live.get(id);
  if (root) root.alive = false;
}

function copyRootName(base: string, taken: Set<string>): string {
  for (let n = 1; n < 1000; n++) {
    const extra = n === 1 ? " のコピー" : ` のコピー ${n}`;
    const room = 64 - extra.length;
    if (room < 1) break;
    const name = `${base.slice(0, room)}${extra}`;
    if (!taken.has(norm(name))) {
      taken.add(norm(name));
      return name;
    }
  }
  throw new AgentError("コピーの名前を付けられません");
}

function withPose(
  states: Record<string, Record<string, FieldValue>>,
  pose: { position?: Vec3; rotation?: Vec3; scale?: Vec3 },
): Record<string, Record<string, FieldValue>> {
  if (!pose.position && !pose.rotation && !pose.scale) return states;
  const next = structuredClone(states);
  const t = { ...(next[BUILTIN.Transform] ?? {}) };
  if (pose.position) t.position = pose.position;
  if (pose.rotation) t.rotation = pose.rotation;
  if (pose.scale) t.scale = pose.scale;
  next[BUILTIN.Transform] = t;
  return next;
}

function commitStep(project: ProjectDoc, step: Step) {
  if (step.kind === "create") {
    project.addEntity({
      id: step.id,
      output: step.output,
      name: step.name,
      parent: step.parent,
      states: step.states,
    });
    return;
  }
  if (step.kind === "delete") {
    if (project.entity(step.id)) project.removeEntity(step.id);
    return;
  }
  if (!project.entity(step.id)) return;
  if (step.name !== undefined) project.renameEntity(step.id, step.name);
  if (step.parent !== undefined) project.setParent(step.id, step.parent);
  for (const [koko, values] of Object.entries(step.states)) {
    if (!(koko in entityOf(project, step.id).states)) project.addState(step.id, koko, values);
    else for (const [f, v] of Object.entries(values)) project.setField(step.id, koko, f, v);
  }
  for (const koko of step.remove) project.removeState(step.id, koko);
}

/**
 * Entity をまとめて作る・変える・消す・複製する。
 * 先にすべて検証し、成功したものだけを一つの変更に入れる。失敗は結果に分け、ほかを戻さない。
 */
export function applyEntities(project: ProjectDoc, ops: EntityOp[]): ApplyItem[] {
  if (ops.length > MAX_ENTITY_OPS)
    throw new AgentError(`一度に変えられる操作は ${MAX_ENTITY_OPS} までです`);
  const live = new Map<string, VEnt>();
  for (const e of project.entities()) {
    live.set(e.id, {
      id: e.id,
      name: e.name,
      parent: e.parent,
      output: e.output,
      states: structuredClone(e.states),
      alive: true,
    });
  }
  const refs = new Map<string, string>();
  const failedRefs = new Set<string>();
  const results: ApplyItem[] = [];
  const steps: Step[] = [];
  let created = 0;

  const failRefs = (op: EntityOp) => {
    if (op.op === "create" && op.ref) failedRefs.add(op.ref);
    if (op.op === "duplicate") for (const c of op.copies) if (c.ref) failedRefs.add(c.ref);
  };

  for (const op of ops) {
    const saved = new Map([...live].map(([k, v]) => [k, structuredClone(v)] as const));
    const savedRefs = new Map(refs);
    const createdBefore = created;
    const stepsBefore = steps.length;
    try {
      if (op.op === "create") {
        claimRef(op.ref, refs, failedRefs);
        const output = outputOf(project, op.output);
        if (output.kind === "library") throw new AgentError("ライブラリには Entity を作れません");
        let parent: string | null = null;
        if (op.parent) {
          const p = resolveLive(live, refs, failedRefs, op.parent);
          if (p.output !== output.id)
            throw new AgentError("親は同じアウトプットの Entity にしてください");
          parent = p.id;
        }
        if (created + 1 > MAX_NEW_ENTITIES)
          throw new AgentError(`一度に作れる Entity は ${MAX_NEW_ENTITIES} までです`);
        const states = toStates(project, op.states ?? {});
        const id = newId("ent");
        live.set(id, { id, name: op.name, parent, output: output.id, states, alive: true });
        if (op.ref) refs.set(op.ref, id);
        created += 1;
        steps.push({ kind: "create", id, name: op.name, output: output.id, parent, states });
        results.push({
          ok: true,
          op: "create",
          id,
          name: op.name,
          ...(op.ref ? { ref: op.ref } : {}),
        });
      } else if (op.op === "update") {
        const e = resolveLive(live, refs, failedRefs, op.entity);
        let parent: string | null | undefined;
        if (op.parent !== undefined) {
          if (op.parent === null) parent = null;
          else {
            const p = resolveLive(live, refs, failedRefs, op.parent);
            if (p.output !== e.output)
              throw new AgentError("親は同じアウトプットの Entity にしてください");
            if (parentCycle(live, e.id, p.id)) throw new AgentError("自分の子孫を親にはできません");
            parent = p.id;
          }
        }
        const states = toStates(project, op.states ?? {});
        const remove = (op.removeStates ?? []).map((r) => kokoOf(project, r).id);
        if (op.name !== undefined) e.name = op.name;
        if (parent !== undefined) e.parent = parent;
        for (const [koko, values] of Object.entries(states)) {
          e.states[koko] = { ...(e.states[koko] ?? {}), ...values };
        }
        for (const koko of remove) delete e.states[koko];
        steps.push({ kind: "update", id: e.id, name: op.name, parent, states, remove });
        results.push({ ok: true, op: "update", id: e.id, name: e.name });
      } else if (op.op === "delete") {
        const e = resolveLive(live, refs, failedRefs, op.entity);
        killTree(live, e.id);
        steps.push({ kind: "delete", id: e.id });
        results.push({ ok: true, op: "delete", id: e.id, name: e.name });
      } else {
        const source = resolveLive(live, refs, failedRefs, op.entity);
        const kids = liveDescendants(live, source.id);
        if ([source, ...kids].some((entity) => project.findEntity(entity.id)?.instanceOf))
          throw new AgentError("インスタンスを含む枝の複製には duplicate_entity を使ってください");
        if (created + (1 + kids.length) * op.copies.length > MAX_NEW_ENTITIES)
          throw new AgentError(`一度に作れる Entity は ${MAX_NEW_ENTITIES} までです`);
        if (source.parent && !live.get(source.parent)?.alive)
          throw new AgentError("複製元の親がありません");
        const taken = new Set([...live.values()].filter((e) => e.alive).map((e) => norm(e.name)));
        const made: {
          id: string;
          name: string;
          entities: { id: string; name: string; parent: string | null }[];
        }[] = [];
        for (const copy of op.copies) {
          claimRef(copy.ref, refs, failedRefs);
          const rootName = copy.name ?? copyRootName(source.name, taken);
          if (copy.name) taken.add(norm(copy.name));
          const rootId = newId("ent");
          const map = new Map<string, string>([[source.id, rootId]]);
          const nodes: VEnt[] = [
            {
              id: rootId,
              name: rootName,
              parent: source.parent,
              output: source.output,
              states: withPose(structuredClone(source.states), copy),
              alive: true,
            },
          ];
          for (const kid of kids) {
            const id = newId("ent");
            map.set(kid.id, id);
            nodes.push({
              id,
              name: kid.name,
              parent: map.get(kid.parent ?? "") ?? rootId,
              output: kid.output,
              states: structuredClone(kid.states),
              alive: true,
            });
          }
          for (const node of nodes) {
            live.set(node.id, node);
            created += 1;
            steps.push({
              kind: "create",
              id: node.id,
              name: node.name,
              output: node.output,
              parent: node.parent,
              states: node.states,
            });
          }
          if (copy.ref) refs.set(copy.ref, rootId);
          made.push({
            id: rootId,
            name: rootName,
            entities: nodes.map((n) => ({ id: n.id, name: n.name, parent: n.parent })),
          });
        }
        const first = made[0];
        if (!first) throw new AgentError("複製するコピーがありません");
        results.push({ ok: true, op: "duplicate", id: first.id, name: first.name, copies: made });
      }
    } catch (e) {
      live.clear();
      for (const [k, v] of saved) live.set(k, v);
      refs.clear();
      for (const [k, v] of savedRefs) refs.set(k, v);
      created = createdBefore;
      steps.length = stepsBefore;
      failRefs(op);
      results.push({ ok: false, op: op.op, error: errText(e) });
    }
  }

  if (steps.length > 0) {
    project.transact(() => {
      for (const step of steps) commitStep(project, step);
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// 確かめる

/** 依存のライブラリの中身（エージェントの利用者の許可で取り出す。クライアントと同じ形） */
export async function resolvePackages(
  repos: RepoService | null,
  user: { id: string } | null,
  deps: readonly PackageDependency[],
): Promise<{ direct: Map<string, PackageResolution>; pool: PackageResolution[] }> {
  const direct = new Map<string, PackageResolution>();
  const below: PackageResolution[] = [];
  for (const dep of deps) {
    try {
      if (!repos) throw new Error("ライブラリを取り出せません");
      const got = await repos.packageVersion(user, dep.packageId, dep.version);
      if (got.contentHash !== dep.contentHash) {
        direct.set(dep.alias, {
          status: "unavailable",
          dependency: dep,
          message: `v${dep.version} の中身が、足したときと違います`,
        });
        continue;
      }
      direct.set(dep.alias, { status: "ready", dependency: dep, manifest: got.manifest });
      below.push(...got.dependencies);
    } catch (e) {
      direct.set(dep.alias, {
        status: "unavailable",
        dependency: dep,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return { direct, pool: [...direct.values(), ...below] };
}

const showDiagnostic = (d: Diagnostic) => ({
  severity: d.severity,
  code: d.code,
  message: d.message,
  subject: d.subject,
  ...(d.location ? { location: d.location } : {}),
  ...(d.detail ? { detail: d.detail } : {}),
});

/**
 * 作っている途中の問題：構造・参照・System の書き方と import・型の誤り
 * （スクリプトの実行時の問題は simulate で）。型の誤りがあっても simulate は動く。
 */
export async function check(
  project: ProjectDoc,
  packages: Map<string, PackageResolution>,
): Promise<ReturnType<typeof showDiagnostic>[]> {
  const snap = project.snapshot();
  const index = ResourcePathIndex.fromSnapshot(snap);
  // スクリプトとフィールドの型を確かめ、フィールドのスキーマを作る（ADR 0058・0065）
  const types = sharedTypeChecker().checkAll({
    snapshot: snap,
    packages,
    hostDeclarations: HOST_DECLARATIONS,
  });
  const schemas = project.prefabFieldSchemas(types.schemas);
  const readable = project.snapshotWithPackages(schemas);
  const out: Diagnostic[] = [
    ...checkProjectStructure(snap, index),
    ...checkProjectReferences(
      {
        ...readable,
        dependencies: [
          ...(snap.dependencies ?? []),
          ...reachablePackages(snap.dependencies, loadedPackages.get(project)).map(
            (r) => r.dependency,
          ),
        ],
      },
      schemas,
    ),
    ...checkFieldValues(readable, schemas),
  ];
  for (const s of snap.systems) {
    const compiled = compileSystem(s.id, s.code, index, packages);
    if (!compiled.ok) out.push(...compiled.diagnostics);
  }
  out.push(...types.diagnostics);
  return out.map(showDiagnostic);
}

export interface SimInput {
  at: number;
  action: string;
  phase?: "down" | "up";
  origin?: Vec3;
  direction?: Vec3;
}

/**
 * 試しに動かす：アウトプットを、手元（サーバー）の Simulation で決まった時間だけ動かし、
 * System の状態（止まった理由）・ログ・Entity の状態を返す。人の再生（Play）とは別で、誰にも見えない。
 */
export async function simulate(
  project: ProjectDoc,
  workspaceId: string,
  pool: PackageResolution[],
  args: {
    output?: string;
    seconds?: number;
    inputs?: SimInput[];
    watch?: string[];
    equip?: string[];
  },
) {
  setProjectPackages(project, pool);
  const output = outputOf(project, args.output);
  const seconds = Math.min(Math.max(args.seconds ?? 2, 0), MAX_SIM_SECONDS);
  const logs: LogEntry[] = [];
  const snapshot = project.snapshot();
  const sim = await Simulation.create(snapshot, output.id, {
    realm: `agent:${workspaceId}`,
    onLog: (l) => logs.push(l),
    packages: pool,
    schemas: projectSchemas(project),
  });
  try {
    // 道具（EquipmentTool）を、始める前にエージェントが装備する（撃つなどの入力は装備した道具に届く）
    for (const ref of args.equip ?? []) {
      const id = entityOf(project, ref).id;
      const tool = sim.world.get(id, BUILTIN.EquipmentTool);
      if (!tool) throw new AgentError(`「${ref}」は道具（EquipmentTool）ではありません`);
      tool.player = "agent";
    }
    const dt = 1 / 60;
    const inputs = [...(args.inputs ?? [])].sort((a, b) => a.at - b.at);
    const frames = Math.round(seconds / dt);
    for (let i = 0; i < frames; i++) {
      const t = i * dt;
      while (inputs[0] && inputs[0].at <= t) {
        const ev = inputs.shift() as SimInput;
        sim.input({
          action: ev.action,
          phase: ev.phase ?? "down",
          origin: ev.origin ?? [0, 1.6, 0],
          direction: ev.direction ?? [0, 0, -1],
          player: "agent",
          playerName: "エージェント",
        });
      }
      sim.step(dt);
    }
    const registry = project.registry();
    const watch = args.watch?.map((r) => entityOf(project, r).id);
    const matched = readableEntities(project).filter(
      (e) => "output" in e && e.output === output.id && (!watch || watch.includes(e.id)),
    );
    const entities = matched.slice(0, MAX_LISTED_ENTITIES).map((e) => ({
      id: e.id,
      name: e.name,
      states: Object.fromEntries(
        sim.world.statesOf(e.id).map((koko) => {
          const def = registry.get(koko);
          const values = sim.world.get(e.id, koko) ?? {};
          return [
            def?.name ?? koko,
            Object.fromEntries((def?.fields ?? []).map((f) => [f.name, values[f.id]])),
          ];
        }),
      ),
    }));
    return {
      output: output.name,
      seconds,
      systems: sim.systemStatus(),
      logs: logs.slice(-50),
      total: matched.length,
      truncated: matched.length > entities.length,
      entities,
    };
  } finally {
    sim.dispose();
  }
}

// ---------------------------------------------------------------------------
// 手引き

export function guide(): string {
  const sample = gunAndTargetSample();
  const shoot = sample.systems.find((s) => s.name === "Shoot")?.code ?? "";
  return [
    "# Tukurium で作るための手引き（エージェント向け）",
    "",
    "## 考え方",
    "- プロジェクトは、アウトプット（アイテム・ワールド・ライブラリ）と、その中の Entity の木でできている。",
    "- Entity には KokoState（続く状態。フィールドを持つ）を付ける。Transform・Mesh・Collider・RigidBody などは Built-in。",
    "- Collider が、プレイヤーと RigidBody の両方がぶつかる形。Mesh だけではすり抜ける。sensor が true なら押し返さず、当たったことだけが onCollision に届く。",
    "- Collider の shape が mesh（初期値）のときは Mesh の形。size が 0,0,0（初期値）のときは Mesh の大きさ。box / sphere / cylinder / capsule / plane と size で、見た目と別の当たり判定にできる。offset で中心からずらす。",
    "- RigidBody が無い Collider は動かない（壁・床・坂）。type は dynamic（重力で落ちる。初期値）/ kinematic（Transform に付いて動く）/ fixed。gravityScale を 0 にすると落ちない。高さ 0 の地面でも dynamic は止まる（原点からおよそ 200m の範囲）。",
    "- 物を 1 つの平面の中で動かす（スイカゲーム・ピンボールなど 2D 風の遊び）ときは、RigidBody の lockMoveX / lockMoveY / lockMoveZ（その軸へ動かさない）と lockRotateX / lockRotateY / lockRotateZ（その軸まわりに回さない）を true にする。XY 平面なら lockMoveZ・lockRotateX・lockRotateY。軸はワールドの軸で、dynamic のときだけ効く。System で毎フレーム位置を書き戻さない。",
    "- 街や地形では、歩かせたい床・止めたい壁・上れる坂に Collider を付ける。段差はおよそ 35cm までならプレイヤーが上れる。",
    "- 動きは System（TypeScript）で書く。System はアウトプットに入れて有効にすると動く。",
    '- KokoState は import して使う（例：import Gun from "./Gun.koko";、Built-in は @builtin/Transform.koko、ライブラリは @別名/...）。Query の with・without にも import した値を書く（"Gun" のような名前の文字列は使えない）。',
    "- Entity の値は e.get(Gun) で読み書きする。e.get() に渡せるのは、その System の query.with に書いた KokoState だけ。",
    "- 型の判定は厳しい（TypeScript の strict）。check が型エラーも返す（出どころ types）。型エラーがあっても simulate は動くが、直してから人に渡す。",
    "- 変更は、人の画面にそのまま届く。保存（コミット）は人が行う。エージェントは保存できない。",
    "",
    "## 進め方のおすすめ",
    "1. get_project で全体を見る。フィールドの値が要る Entity は get_entities でまとめて読む（世界座標も付く）。",
    "2. 足りない KokoState を create_kokostate で作り、Entity は apply_entities でまとめて作る・変える・消す・複製する。",
    "   - 同じ呼び出しの中では ref で親を指す。複製は画面の「中も含めて複製」と同じで、根の名前は「のコピー」が付く。",
    "   - 成功と失敗は操作ごとに分かれる。成功時は id と name が返る。",
    "3. 画像や GLB は import_asset で取り込み、create_material / update_material の map で材質に貼る。Mesh の model には GLB を、material には材質を、名前か ID で入れる。",
    "4. create_system で System を書く（既定でアウトプットに入り、有効になる）。",
    "5. check で問題を確かめ、simulate で試しに動かす。見た目は preview で、開いているブラウザの画面を指定した位置から撮る。",
    "   - simulate は total と truncated を返す。200 件を超えると、続きは含まれない。",
    "   - 銃などの道具（EquipmentTool）への入力（fire など）は、装備した人にだけ届く。simulate の equip に道具の Entity を渡すと、エージェントが装備した状態で始まる。",
    "   - preview は、人がワークスペースを開いている必要がある。再生中なら再生の画面、編集中なら制作データの見た目が写る。",
    "6. 終わったら、人に「保存してください」と伝える。",
    "",
    "## プレハブ",
    "- プレハブは、Entity・KokoState・System をまとめた部品。create_prefab で空から作るか、make_prefab_from_entity で子を含めて作る。変換後は、返ってきた moved の ID 対応と scriptMentions を読む。スクリプト内の ID は自動では変わらない。",
    "- get_prefab で中身を読み、create_entity の prefab で Entity を足す。update_entity / delete_entity には中の Entity の ID を渡す。いちばん上の Entity は消せない。update_prefab で名前・編集する場所・System・パラメータを変える。",
    "- place_prefab でアウトプットに何個でも置ける。プレハブの中身を変えると、同じプレハブから置いたものにも届く。ライブラリのプレハブの中身は変えられない。",
    "- get_project / get_entities には、展開した Entity の ID と、元のプレハブを表す origin が出る。update_entity で中のフィールド・親・並び順を変えられる。元の Entity や KokoState は消せない。duplicate_entity はインスタンスの複製も扱う。",
    "- revert_prefab_change で変更を一つずつ戻す。apply_prefab_instance は確認なしで変更をプレハブへ適用する。ライブラリのプレハブには適用できない。unpack_prefab_instance はつながりを切り、ふつうの Entity に戻す。",
    "- バリアント：元のプレハブと同じ中身で、一部だけを変えたプレハブ。create_variant で元のプレハブから作るか、save_instance_as_variant で、置いたインスタンスで変えた所から作る（元のプレハブは変わらず、そのインスタンスは、作ったバリアントのインスタンスになる）。元を直すと、バリアントで変えていない所に届く。",
    "- バリアントの中身：get_prefab の variantOf が元のプレハブ。entities には、元から来た Entity が「いちばん上の Entity の ID/元の Entity の ID」で出る。update_entity で値を変えると、バリアントの上書きになる（overrides に出る。revert_prefab_change で戻せる）。元から来た Entity と KokoState は消せない。create_entity の prefab で、バリアントだけの子を足せる。inheritedSystems と、params の inheritedFrom が付いたものは、元から受け継いだもので、バリアントでは変えられない。",
    "- バリアントのいちばん上の Entity に apply_prefab_instance を使うと、バリアントで変えた所を元のプレハブへ書き戻す（返り値の reach が、届いた所）。unpack_prefab_instance を使うと、元とのつながりを切る（元から来た中身を、バリアントの中へ写す）。置いたバリアントのインスタンスに unpack_prefab_instance を使うと、元のプレハブのインスタンスになる。",
    "- パラメータ（外から受け取る値）：update_prefab の params で、プレハブの中のフィールドを一つずつ指して名前を付ける（required で必須）。置いたインスタンスには set_prefab_params で名前ごとに値を入れる。必須のパラメータが空のインスタンスは check で問題になる。いちばん上の Entity の Transform を指すパラメータは、インスタンスの置き方（作る場所）になる。",
    '- スクリプトから作る・消す：System で `import Bullet from "./Bullet.prefab";`（パスは get_project の prefabs の path）と書き、`const b = Prefab.spawn(Bullet, { Speed: 20 });` で作る。渡せるのはパラメータだけで、名前・型・必須の抜けは型エラーになる。作れないと undefined が返るので確かめて使う。消すのは `Prefab.destroy(b)`（Prefab.spawn で作ったものだけ）。作ったインスタンスは、同じ呼び出しの中で Query に合えばハンドラが呼ばれる。',
    "- 作れるのは、その System が依存でたどれるプレハブ（import したもの・フィールドの値に入れたものなど）だけ。実行中に作れる Entity は、置いた物ごとに 1000 個まで。プレハブの System は、アウトプットにインスタンスがなくても、作ったインスタンスで動く。",
    "- プレハブを型で持つフィールド：create_kokostate / update_kokostate の prefabImports でプレハブを import すると、フィールドの型の文に `Bullet | undefined`（プレハブ型。値はプレハブの ID で、そのプレハブかパラメータの合うバリアントだけ）、`InstanceOf<Bullet> | undefined`（インスタンス型。制作データではいつも undefined で、実行中に Prefab.spawn で作ったものを入れる）と書ける。",
    "- world.spawn / world.destroy は非推奨（エディタで打ち消し線）。代わりに Prefab.spawn / Prefab.destroy を使う。ID や名前の文字で Entity を指す world.get / world.set / world.getState などもいずれ外すので、Query の e.get(X) で読み書きできるときは、そちらを使う（代わりの書き方がまだないものは、今は使ってよい）。",
    "",
    `## KokoState の役割（role）: ${KOKO_ROLES.map((r) => `${r.id}=${r.label}`).join(", ")}`,
    "## フィールドの型",
    `- 一覧の名前：${FIELD_TYPES.join(", ")}。`,
    '- または TypeScript の型の文。例：`{ suit: string; rank: number }[]`（レコードのリスト）、`Record<string, number>`（マップ）、`"easy" | "hard"`（選択肢）、`EntityRef | undefined`。',
    "- 保存できる型だけを書ける：数・文字・真偽・bigint・undefined・リテラル・リスト・タプル・レコード・`Record<string, V>`・`Map`・`Set`・`Date`・`Vec3`・`Color`・参照。関数やクラスは型エラーになる。「なし」は undefined（null は型に書けない）。",
    "- 参照の型：`EntityRef`・`MaterialRef`・`TextureRef`・`ModelRef`・`AudioRef`、Entity についた KokoState を指す `KokoStateRef<Health>`、そのフィールドを指す `FieldRef<number>`（`<>` を省くと、どれでも指せる）。System からは `world.getState(ref)`・`world.setState(ref, values)`・`world.getField(ref)`・`world.setField(ref, value)` で、指す先を読み書きする。",
    '- 名前を付けた型（`Card` など）は、型の定義に書く：create_typedef で `export type Card = { ... };` を作り、KokoState の typeDefs にその型の定義を入れると、フィールドの型の文で `Card[]` と書ける。System からは `import type { Card } from "./Cards.types";`（パスは get_project の typeDefs の path）。',
    "- 初期値を省くと、型の空の値になる（「なし」にできる型は undefined、数は 0、リスト・マップは空）。",
    "",
    "## 値の渡し方（フィールドの値・初期値）",
    "- ふつうの JSON で渡す。数は数、リストは配列、レコードと `Record<string, V>` はオブジェクト。",
    "- JSON で表せない値は、`$t` のキーを持つオブジェクトで渡す（読むときも、この形で返る）：",
    '  - なし：`{"$t":"undefined"}`（渡すときは null でもよい）',
    '  - 日時：`{"$t":"Date","v":"2026-01-02T03:04:05.000Z"}`',
    '  - Map：`{"$t":"Map","v":[["a",1],["b",2]]}`、Set：`{"$t":"Set","v":["a","b"]}`',
    '  - 大きな整数：`{"$t":"bigint","v":"123"}`、数の NaN・Infinity：`{"$t":"number","v":"NaN"}`',
    "- 参照は、入れ子の中でも、ID でも一意な名前でも渡せる（保存されるのは ID）。",
    '  - KokoState の参照：`{"entity":"的1","koko":"Target"}`。フィールドの参照：`{"entity":"的1","koko":"Target","field":"hp"}`。',
    "- 型に合わない値は、どこが合わないかを付けて断る。",
    "",
    "## System の書き方（見本：サンプル「銃と的」の Shoot）",
    "```ts",
    shoot.trim(),
    "```",
    "",
    "## Host API（System から使える world.* などの型）",
    "```ts",
    hostApiDeclarations(),
    "```",
  ].join("\n");
}

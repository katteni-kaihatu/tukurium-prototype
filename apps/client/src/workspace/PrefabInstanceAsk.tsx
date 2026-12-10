import { type PrefabInstancePlan, usersOf } from "@tukurium/repo-model";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePanelPopover } from "../panels/popover";
import { useCanEdit, useProject } from "./hooks";
import styles from "./PrefabFromEntityAsk.module.css";
import { useWorkspace } from "./store";
import ui from "./ui.module.css";
import { useDependencyGraph } from "./useProblems";

export type PrefabInstanceAction = "apply" | "unpack" | "variant";

/**
 * インスタンスの変更を適用する前、またはつながりを切る前に、変更内容を見せる。
 * 「バリアントとして保存」（ADR 0085）は、適用の確認に、名前の入力を足したもの。
 */
export function PrefabInstanceAsk({
  entityId,
  action,
  anchor,
  onClose,
  onDone,
}: {
  entityId: string;
  action: PrefabInstanceAction;
  anchor: HTMLElement;
  onClose: () => void;
  onDone: () => void;
}) {
  const project = useProject();
  const rev = useWorkspace((s) => s.rev);
  const schemas = useWorkspace((s) => s.fieldSchemas);
  const canEdit = useCanEdit();
  const [error, setError] = useState<string | null>(null);
  // バリアントの名前。初めの値は、インスタンスの名前（ほかのプレハブと重なるなら「<元の名前>のバリアント」）
  const [variantName, setVariantName] = useState(() =>
    action === "variant" ? project.variantNameForInstance(entityId) : "",
  );
  // 確認中に共同編集で中身が変わっても、表示済みの ID を使い続ける。
  const ids = useRef<Record<string, string>>({});
  // biome-ignore lint/correctness/useExhaustiveDependencies: rev は制作データが変わった合図
  const result = useMemo(() => {
    const options = { schemas, ids: ids.current };
    const made =
      action === "apply"
        ? project.planApplyPrefabInstance(entityId, options)
        : action === "variant"
          ? project.planSaveInstanceAsVariant(entityId, variantName, options)
          : project.planUnpackPrefabInstance(entityId, options);
    if (made.ok) ids.current = { ...ids.current, ...made.plan.ids };
    return made;
  }, [project, rev, schemas, entityId, action, variantName]);

  const box = useRef<HTMLDivElement>(null);
  const { container, style } = usePanelPopover(anchor, box, "start", 6);
  useLayoutEffect(() => {
    const close = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (anchor.contains(target) || box.current?.contains(target)) return;
      onClose();
    };
    window.addEventListener("pointerdown", close, true);
    return () => window.removeEventListener("pointerdown", close, true);
  }, [anchor, onClose]);

  const name = project.findEntity(entityId)?.name ?? "Entity";
  const graph = useDependencyGraph();
  /** 開いているバリアントの、いちばん上の Entity（ADR 0085）：適用は元への書き戻し、戻すは元とのつながりを切ること */
  const top = project.prefabEntity(entityId);
  const variantTop = !!top && project.prefab(top.prefab)?.root === entityId;
  const label =
    action === "apply"
      ? variantTop
        ? "元のプレハブに適用"
        : "プレハブに適用"
      : action === "variant"
        ? "バリアントとして保存"
        : variantTop
          ? "元とのつながりを切る"
          : "ふつうの Entity に戻す";
  const heading =
    action === "unpack" && variantTop
      ? `「${name}」の、元とのつながりを切る`
      : `「${name}」を${label}`;
  /** インスタンスで変えたことを、プレハブへ移す形（適用・バリアントとして保存） */
  const moving = action !== "unpack";
  const plan: PrefabInstancePlan | null = result.ok ? result.plan : null;
  /** 確認のはじめの説明 */
  const lead = (plan: PrefabInstancePlan) =>
    action === "variant"
      ? `「${plan.variant?.baseName ?? plan.prefabName}」を元にした新しいプレハブ（バリアント）を作り、このインスタンスで変えた所を移します。元のプレハブは変わりません。このインスタンスは、作ったバリアントのインスタンスになります。名前・親・並び順・場所・向き・大きさは、そのままです。`
      : action === "apply"
        ? variantTop
          ? `このバリアントで変えた所（上書き・場所・向き・大きさ・足した Entity・System・「維持」の印）を、元のプレハブ「${plan.prefabName}」に書き戻します。書き戻したあと、このバリアントは元と同じ中身になります。パラメータは、このバリアントに残ります。`
          : "このインスタンスで変えた所をプレハブに書き戻し、ほかのインスタンスにも反映します。適用した上書きは消えます。このインスタンスの名前・親・並び順・場所・向き・大きさは、そのままです。"
        : variantTop
          ? `元のプレハブ「${plan.prefabName}」から来た中身を、このプレハブの中の Entity として写し、つながりを切ります。あとで「${plan.prefabName}」を変えても反映されません。見た目と、パラメータの名前・型は変わりません。`
          : "いまの中身を残して、このプレハブとのつながりを切ります。あとでプレハブを変えても反映されません。中にある別のプレハブのインスタンスは、そのまま残ります。";
  /** 適用・書き戻しが届く所 */
  const reachNote = (plan: PrefabInstancePlan) => {
    const reach = plan.reach;
    if (!reach) return null;
    if (reach.instances + reach.variants.length === 0)
      return `「${plan.prefabName}」を使っている所は、ほかにありません。`;
    const names = reach.variants
      .slice(0, 3)
      .map((v) => `「${v}」`)
      .join("");
    const more = reach.variants.length > 3 ? ` ほか ${reach.variants.length - 3} 個` : "";
    return `「${plan.prefabName}」を使っている所に反映します：インスタンス ${reach.instances} 個、バリアント ${reach.variants.length} 個${
      reach.variants.length > 0 ? `（${names}${more}）` : ""
    }。そこで上書きしている所は、そのままです。`;
  };
  const importing = plan
    ? graph
      ? usersOf(graph, { kind: "prefab", id: plan.owner.id }).filter((u) => u.kind === "system")
          .length
      : 0
    : 0;
  const registry = project.registry();
  const fieldLabel = (koko: string, field: string) => {
    const def = registry.get(koko);
    return `${def?.name ?? koko}.${def?.fields.find((f) => f.id === field)?.name ?? field}`;
  };
  const hasChanges =
    plan !== null &&
    (plan.changes.length > 0 || plan.moved.length > 0 || plan.keepMoved.length > 0);

  const run = () => {
    if (!canEdit) return;
    try {
      setError(null);
      const options = { schemas, ids: ids.current };
      if (action === "apply") project.applyPrefabInstance(entityId, options);
      else if (action === "variant") {
        const made = project.saveInstanceAsVariant(entityId, variantName, options).variant;
        // 作ったバリアントを、リソースの詳細に出す
        if (made)
          useWorkspace.setState({
            resourceDetail: { kind: "prefab", id: made.id },
            resourceDetailOpen: true,
          });
      } else project.unpackPrefabInstance(entityId, options);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return createPortal(
    <div
      ref={box}
      className={styles.ask}
      role="dialog"
      aria-label={heading}
      style={style}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <b className={styles.title}>{heading}</b>
      {action === "variant" && (
        <label className={ui.field}>
          <span className={ui.label}>バリアントの名前</span>
          <input
            className={ui.input}
            aria-label="バリアントの名前"
            value={variantName}
            onChange={(e) => setVariantName(e.target.value)}
          />
        </label>
      )}
      {!plan ? (
        <p className={ui.error}>{result.ok ? "" : result.reason}</p>
      ) : (
        <>
          <p className={ui.muted}>{lead(plan)}</p>

          {action === "apply" && plan.reach && <p className={ui.notice}>{reachNote(plan)}</p>}
          {plan.cut && (
            <p className={ui.notice}>
              切ったあと、このプレハブは「{plan.cut.baseName}
              」のプレハブ型・インスタンス型に当てはまらなくなります
              {plan.cut.still ? `（「${plan.cut.still}」の型には、当てはまったままです）` : ""}。「
              {plan.cut.baseName}」の型のフィールドに入れている所は {plan.cut.fields}{" "}
              か所、このプレハブを import している System は {importing}{" "}
              個です。これらは、あとで問題や型エラーになることがあります。
            </p>
          )}

          <section className={styles.part} aria-label="変更する所">
            <h4 className={styles.heading}>変更する所（{plan.changes.length} か所）</h4>
            {plan.changes.length === 0 ? (
              <p className={ui.muted}>
                {action === "variant"
                  ? "移す上書きはありません。元と同じ中身のバリアントを作ります。"
                  : action === "apply"
                    ? "適用する上書きはありません。"
                    : "つながりを切ります。"}
              </p>
            ) : (
              <ul className={styles.list}>
                {plan.changes.map((change) => (
                  <li key={`${change.entity}:${change.kind}:${change.detail}`}>
                    <span>「{change.name}」</span>
                    <span>{change.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {plan.moved.length > 0 && (
            <section className={styles.part} aria-label="ID が変わる Entity">
              <h4 className={styles.heading}>ID が変わる Entity（{plan.moved.length} 個）</h4>
              <ul className={styles.list}>
                {plan.moved.map((moved) => (
                  <li key={moved.from}>
                    <span>{moved.name}</span>
                    <code className={styles.ids} title="いまの ID → 変更後の ID">
                      {moved.from} → {moving ? moved.expanded : moved.to}
                    </code>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {plan.rewrites.length > 0 && (
            <section className={styles.part} aria-label="書き換える参照">
              <h4 className={styles.heading}>書き換える参照（{plan.rewrites.length} か所）</h4>
              <ul className={styles.list}>
                {plan.rewrites.map((rewrite) => (
                  <li
                    key={`${rewrite.entity}:${rewrite.koko}:${rewrite.field}:${rewrite.targets.map((t) => t.from).join(",")}`}
                  >
                    <span>
                      「{rewrite.entityName}」の {fieldLabel(rewrite.koko, rewrite.field)}
                    </span>
                    {rewrite.targets.map((target) => (
                      <code key={target.from} className={styles.ids}>
                        {target.from} → {target.to}
                      </code>
                    ))}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {plan.keepMoved.length > 0 && (
            <section className={styles.part} aria-label="移す維持の印">
              <h4 className={styles.heading}>移す「維持」の印（{plan.keepMoved.length} 個）</h4>
              <ul className={styles.list}>
                {plan.keepMoved.map((mark) => (
                  <li key={`${mark.from.entity}:${mark.from.koko}:${mark.from.field}`}>
                    <span>{fieldLabel(mark.from.koko, mark.from.field)}</span>
                    <code className={styles.ids}>
                      {mark.from.entity} → {mark.to.entity}
                    </code>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {plan.warnings.length > 0 && (
            <section className={styles.part} aria-label="注意点">
              <h4 className={styles.heading}>注意点</h4>
              <ul className={styles.list}>
                {plan.warnings.map((warning) => (
                  <li key={warning} className={ui.notice}>
                    {warning}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      {error && <p className={ui.error}>{error}</p>}
      <div className={styles.buttons}>
        <button type="button" className={ui.btn} onClick={onClose}>
          {plan ? "やめる" : "閉じる"}
        </button>
        {plan && (
          <button
            type="button"
            className={ui.btnPrimary}
            disabled={!canEdit || (action === "apply" && !hasChanges)}
            onClick={run}
          >
            {label}
          </button>
        )}
      </div>
    </div>,
    container,
  );
}

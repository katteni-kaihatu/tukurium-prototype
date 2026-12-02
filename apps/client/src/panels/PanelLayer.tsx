import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as THREE from "three";
import type { SessionEngine } from "../session/SessionEngine";
import { useWorkspace } from "../workspace/store";
import { PANEL_METERS_PER_PX, type PanelTransform } from "./PanelSpace";
import styles from "./Panels.module.css";
import {
  type CanvasView,
  canvasView,
  hostTransform,
  installCanvasControls,
  toCanvas,
  toScreen,
  usePanelCanvas,
} from "./panelCanvas";

export interface PanelPlacement {
  /** 左端からの位置（px）。right を指定した場合は無視する */
  x?: number;
  /** 右端からの位置（px） */
  right?: number;
  y: number;
  width: number;
  /**
   * 高さ（px）。指定すると、中身の量では変わらない。
   * 省略したパネルは、中身に合わせて高さが変わる（画面からはみ出さない上限まで）。
   */
  height?: number;
}

/** これより小さくはできない。タイトルと、中身が少し残る大きさ。 */
let front = 10;
const MIN_PANEL_WIDTH = 280;
const MIN_PANEL_HEIGHT = 160;
/** ドラッグで際限なく大きくならないようにする上限 */
const MAX_PANEL_WIDTH = 2000;
const MAX_PANEL_HEIGHT = 1600;

/**
 * ページ（最大化したパネル）を出している間の重なりの底上げ。左上の札（z-index 1000000）と
 * 左の欄より上にページを重ね、ページの前に出したウィンドウは、さらにその上に置く。
 */
const PAGE_LAYER = 1000001;

/** 重なりの順を最前面にする */
function raise(el: HTMLElement) {
  el.dataset.front = String(++front);
  applyLayer(el);
}

function applyLayer(el: HTMLElement) {
  const base = Number(el.dataset.front) || 0;
  el.style.zIndex = String(base + (el.dataset.overPage !== undefined ? PAGE_LAYER : 0));
}

export interface PanelSpec {
  id: string;
  title: string;
  render: () => ReactNode;
  initial: PanelPlacement;
  /** タイトルバーに並べる操作 */
  actions?: ReactNode;
  /** この値が変わったらパネルを最前面に出す（コードを開いたときのエディタなど） */
  focusKey?: string | number | null;
  onClose?: () => void;
  /** 開き直したとき、画面内に呼び戻す */
  recallKey?: number;
  /** ウィンドウ全体のキー入力を空間操作へ流さない */
  containKeys?: boolean;
  hidden?: boolean;
  onActivate?: () => void;
  /** 付属パネル。本体の右にくっつき、本体と一緒に動く（2D でも 3D でも）。閉じずに折りたたむ */
  drawer?: PanelDrawerSpec;
  /**
   * 最大化している（ページ）。画面に固定し、左のメニューと右の欄を避けて広げる。
   * 左上の札と左の欄の上に重ねる。
   * キャンバスの拡大・縮小は効かせない。元の位置と大きさは覚えておき、戻すとそこに戻る。
   */
  maximized?: boolean;
  /** 渡すと、タイトルバーに最大化・元の大きさに戻すボタンを出す */
  onToggleMaximize?: () => void;
}

/**
 * 付属パネル（ADR 0044）。本体のパネルの入れ物の中に描くので、位置も大きさの基準も本体に従う。
 * ピンも × もなく、開く・折りたたむだけ。折りたたむと、本体の横に縦長のつまみが残る。
 */
export interface PanelDrawerSpec {
  title: string;
  width: number;
  open: boolean;
  onToggle: (open: boolean) => void;
  render: () => ReactNode;
}

interface PanelState {
  /** true：画面に固定（2D 表示）、false：空間に置く（3D 表示） */
  pinned: boolean;
  /** 2D のときの位置。画面ではなく、パネルが乗っているキャンバスの上の座標（ADR 0081） */
  x: number;
  y: number;
  /** 中身に合わせて高さが変わるときの上限（キャンバスの px）。置いた・動かしたときの画面の下端まで */
  maxHeight: number;
  width: number;
  /** null の間は中身の高さ。一度大きさを変えたら、その高さで固定する */
  height: number | null;
  transform: PanelTransform | null;
}

/** 左のナビゲーションと上のセッションバーを避ける、画面の作業領域。 */
export function panelViewportInsets() {
  if (typeof window === "undefined") return { left: 16, top: 80 };
  const vars = getComputedStyle(document.documentElement);
  return {
    left: Number.parseFloat(vars.getPropertyValue("--app-content-left")) || 16,
    top: Number.parseFloat(vars.getPropertyValue("--app-panel-top")) || 80,
  };
}

/** 画面の下端までの高さを、キャンバスの px で */
function heightLimit(y: number, view: CanvasView): number {
  const vh = typeof window === "undefined" ? 800 : window.innerHeight;
  return Math.max(MIN_PANEL_HEIGHT, (vh - toScreen(view, 0, y).y - 16) / view.scale);
}

/** 開いたときの位置と大きさ。画面の上で決めてから、いまのキャンバスの見え方で座標に直す */
const initialState = (spec: PanelSpec, view: CanvasView): PanelState => {
  const { x, right, y, width, height } = spec.initial;
  const vw = typeof window === "undefined" ? 1280 : window.innerWidth;
  const insets = panelViewportInsets();
  const availableWidth = Math.min(width, Math.max(MIN_PANEL_WIDTH, vw - insets.left - 8));
  const left = Math.max(
    insets.left,
    Math.min(
      right !== undefined ? vw - right - availableWidth : (x ?? insets.left),
      vw - MIN_PANEL_WIDTH - 8,
    ),
  );
  const fittedWidth = Math.min(availableWidth, Math.max(MIN_PANEL_WIDTH, vw - left - 8));
  const top = Math.max(y, insets.top);
  const at = toCanvas(view, left, top);
  return {
    pinned: true,
    x: at.x,
    y: at.y,
    maxHeight: heightLimit(at.y, view),
    width: fittedWidth,
    height: height == null ? null : fitOnScreen(fittedWidth, height, at.x, at.y, true, view).height,
    transform: null,
  };
};

/**
 * 最小・最大のなかに収める。画面に固定しているときは、右下が画面の中に残るようにする。
 * x, y と大きさはキャンバスの座標で、画面の端はいまの見え方で座標に直して比べる。
 */
function fitOnScreen(
  width: number,
  height: number,
  x: number,
  y: number,
  pinned: boolean,
  view: CanvasView,
): { width: number; height: number } {
  let maxW = MAX_PANEL_WIDTH;
  let maxH = MAX_PANEL_HEIGHT;
  if (pinned && typeof window !== "undefined") {
    const at = toScreen(view, x, y);
    const roomW = (window.innerWidth - at.x - 8) / view.scale;
    const roomH = (window.innerHeight - at.y - 8) / view.scale;
    maxW = Math.min(maxW, Math.max(MIN_PANEL_WIDTH, roomW));
    maxH = Math.min(maxH, Math.max(MIN_PANEL_HEIGHT, roomH));
  }
  return {
    width: Math.round(Math.min(maxW, Math.max(MIN_PANEL_WIDTH, width))),
    height: Math.round(Math.min(maxH, Math.max(MIN_PANEL_HEIGHT, height))),
  };
}

/**
 * パネルを 2D（画面に固定）と 3D（空間に置く）で切り替えて表示する。
 * 中身は React のポータルで 1 つの DOM 要素に描き、その要素を 2D の層と空間の間で移すので、
 * 切り替えても入力中の内容やスクロール位置が保たれる。
 */
export function PanelLayer({
  engine,
  panels,
  hidden = false,
}: {
  engine?: SessionEngine | null;
  panels: PanelSpec[];
  hidden?: boolean;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const elements = useRef(new Map<string, HTMLDivElement>());
  const specs = useRef(panels);
  specs.current = panels;
  const [states, setStates] = useState<Record<string, PanelState>>({});

  const elementFor = (id: string): HTMLDivElement => {
    let el = elements.current.get(id);
    if (!el) {
      const created = document.createElement("div");
      created.className = styles.host ?? "";
      // 他の人へ位置と大きさを送るときに探す（WorkspacePanels の usePublishPanels）
      created.dataset.panelId = id;
      // 触ったパネルを最前面に出す
      created.addEventListener("pointerdown", () => {
        raise(created);
        specs.current.find((p) => p.id === id)?.onActivate?.();
      });
      created.addEventListener("focusin", () => {
        raise(created);
        specs.current.find((p) => p.id === id)?.onActivate?.();
      });
      raise(created);
      elements.current.set(id, created);
      el = created;
    }
    return el;
  };

  // まだ動かしていないパネルの最初の位置。開いた時点の見え方で決め、あとでキャンバスを動かしても変えない
  const initials = useRef(new Map<string, PanelState>());
  const initialOf = (spec: PanelSpec): PanelState => {
    let st = initials.current.get(spec.id);
    if (!st) {
      st = initialState(spec, canvasView());
      initials.current.set(spec.id, st);
    }
    return st;
  };
  const stateOf = (spec: PanelSpec): PanelState => states[spec.id] ?? initialOf(spec);
  const initialRef = useRef(initialOf);
  initialRef.current = initialOf;
  /** 2D で置いているパネルのキャンバスの位置（キャンバスを動かしたとき、描き直さずに変形だけ直す） */
  const flat = useRef(new Map<string, { x: number; y: number }>());
  const recallKeys = useRef(new Map<string, number>());
  const focusKeys = useRef(new Map<string, PanelSpec["focusKey"]>());

  // 状態に合わせて要素を 2D の層か空間に置く
  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const ids = new Set(panels.map((p) => p.id));
    // 閉じたパネルを片付ける
    for (const [id, el] of elements.current) {
      if (ids.has(id)) continue;
      engine?.panels.remove(id);
      el.remove();
      elements.current.delete(id);
      initials.current.delete(id);
      flat.current.delete(id);
    }
    const view = canvasView();
    // ページを出している間は、この層のパネルをまとめて札と左の欄より上に上げる
    const pageShown = !hidden && panels.some((p) => p.maximized && !p.hidden);
    for (const p of panels) {
      const st = stateOf(p);
      const el = elementFor(p.id);
      if (pageShown) el.dataset.overPage = "";
      else delete el.dataset.overPage;
      applyLayer(el);
      if (p.focusKey !== undefined && focusKeys.current.get(p.id) !== p.focusKey) {
        focusKeys.current.set(p.id, p.focusKey);
        raise(el);
      }
      el.style.width = `${st.width}px`;
      el.style.height = st.height == null ? "" : `${st.height}px`;
      const concealed = hidden || p.hidden;
      el.style.display = concealed ? "none" : "";
      if (p.maximized) {
        // 置き場所と大きさは CSS（data-maximized）で決める
        engine?.panels.remove(p.id);
        if (el.parentElement !== overlay) overlay.appendChild(el);
        el.style.left = "";
        el.style.top = "";
        el.style.width = "";
        el.style.height = "";
        el.style.transform = "";
        el.dataset.mode = "2d";
        el.dataset.maximized = "";
        flat.current.delete(p.id);
        continue;
      }
      delete el.dataset.maximized;
      if (concealed || !engine || st.pinned || !st.transform) {
        engine?.panels.remove(p.id);
        if (el.parentElement !== overlay) overlay.appendChild(el);
        el.style.left = `${st.x}px`;
        el.style.top = `${st.y}px`;
        el.style.transform = hostTransform(view, st.x, st.y);
        el.dataset.mode = "2d";
        flat.current.set(p.id, { x: st.x, y: st.y });
      } else {
        el.style.left = "";
        el.style.top = "";
        el.style.transform = "";
        el.dataset.mode = "3d";
        flat.current.delete(p.id);
        engine.panels.place(p.id, el, st.transform);
      }
    }
  });

  // 空間に置いたパネルを最大化したら、画面に戻す（元の大きさに戻しても空間には戻さない）
  useLayoutEffect(() => {
    const lifted = panels.filter((p) => p.maximized && states[p.id] && !states[p.id]?.pinned);
    if (!lifted.length) return;
    setStates((prev) => {
      const next = { ...prev };
      for (const p of lifted) {
        const st = prev[p.id];
        if (st) next[p.id] = { ...st, pinned: true };
      }
      return next;
    });
  }, [panels, states]);

  // キャンバスを動かす・拡大縮小する操作。見え方が変わったら、2D のパネルの変形だけを直す
  useLayoutEffect(() => {
    const off = installCanvasControls();
    const unsubscribe = usePanelCanvas.subscribe((view) => {
      for (const [id, at] of flat.current) {
        const el = elements.current.get(id);
        if (el) el.style.transform = hostTransform(view, at.x, at.y);
      }
    });
    return () => {
      unsubscribe();
      off();
    };
  }, []);

  useLayoutEffect(() => {
    // 右ドラッグで動かした置き場所を覚える（覚えないと、次の描画で元の場所に戻る）
    const unsubscribe = engine?.panels.subscribeMoved((id, transform) =>
      setStates((prev) => {
        const st = prev[id];
        return st ? { ...prev, [id]: { ...st, transform } } : prev;
      }),
    );
    return () => {
      unsubscribe?.();
      for (const id of elements.current.keys()) engine?.panels.remove(id);
    };
  }, [engine]);

  useLayoutEffect(() => {
    const recalled = panels.filter(
      (p) => p.recallKey !== undefined && recallKeys.current.get(p.id) !== p.recallKey,
    );
    if (!recalled.length) return;
    for (const p of recalled) recallKeys.current.set(p.id, p.recallKey as number);
    setStates((prev) => {
      const next = { ...prev };
      const view = canvasView();
      const s = view.scale;
      for (const p of recalled) {
        const st = prev[p.id] ?? initialRef.current(p);
        const insets = panelViewportInsets();
        // 画面の上で、作業領域の中に入るよう寄せてから、キャンバスの座標に戻す
        const at = toScreen(view, st.x, st.y);
        const sx = Math.max(
          insets.left,
          Math.min(at.x, window.innerWidth - MIN_PANEL_WIDTH * s - 8),
        );
        const sy = Math.max(
          insets.top,
          Math.min(at.y, window.innerHeight - MIN_PANEL_HEIGHT * s - 8),
        );
        const { x, y } = toCanvas(view, sx, sy);
        const actualHeight =
          (elements.current.get(p.id)?.getBoundingClientRect().height || 560 * s) / s;
        const size = fitOnScreen(st.width, st.height ?? actualHeight, x, y, true, view);
        next[p.id] = {
          ...st,
          ...size,
          height: st.height == null ? null : size.height,
          x,
          y,
          maxHeight: heightLimit(y, view),
          pinned: true,
        };
      }
      return next;
    });
  }, [panels]);

  // Resources から開いたコードと詳細は、そのパネルと同じ置き方（2D か 3D）で出す
  const editorPlace = useWorkspace((s) => s.editorPlace);
  const detailPlace = useWorkspace((s) => s.detailPlace);
  useLayoutEffect(() => {
    if (!engine) return;
    const jobs: { id: string; mode: "2d" | "3d"; key: "editorPlace" | "detailPlace" }[] = [];
    if (editorPlace) jobs.push({ id: "ws-editor", mode: editorPlace.mode, key: "editorPlace" });
    if (detailPlace) jobs.push({ id: "ws-detail", mode: detailPlace.mode, key: "detailPlace" });
    const ready = jobs.filter((job) => panels.some((p) => p.id === job.id));
    if (ready.length === 0) return;
    setStates((prev) => {
      let next = prev;
      for (const job of ready) {
        const spec = panels.find((p) => p.id === job.id);
        if (spec)
          next = placeLike(next, spec, job.mode, engine, elements.current, initialRef.current);
      }
      return next;
    });
    const clear: { editorPlace?: null; detailPlace?: null } = {};
    for (const job of ready) clear[job.key] = null;
    useWorkspace.setState(clear);
  }, [editorPlace, detailPlace, panels, engine]);

  const togglePin = useCallback(
    (spec: PanelSpec) => {
      if (!engine) return;
      const id = spec.id;
      // 画面上でいまパネルがある位置の先に置く（どのパネルも正面の同じ場所に重なると、
      // 後ろのパネルがクリックを受け取れなくなるため）
      const rect = elements.current.get(id)?.getBoundingClientRect();
      setStates((prev) => {
        const st = prev[id] ?? initialRef.current(spec);
        if (st.pinned) {
          const others = Object.values(prev).filter((p) => !p.pinned).length;
          return {
            ...prev,
            [id]: { ...st, pinned: false, transform: placeInFront(engine, rect, others) },
          };
        }
        return { ...prev, [id]: { ...st, pinned: true } };
      });
    },
    [engine],
  );

  /** 空間に置いたパネルをすべて画面に戻す（3D のパネルが操作しづらいときの逃げ道） */
  const pinAll = useCallback(() => {
    setStates((prev) => {
      const next: Record<string, PanelState> = {};
      for (const [id, st] of Object.entries(prev)) next[id] = { ...st, pinned: true };
      return next;
    });
  }, []);

  /** 画面の上で dx, dy（px）だけ動かす。キャンバスを拡大縮小していれば、その分を割り戻す */
  const moveBy = useCallback((spec: PanelSpec, dx: number, dy: number) => {
    setStates((prev) => {
      const st = prev[spec.id] ?? initialRef.current(spec);
      const view = canvasView();
      // 再描画前に複数回届いても、直前の更新結果に移動量を足す。
      // タイトルバーが画面の上へ出ていかないようにする
      const y = Math.max(-view.y / view.scale, st.y + dy / view.scale);
      return {
        ...prev,
        [spec.id]: { ...st, x: st.x + dx / view.scale, y, maxHeight: heightLimit(y, view) },
      };
    });
  }, []);

  const resizeTo = useCallback((spec: PanelSpec, width: number, height: number) => {
    setStates((prev) => {
      const st = prev[spec.id] ?? initialRef.current(spec);
      const next = fitOnScreen(width, height, st.x, st.y, st.pinned, canvasView());
      if (st.width === next.width && st.height === next.height) return prev;
      return { ...prev, [spec.id]: { ...st, width: next.width, height: next.height } };
    });
  }, []);

  // 3D に置いたパネルの大きさは、空間の側から毎フレーム届く
  useLayoutEffect(() => {
    return engine?.panels.subscribeResized((id, width, height) => {
      const spec = specs.current.find((p) => p.id === id);
      if (spec) resizeTo(spec, width, height);
    });
  }, [engine, resizeTo]);

  const placed = engine
    ? panels.filter((p) => !p.hidden && !p.maximized && !stateOf(p).pinned)
    : [];

  return (
    <div ref={overlayRef} className={styles.overlay}>
      {placed.length > 0 && !hidden && (
        <div className={`glass ${styles.tray}`} role="toolbar" aria-label="空間に置いたパネル">
          <span className={styles.trayLabel}>空間のパネル</span>
          {placed.map((p) => (
            <button
              key={p.id}
              type="button"
              className={styles.trayBtn}
              title={`${p.title} を画面に戻す`}
              onClick={() => togglePin(p)}
            >
              {p.title}
            </button>
          ))}
          <button type="button" className={styles.trayBtn} onClick={pinAll}>
            すべて画面に戻す
          </button>
        </div>
      )}
      {panels.map((p) => {
        const st = stateOf(p);
        return createPortal(
          <>
            <PanelWindow
              title={p.title}
              containKeys={p.containKeys}
              pinned={!engine || st.pinned || !!p.maximized}
              maximized={!!p.maximized}
              fixedHeight={st.height != null || !!p.maximized}
              maxHeight={
                p.maximized ? "none" : st.pinned ? `${Math.round(st.maxHeight)}px` : "620px"
              }
              actions={p.actions}
              onClose={p.onClose}
              onToggleMaximize={p.onToggleMaximize}
              onTogglePin={engine && !p.maximized ? () => togglePin(p) : undefined}
              onDrag={(dx, dy) => moveBy(p, dx, dy)}
              onResize={(width, height) => resizeTo(p, width, height)}
            >
              {p.render()}
            </PanelWindow>
            {p.drawer && <PanelDrawer drawer={p.drawer} />}
          </>,
          elementFor(p.id),
          p.id,
        );
      })}
    </div>
  );
}

/** 開いた元と同じ置き方にする。すでにその置き方なら、動かさない */
function placeLike(
  prev: Record<string, PanelState>,
  spec: PanelSpec,
  mode: "2d" | "3d",
  engine: SessionEngine,
  elements: Map<string, HTMLElement>,
  initialOf: (spec: PanelSpec) => PanelState,
): Record<string, PanelState> {
  const st = prev[spec.id] ?? initialOf(spec);
  if (mode === "2d") {
    return st.pinned ? prev : { ...prev, [spec.id]: { ...st, pinned: true } };
  }
  if (!st.pinned && st.transform) return prev;
  const rect = elements.get(spec.id)?.getBoundingClientRect();
  const others = Object.values(prev).filter((p) => p !== st && !p.pinned).length;
  return {
    ...prev,
    [spec.id]: { ...st, pinned: false, transform: placeInFront(engine, rect, others) },
  };
}

/**
 * 画面上でパネルがいまある矩形と、ほぼ同じ位置・大きさに見える所へ、こちらを向けて置く。
 * 奥行きは「1px = PANEL_METERS_PER_PX」の大きさで見える距離にする。
 * 重ねて置いても同じ面に並ばないよう、置いてある枚数だけ少し手前にずらす。
 */
function placeInFront(
  engine: SessionEngine,
  rect: DOMRect | undefined,
  others: number,
): PanelTransform {
  const cam = engine.camera;
  cam.updateMatrixWorld();
  const canvas = engine.renderer.domElement.getBoundingClientRect();
  const fov = THREE.MathUtils.degToRad(cam.fov);
  const depth =
    THREE.MathUtils.clamp(
      (canvas.height * PANEL_METERS_PER_PX) / (2 * Math.tan(fov / 2)),
      1.2,
      2.5,
    ) -
    others * 0.03;
  const ndc = rect
    ? new THREE.Vector2(
        ((rect.left + rect.width / 2 - canvas.left) / canvas.width) * 2 - 1,
        -(((rect.top + rect.height / 2 - canvas.top) / canvas.height) * 2 - 1),
      )
    : new THREE.Vector2(0, 0);
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, cam);
  const forward = cam.getWorldDirection(new THREE.Vector3());
  // 光線の長さではなく、カメラの向きに沿った奥行きで揃える（端のパネルが近づきすぎないように）
  const t = depth / Math.max(ray.ray.direction.dot(forward), 0.2);
  const p = ray.ray.at(t, new THREE.Vector3());
  return { position: [p.x, p.y, p.z], yaw: engine.pose().yaw };
}

/** 付属パネル：開いていれば中身、たたんでいれば縦長のつまみ。本体の右にくっつける（画面からはみ出してもよい） */
function PanelDrawer({ drawer }: { drawer: PanelDrawerSpec }) {
  if (!drawer.open) {
    return (
      <button
        type="button"
        className={`glass ${styles.drawerTab}`}
        data-panel-drawer=""
        aria-expanded={false}
        aria-label={`${drawer.title} を開く`}
        title={`${drawer.title} を開く`}
        onClick={() => drawer.onToggle(true)}
      >
        <span className={styles.drawerTabText}>{drawer.title}</span>
      </button>
    );
  }
  return (
    <section
      className={`glass ${styles.drawer}`}
      data-panel-drawer=""
      aria-label={drawer.title}
      style={{ width: drawer.width }}
    >
      <header className={styles.drawerHead}>
        <h2 className={styles.title}>{drawer.title}</h2>
        <button
          type="button"
          className={styles.pin}
          aria-expanded={true}
          aria-label={`${drawer.title} をたたむ`}
          title="たたむ"
          onClick={() => drawer.onToggle(false)}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" strokeWidth="1.8" />
          </svg>
        </button>
      </header>
      <div className={styles.body}>{drawer.render()}</div>
    </section>
  );
}

function PanelWindow(props: {
  title: string;
  containKeys?: boolean;
  pinned: boolean;
  /** 高さを指定済み（中身では変えない） */
  fixedHeight: boolean;
  maxHeight: string;
  /** 最大化している間は、動かす・大きさを変える操作を出さない */
  maximized: boolean;
  actions?: ReactNode;
  onClose?: () => void;
  onToggleMaximize?: () => void;
  onTogglePin?: () => void;
  onDrag: (dx: number, dy: number) => void;
  onResize: (width: number, height: number) => void;
  children: ReactNode;
}) {
  const drag = useRef<{ x: number; y: number } | null>(null);
  const resize = useRef<{
    x: number;
    y: number;
    w: number;
    h: number;
    sx: number;
    sy: number;
  } | null>(null);

  return (
    <section
      className={`glass ${styles.window}`}
      aria-label={props.title}
      role={props.containKeys ? "dialog" : undefined}
      tabIndex={props.containKeys ? -1 : undefined}
      onKeyDown={props.containKeys ? (event) => event.stopPropagation() : undefined}
      onKeyUp={props.containKeys ? (event) => event.stopPropagation() : undefined}
      data-fixed={props.fixedHeight || undefined}
      style={{ maxHeight: props.fixedHeight ? undefined : props.maxHeight }}
    >
      <header
        className={styles.titlebar}
        onPointerDown={(e) => {
          if (
            e.button !== 0 ||
            !props.pinned ||
            props.maximized ||
            (e.target as HTMLElement).closest("button")
          )
            return;
          drag.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!drag.current) return;
          props.onDrag(e.clientX - drag.current.x, e.clientY - drag.current.y);
          drag.current = { x: e.clientX, y: e.clientY };
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
      >
        <h2 className={styles.title}>{props.title}</h2>
        {props.actions}
        {props.onTogglePin && (
          <button
            type="button"
            className={styles.pin}
            aria-pressed={props.pinned}
            aria-label={
              props.pinned ? "ピン留め: オン（画面に固定）" : "ピン留め: オフ（3D空間に置く）"
            }
            title={props.pinned ? "ピン留め: オン（画面に固定）" : "ピン留め: オフ（3D空間に置く）"}
            onClick={props.onTogglePin}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
              <path
                d="M9 3h6l-1 6 4 4H6l4-4-1-6zM12 13v8"
                fill={props.pinned ? "currentColor" : "none"}
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
        {props.onToggleMaximize && (
          <button
            type="button"
            className={styles.pin}
            aria-label={props.maximized ? "元の大きさに戻す" : "最大化"}
            title={props.maximized ? "元の大きさに戻す" : "最大化"}
            onClick={props.onToggleMaximize}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
              {props.maximized ? (
                <path
                  d="M4 9.5A1.5 1.5 0 0 1 5.5 8h9A1.5 1.5 0 0 1 16 9.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 4 18.5zM8 8V5.5A1.5 1.5 0 0 1 9.5 4h9A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                />
              ) : (
                <rect
                  x="4"
                  y="4"
                  width="16"
                  height="16"
                  rx="1.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                />
              )}
            </svg>
          </button>
        )}
        {props.onClose && (
          <button
            type="button"
            className={styles.pin}
            aria-label={`${props.title} を閉じる`}
            title="閉じる"
            onClick={props.onClose}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="1.8" />
            </svg>
          </button>
        )}
      </header>
      <div className={styles.body}>{props.children}</div>
      <button
        type="button"
        hidden={props.maximized}
        className={styles.resize}
        data-panel-resize=""
        aria-label="大きさを変える"
        title="ドラッグして大きさを変える"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          const host = e.currentTarget.parentElement?.parentElement;
          if (!host || host.offsetWidth === 0 || host.offsetHeight === 0) return;
          // 3D に置いたパネルは、空間の側（SessionEngine）がポインターの先を面に当てて大きさを変える
          if (host.closest('[data-mode="3d"]')) return;
          e.preventDefault();
          const rect = host.getBoundingClientRect();
          resize.current = {
            x: e.clientX,
            y: e.clientY,
            w: host.offsetWidth,
            h: host.offsetHeight,
            sx: rect.width / host.offsetWidth || 1,
            sy: rect.height / host.offsetHeight || 1,
          };
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // 照準から渡した合成イベントでは、ポインターを捕まえられない
          }
        }}
        onPointerMove={(e) => {
          const d = resize.current;
          if (!d) return;
          props.onResize(d.w + (e.clientX - d.x) / d.sx, d.h + (e.clientY - d.y) / d.sy);
        }}
        onPointerUp={() => {
          resize.current = null;
        }}
        onPointerCancel={() => {
          resize.current = null;
        }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 48 : 16;
          const delta: [number, number] | null =
            e.key === "ArrowRight"
              ? [step, 0]
              : e.key === "ArrowLeft"
                ? [-step, 0]
                : e.key === "ArrowDown"
                  ? [0, step]
                  : e.key === "ArrowUp"
                    ? [0, -step]
                    : null;
          if (!delta) return;
          const host = e.currentTarget.parentElement?.parentElement;
          if (!host) return;
          e.preventDefault();
          const [dx, dy] = delta;
          props.onResize(host.offsetWidth + dx, host.offsetHeight + dy);
        }}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M6 14h8V6" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M10 14h4v-4" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </button>
    </section>
  );
}

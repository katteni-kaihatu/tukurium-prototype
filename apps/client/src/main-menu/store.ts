import { create } from "zustand";
import type { SessionEngine } from "../session/SessionEngine";

export const MENU_PAGES = [
  ["home", "ホーム"],
  ["friends", "フレンド"],
  ["sessions", "セッション"],
  ["worlds", "ワールド"],
  ["items", "アイテム"],
  ["market", "マーケット"],
] as const;
export type MenuPage = (typeof MENU_PAGES)[number][0];

export const TOOL_WINDOWS = [
  ...MENU_PAGES,
  ["projects", "プロジェクト"],
  ["library", "ライブラリ"],
  ["workspaces", "ワークスペースを開く"],
  ["status", "ステータス"],
  ["account", "アカウント"],
] as const;
export type ToolWindow = (typeof TOOL_WINDOWS)[number][0];
export const isMenuPage = (id: ToolWindow): id is MenuPage =>
  MENU_PAGES.some(([page]) => page === id);
/** ページ（最大化したウィンドウ）で開けるもの。グローバルメニューの項目にあたる */
export const isPageWindow = (id: ToolWindow) => id !== "status" && id !== "account";
/** maximized：最大化している（＝ページ）。閉じても覚えておき、次に開くときも同じ形にする */
type WindowState = { open: boolean; recall: number; focus: number; maximized: boolean };
const initialWindows = () =>
  Object.fromEntries(
    TOOL_WINDOWS.map(([id]) => [id, { open: false, recall: 0, focus: 0, maximized: false }]),
  ) as Record<ToolWindow, WindowState>;

/** いま見えているページ。ページは一度に 1 つだけ */
export const shownPage = (windows: Record<ToolWindow, WindowState>): ToolWindow | null =>
  TOOL_WINDOWS.find(([id]) => windows[id].open && windows[id].maximized)?.[0] ?? null;

/** ページを 1 つにするため、id 以外のページを隠す（閉じるのと同じ扱い。中身の状態は残る） */
function hideOtherPages(
  windows: Record<ToolWindow, WindowState>,
  order: ToolWindow[],
  id: ToolWindow,
) {
  const next = { ...windows };
  for (const [other] of TOOL_WINDOWS)
    if (other !== id && next[other].open && next[other].maximized)
      next[other] = { ...next[other], open: false };
  return { windows: next, order: order.filter((window) => next[window].open) };
}

/** ページを開いたとき、メニューを名前つきの形に広げるか。狭い画面ではページの幅を優先する */
const roomForNav = () => typeof window === "undefined" || window.innerWidth > 1000;

interface MenuState {
  windows: Record<ToolWindow, WindowState>;
  activeWindow: ToolWindow | null;
  focusRequest: { id: ToolWindow; seq: number } | null;
  workspaceRecall: number;
  order: ToolWindow[];
  /**
   * ウィンドウを開いて前に出す。asPage が true ならページ（最大化）、false ならウィンドウで開く。
   * 省略すると、そのウィンドウの前の形のまま開く。
   */
  showWindow(id: ToolWindow, recall?: boolean, asPage?: boolean): void;
  activate(id: ToolWindow): void;
  /** グローバルメニューから開く。いつもページにし、メニューを名前つきの形に広げる */
  openPage(id: ToolWindow): void;
  /** ウィンドウを最大化してページにする。ほかのページは隠す */
  maximize(id: ToolWindow): void;
  /** ページを元の大きさのウィンドウに戻し、メニューをたたむ */
  restore(id: ToolWindow): void;
  /** グローバルメニューを名前つきの形にするか。null の間は、参加前かどうかで決まる既定に従う */
  navExpanded: boolean | null;
  setNavExpanded(expanded: boolean | null): void;
  open: boolean;
  page: MenuPage;
  recall: number;
  engine: SessionEngine | null;
  queries: Record<MenuPage, string>;
  selected: Partial<Record<MenuPage, string>>;
  scroll: Partial<Record<MenuPage, number>>;
  pendingSession: boolean;
  sessionError: string | null;
  returnAfterJoin: MenuPage | null;
  projectPath: string | null;
  projectHistory: string[];
  editAfterJoin: string | null;
  editingPending: boolean;
  editingError: string | null;
  showProject(path: string): void;
  backProject(): void;
  show(page?: MenuPage): void;
  close(id?: ToolWindow): void;
  toggle(): void;
  selectPage(page: MenuPage): void;
  setQuery(page: MenuPage, query: string): void;
  select(page: MenuPage, id: string | undefined): void;
}

/** 本人だけのメニュー表示。ワークスペースの破棄やパネル配信には含めない。 */
export const useMainMenu = create<MenuState>((set, get) => ({
  windows: initialWindows(),
  activeWindow: null,
  focusRequest: null,
  workspaceRecall: 0,
  order: [],
  navExpanded: null,
  open: false,
  page: "home",
  recall: 0,
  engine: null,
  queries: { home: "", friends: "", sessions: "", worlds: "", items: "", market: "" },
  selected: {},
  scroll: {},
  pendingSession: false,
  sessionError: null,
  returnAfterJoin: null,
  projectPath: null,
  projectHistory: [],
  editAfterJoin: null,
  editingPending: false,
  editingError: null,
  showWindow: (id, recall = true, asPage) =>
    set((s) => {
      const previous = s.windows[id];
      const shouldRecall = recall || !previous.open;
      const maximized = isPageWindow(id) && (asPage ?? previous.maximized);
      const rest = maximized
        ? hideOtherPages(s.windows, s.order, id)
        : { windows: s.windows, order: s.order };
      return {
        open: true,
        activeWindow: id,
        focusRequest: { id, seq: (s.focusRequest?.seq ?? 0) + 1 },
        page: isMenuPage(id) ? id : s.page,
        recall: s.recall + (shouldRecall ? 1 : 0),
        order: [...rest.order.filter((window) => window !== id), id],
        windows: {
          ...rest.windows,
          [id]: {
            open: true,
            recall: previous.recall + (shouldRecall ? 1 : 0),
            focus: previous.focus + 1,
            maximized,
          },
        },
      };
    }),
  openPage: (id) => {
    get().showWindow(id, true, true);
    if (isPageWindow(id) && roomForNav()) set({ navExpanded: true });
  },
  maximize: (id) => {
    if (isPageWindow(id)) get().showWindow(id, false, true);
  },
  restore: (id) =>
    set((s) => ({
      windows: { ...s.windows, [id]: { ...s.windows[id], maximized: false } },
      navExpanded: false,
    })),
  setNavExpanded: (navExpanded) => set({ navExpanded }),
  activate: (id) =>
    set((s) =>
      s.activeWindow === id
        ? s
        : { activeWindow: id, order: [...s.order.filter((window) => window !== id), id] },
    ),
  showProject: (path) => {
    // ページの中から移るときは、ページのまま移る
    const asPage = shownPage(get().windows) ? true : undefined;
    if (path === "/workspaces") {
      get().showWindow("workspaces", false, asPage);
      return;
    }
    set((s) => ({
      projectPath: path,
      projectHistory:
        s.projectPath && s.projectPath !== path
          ? [...s.projectHistory, s.projectPath]
          : s.projectHistory,
    }));
    get().showWindow("projects", false, asPage);
  },
  backProject: () =>
    set((s) => ({
      projectPath: s.projectHistory.at(-1) ?? "/u/me",
      projectHistory: s.projectHistory.slice(0, -1),
    })),
  show: (page) => get().showWindow(page ?? get().page),
  close: (id) =>
    set((s) => {
      const target = id ?? s.activeWindow;
      if (!target) return s;
      const windows = { ...s.windows, [target]: { ...s.windows[target], open: false } };
      const order = s.order.filter((window) => window !== target && windows[window].open);
      return { windows, order, activeWindow: order.at(-1) ?? null, open: order.length > 0 };
    }),
  toggle: () => (get().windows.home.open ? get().close("home") : get().show("home")),
  selectPage: (page) => {
    set({ editAfterJoin: null });
    // ページの中から移るときは、ページのまま移る
    get().showWindow(page, false, shownPage(get().windows) ? true : undefined);
  },
  setQuery: (page, query) => set((s) => ({ queries: { ...s.queries, [page]: query } })),
  select: (page, id) => set((s) => ({ selected: { ...s.selected, [page]: id } })),
}));

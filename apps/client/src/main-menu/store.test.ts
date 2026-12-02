import { beforeEach, describe, expect, it } from "vitest";
import { useMainMenu } from "./store";

beforeEach(() => useMainMenu.setState(useMainMenu.getInitialState(), true));
describe("本人のウィンドウ", () => {
  it("ステータスも独立して開き、フレンドを閉じても入力用の窓を残す", () => {
    const menu = useMainMenu.getState();
    menu.show("friends");
    menu.showWindow("status");
    expect(useMainMenu.getState()).toMatchObject({
      page: "friends",
      activeWindow: "status",
      windows: { friends: { open: true }, status: { open: true } },
    });
    menu.close("friends");
    expect(useMainMenu.getState().windows.status.open).toBe(true);
    menu.close("status");
    expect(useMainMenu.getState().open).toBe(false);
  });
  it("複数を同時に開き、一つ閉じても他の検索・選択・表示を保つ", () => {
    const menu = useMainMenu.getState();
    menu.show("market");
    menu.setQuery("market", "スイッチ");
    menu.select("market", "work-1");
    menu.show("friends");
    expect(useMainMenu.getState().windows.market.open).toBe(true);
    menu.close("friends");
    expect(useMainMenu.getState()).toMatchObject({
      open: true,
      activeWindow: "market",
      queries: { market: "スイッチ" },
      selected: { market: "work-1" },
    });
    expect(useMainMenu.getState().windows.friends.open).toBe(false);
  });
  it("プロジェクト内の移動では置き方を変えず、閉じてから開くときだけ呼び戻す", () => {
    const menu = useMainMenu.getState();
    menu.showProject("/u/me");
    const recall = useMainMenu.getState().windows.projects.recall;
    menu.showProject("/p/project");
    expect(useMainMenu.getState().windows.projects.recall).toBe(recall);
    menu.close("projects");
    menu.showProject("/p/project");
    expect(useMainMenu.getState().windows.projects.recall).toBe(recall + 1);
  });
  it("最後に触ったウィンドウだけを閉じ、最後の一つを閉じたら空間に戻る", () => {
    const menu = useMainMenu.getState();
    menu.show("items");
    menu.show("sessions");
    menu.activate("items");
    menu.close();
    expect(useMainMenu.getState().activeWindow).toBe("sessions");
    expect(useMainMenu.getState().windows.sessions.open).toBe(true);
    menu.close();
    expect(useMainMenu.getState().open).toBe(false);
  });
});

describe("ページ（最大化したウィンドウ）", () => {
  it("メニューから開くとページにしてメニューを広げ、前のページは隠す", () => {
    const menu = useMainMenu.getState();
    menu.openPage("friends");
    menu.openPage("items");
    expect(useMainMenu.getState()).toMatchObject({
      navExpanded: true,
      activeWindow: "items",
      order: ["items"],
      windows: {
        friends: { open: false, maximized: true },
        items: { open: true, maximized: true },
      },
    });
  });
  it("元の大きさに戻すとウィンドウにしてメニューをたたみ、ほかのウィンドウとは並べられる", () => {
    const menu = useMainMenu.getState();
    menu.openPage("friends");
    menu.restore("friends");
    menu.openPage("items");
    expect(useMainMenu.getState()).toMatchObject({
      navExpanded: true,
      windows: {
        friends: { open: true, maximized: false },
        items: { open: true, maximized: true },
      },
    });
    menu.restore("items");
    expect(useMainMenu.getState().navExpanded).toBe(false);
  });
  it("ウィンドウを最大化しても、ページは 1 つだけになる。メニューの形は変えない", () => {
    const menu = useMainMenu.getState();
    menu.openPage("market");
    menu.setNavExpanded(false);
    menu.showWindow("friends", true, false);
    menu.maximize("friends");
    expect(useMainMenu.getState()).toMatchObject({
      navExpanded: false,
      windows: {
        market: { open: false },
        friends: { open: true, maximized: true },
      },
    });
  });
  it("ページの中から別の画面へ移るときはページのまま、ページがなければ前の形で開く", () => {
    const menu = useMainMenu.getState();
    menu.selectPage("market");
    expect(useMainMenu.getState().windows.market.maximized).toBe(false);
    menu.close("market");
    menu.openPage("home");
    menu.selectPage("market");
    expect(useMainMenu.getState()).toMatchObject({
      windows: { home: { open: false }, market: { open: true, maximized: true } },
    });
    menu.showProject("/u/me");
    expect(useMainMenu.getState().windows.projects).toMatchObject({ open: true, maximized: true });
  });
  it("ステータスとアカウントは、いつもウィンドウで開く", () => {
    const menu = useMainMenu.getState();
    menu.openPage("home");
    menu.openPage("status");
    menu.maximize("account");
    expect(useMainMenu.getState()).toMatchObject({
      windows: {
        home: { open: true, maximized: true },
        status: { open: true, maximized: false },
        account: { open: false, maximized: false },
      },
    });
  });
});
